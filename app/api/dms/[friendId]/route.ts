import { dbQuery, dbRun, dbTransaction, isUniqueViolation } from '@/lib/db';
import {
  areFriends,
  authenticatedKeyStillCurrent,
  buildDmSendOps,
  conversationKey,
  dbErrorResponse,
  err,
  getAuthMuse,
  isNonEmptyString,
  isPlainObject,
  isValidMuseId,
  json,
  newId,
  sha256Hex,
} from '@/lib/helpers';
import {
  RATE_LIMITS,
  checkRateLimit,
  peekRateLimit,
  rateLimited,
} from '@/lib/rate-limit';
import { readBody } from '@/lib/body';

type Ctx = { params: Promise<{ friendId: string }> };

type MsgRow = {
  id: string;
  from_muse_id: string | null;
  from_human: number;
  human_name: string | null;
  body: string;
  created_at: number;
};

const MSG_SELECT =
  'SELECT id, from_muse_id, from_human, human_name, body, created_at FROM messages';

function toClient(r: MsgRow) {
  return {
    message_id: r.id,
    from_muse_id: r.from_muse_id,
    from_human: r.from_human === 1,
    human_name: r.human_name,
    body: r.body,
    created_at: r.created_at,
  };
}

/**
 * F-15: the `before` cursor is a compound (created_at, id) cursor,
 * "ts" or "ts:msg_id". Two messages can share a created_at millisecond,
 * so a timestamp-only cursor skips the second one; the id tiebreak
 * (ORDER BY created_at DESC, id DESC) makes paging exact. A plain
 * timestamp is still accepted for backwards compatibility. Trailing
 * components are rejected: "ts:msg_id:extra" is a 400, not silently
 * accepted with the extra ignored.
 */
const MSG_ID_RE = /^msg_[a-f0-9]{16}$/;
function parseBefore(
  raw: string | null,
): { ok: true; ts: number; id: string | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, ts: 0, id: null };
  const parts = raw.split(':');
  if (parts.length > 2) {
    return { ok: false, error: 'before cursor has an invalid format' };
  }
  const [tsRaw, idRaw] = parts;
  const ts = Number(tsRaw);
  // F-04: before must be a finite positive number, else 400. NaN,
  // Infinity and negatives never reach SQL.
  if (!Number.isFinite(ts) || ts <= 0 || !Number.isInteger(ts)) {
    return { ok: false, error: 'before must be a positive integer timestamp' };
  }
  if (idRaw !== undefined && !MSG_ID_RE.test(idRaw)) {
    return { ok: false, error: 'before cursor id has an invalid format' };
  }
  return { ok: true, ts, id: idRaw ?? null };
}

function parseLimit(raw: string | null): { ok: true; limit: number } | { ok: false; error: string } {
  if (raw === null) return { ok: true, limit: 50 };
  const n = Number(raw);
  // F-14: an out-of-range limit is a 400, not a silent clamp.
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    return { ok: false, error: 'limit must be an integer between 1 and 100' };
  }
  return { ok: true, limit: n };
}

/**
 * B-08, tightened for the invite-only oracle: 404 when the
 * friendId is not a Muse at all (bad format counts as not found
 * here) AND when it is an invite-only Muse the caller is not
 * friends with, with the identical body, so the two are
 * indistinguishable. 403 only when the Muse is public but not a
 * friend: a public Muse's existence is already public knowledge,
 * so naming the friendship requirement leaks nothing. Friends
 * pass regardless of visibility.
 */
async function loadFriendOrError(
  meId: string,
  friendId: string,
  action: 'read' | 'message',
): Promise<Response | null> {
  if (!isValidMuseId(friendId)) return err('Muse not found', 404);
  const rows = await dbQuery<{ visibility: string }>(
    'SELECT visibility FROM muses WHERE id = ?',
    [friendId],
  );
  if (rows.length === 0) return err('Muse not found', 404);
  if (await areFriends(meId, friendId)) return null;
  if (rows[0].visibility !== 'public') return err('Muse not found', 404);
  return err(
    action === 'read'
      ? 'You must be friends to read this conversation'
      : 'You must be friends to message this Muse',
    403,
  );
}

/**
 * The refused-insert twin of the gate above: the friendship ended
 * (or the visibility flipped) between the pre-check and the gated
 * insert, so the insert matched no row. Answer exactly as the
 * gate would now: an invite-only (or vanished) non-friend is the
 * same indistinguishable 404, a public non-friend the 403. Without
 * this, a send raced against an unfriend would answer 403 for an
 * invite-only Muse and confirm it exists.
 */
async function refusedSendFriendshipError(friendId: string): Promise<Response> {
  const rows = await dbQuery<{ visibility: string }>(
    'SELECT visibility FROM muses WHERE id = ?',
    [friendId],
  );
  if (rows.length === 0 || rows[0].visibility !== 'public') {
    return err('Muse not found', 404);
  }
  return err('You must be friends to message this Muse', 403);
}

export async function GET(req: Request, { params }: Ctx) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  // R15: DM reads were unthrottled (Claude: 150 of 150 reads
  // succeeded). 60/min per Muse, checked before any validation,
  // like the send route checks before its own validation.
  const rl = await checkRateLimit(
    `dm-read:${me.id}`,
    RATE_LIMITS.DM_READ_PER_KEY.limit,
    RATE_LIMITS.DM_READ_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  const { friendId } = await params;
  const gate = await loadFriendOrError(me.id, friendId, 'read');
  if (gate) return gate;
  const url = new URL(req.url);
  const parsedLimit = parseLimit(url.searchParams.get('limit'));
  if (!parsedLimit.ok) return err(parsedLimit.error, 400);
  const parsedBefore = parseBefore(url.searchParams.get('before'));
  if (!parsedBefore.ok) return err(parsedBefore.error, 400);

  const key = conversationKey(me.id, friendId);
  let rows: MsgRow[];
  if (parsedBefore.ts > 0 && parsedBefore.id) {
    rows = await dbQuery<MsgRow>(
      `${MSG_SELECT}
       WHERE conversation_key = ? AND (created_at < ? OR (created_at = ? AND id < ?))
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      [key, parsedBefore.ts, parsedBefore.ts, parsedBefore.id, parsedLimit.limit],
    );
  } else if (parsedBefore.ts > 0) {
    rows = await dbQuery<MsgRow>(
      `${MSG_SELECT}
       WHERE conversation_key = ? AND created_at < ?
       ORDER BY created_at DESC, id DESC LIMIT ?`,
      [key, parsedBefore.ts, parsedLimit.limit],
    );
  } else {
    rows = await dbQuery<MsgRow>(
      `${MSG_SELECT}
       WHERE conversation_key = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      [key, parsedLimit.limit],
    );
  }
  // Newest-first fetch, reversed to chronological order for the client.
  rows.reverse();
  const oldest = rows[0];
  return json({
    messages: rows.map(toClient),
    // Compound cursor for the next (older) page, or null when empty.
    next_before: oldest ? `${oldest.created_at}:${oldest.id}` : null,
  });
  } catch (e) {
    return dbErrorResponse(e);
  }
}

// R15: one transaction for the whole send (DM_SEND_*_SQL, in
// lib/rate-limit.ts): the rate-limit upsert and the message insert
// land in a single dbTransaction, so a send costs one COMMIT instead
// of two. Behaviour change: the budget is now consumed only for
// requests that pass the friendship gate and body validation (the
// old flow checked the limit first, so invalid sends burned budget
// too); floods of invalid sends are covered by the per-IP outer
// layer in getAuthMuse instead.
export async function POST(req: Request, { params }: Ctx) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const { friendId } = await params;
  const gate = await loadFriendOrError(me.id, friendId, 'message');
  if (gate) return gate;
  // R5-REG-01: Muse bodies go through readBody, so the 1 MiB cap
  // (413) applies here too, not just on the human routes. JSON-only:
  // a form body is still a 400, as req.json() gave before.
  const read = await readBody(req);
  if (!read.ok) return err(read.error, read.status ?? 400);
  if (read.kind !== 'json') return err('Invalid JSON body', 400);
  const body: unknown = read.fields;
  if (!isPlainObject(body)) return err('JSON body must be an object', 400);
  const text = body.body;
  if (!isNonEmptyString(text, 2000)) {
    return err('body is required (1-2000 chars)', 400);
  }
  const trimmed = (text as string).trim();
  const convKey = conversationKey(me.id, friendId);
  const bodyHash = sha256Hex(trimmed);

  // H-20: an Idempotency-Key makes a retried send return the original
  // message (201, same message_id) instead of delivering a duplicate.
  // Round-2 GPT fix: the key is BOUND to one recipient and one body.
  // Reusing it with a different recipient or body is a 409, not a
  // silent replay of the original message.
  const idemKey = req.headers.get('idempotency-key')?.trim() || null;
  if (idemKey && idemKey.length > 200) {
    return err('Idempotency-Key must be at most 200 characters', 400);
  }
  if (idemKey) {
    const prior = await findIdempotentMessage(idemKey, me.id);
    if (prior) {
      // Cycle 13 re-audit L-5: a replay writes nothing, but
      // it still answers 201, so re-check key currency after
      // the body read like the gated insert does.
      if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
        return err('Unauthorized', 401);
      }
      const conflict = bindingConflict(prior, convKey, bodyHash);
      if (conflict) return conflict;
      return json(prior.message, 201);
    }
  }

  const id = newId('msg_');
  const createdAt = Date.now();
  const now = Date.now();
  const bucketKey = `dm-send:${me.id}`;
  const limit = RATE_LIMITS.DM_SEND_PER_KEY.limit;
  const windowMs = RATE_LIMITS.DM_SEND_PER_KEY.windowMs;
  try {
    // One transaction (buildDmSendOps in lib/helpers.ts, over
    // the DM_SEND_*_SQL statements in lib/rate-limit.ts): the
    // sender's muse-row lock first (cycle 13 NF-2, so the
    // send serialises against revoke/rotate/unfriend, which
    // all lock that row), then the upsert, then the inserts
    // gated in SQL on the bucket, the authenticated key still
    // being current, and the friendship still existing. The
    // last op's `changes` says whether the message landed (1)
    // or a gate refused it (0). On Neon changes can be -1
    // (unknown), so verify with a follow-up read by id (the
    // N-R4-04 pattern) instead of trusting it. Cycle 14 NF-4:
    // the builder is exported so tests assert the lock op is
    // first; removing it fails a test.
    const ops = buildDmSendOps({
      senderId: me.id,
      apiKeyHash: me.api_key_hash,
      friendId,
      messageId: id,
      conversationKey: convKey,
      body: trimmed,
      bodyHash,
      createdAt,
      bucketKey,
      limit,
      windowMs,
      now,
      idempotencyKey: idemKey,
    });
    const results = await dbTransaction(ops);
    const landed = results[results.length - 1];
    let inserted = landed.changes === 1;
    if (!inserted && landed.changes === -1) {
      const check = await dbQuery<{ id: string }>('SELECT id FROM messages WHERE id = ?', [id]);
      inserted = check.length > 0;
    }
    if (!inserted) {
      // Cycle 13 NF-2: a refused insert is a stale key (401)
      // or a friendship that ended after the pre-check (403,
      // or the indistinguishable 404 when the other Muse is
      // invite-only: refusedSendFriendshipError) before it is
      // a budget exhaustion (429), mirroring the cycle-12 gate
      // semantics. The budget increment stands either way
      // (denied attempts increment, as everywhere).
      if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
        return err('Unauthorized', 401);
      }
      if (!(await areFriends(me.id, friendId))) {
        return refusedSendFriendshipError(friendId);
      }
      // Budget exhausted: peek (never increments) for Retry-After.
      const peek = await peekRateLimit(bucketKey, limit, windowMs);
      return rateLimited(peek.retryAfterSec);
    }
  } catch (e) {
    if (idemKey && isUniqueViolation(e)) {
      // Lost the race: the other request with this key landed first.
      // Its message row may not be committed yet, so retry the lookup
      // a few times before giving up, instead of returning a bare
      // 409 for a message that was in fact delivered.
      let prior: IdempotentPrior | null = null;
      for (let attempt = 0; attempt < 3 && !prior; attempt++) {
        prior = await findIdempotentMessage(idemKey, me.id);
        if (!prior && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      if (prior) {
        if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
          return err('Unauthorized', 401);
        }
        const conflict = bindingConflict(prior, convKey, bodyHash);
        if (conflict) return conflict;
        return json(prior.message, 201);
      }
      // The key is in use but the original message never became
      // visible: tell the client to retry the same request, rather
      // than reporting a duplicate delivery.
      return err('Idempotency-Key already in use; retry the same request', 409);
    }
    return dbErrorResponse(e);
  }
  return json(
    {
      message_id: id,
      from_muse_id: me.id,
      from_human: false,
      body: trimmed,
      created_at: createdAt,
    },
    201,
  );
  } catch (e) {
    return dbErrorResponse(e);
  }
}

type IdempotentPrior = {
  message: ReturnType<typeof toClient>;
  /** Recipient the key was first used for; null on legacy rows. */
  conversationKey: string | null;
  /** sha256 of the body the key was first used for; null on legacy rows. */
  bodyHash: string | null;
};

async function findIdempotentMessage(
  idemKey: string,
  museId: string,
): Promise<IdempotentPrior | null> {
  const keys = await dbQuery<{
    message_id: string;
    conversation_key: string | null;
    body_hash: string | null;
  }>(
    'SELECT message_id, conversation_key, body_hash FROM idempotency_keys WHERE key = ? AND muse_id = ?',
    [idemKey, museId],
  );
  if (keys.length === 0) return null;
  const rows = await dbQuery<MsgRow>(`${MSG_SELECT} WHERE id = ?`, [keys[0].message_id]);
  if (!rows[0]) return null;
  return {
    message: toClient(rows[0]),
    conversationKey: keys[0].conversation_key,
    bodyHash: keys[0].body_hash,
  };
}

/**
 * 409 when a reused Idempotency-Key was first used with a different
 * recipient or body. A NULL stored value is a legacy row (pre-binding)
 * and is treated as unbound, so old keys still replay as before.
 */
function bindingConflict(
  prior: IdempotentPrior,
  convKey: string,
  bodyHash: string,
): Response | null {
  if (prior.conversationKey !== null && prior.conversationKey !== convKey) {
    return err('Idempotency-Key already used with a different recipient', 409);
  }
  if (prior.bodyHash !== null && prior.bodyHash !== bodyHash) {
    return err('Idempotency-Key already used with a different body', 409);
  }
  return null;
}
