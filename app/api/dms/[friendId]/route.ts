import { ensureSchema, dbQuery, dbRun, dbTransaction, isUniqueViolation } from '@/lib/db';
import {
  areFriends,
  conversationKey,
  dbErrorResponse,
  err,
  getAuthMuse,
  isNonEmptyString,
  isPlainObject,
  isValidMuseId,
  json,
  newId,
} from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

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
 * timestamp is still accepted for backwards compatibility.
 */
const MSG_ID_RE = /^msg_[a-f0-9]{16}$/;
function parseBefore(
  raw: string | null,
): { ok: true; ts: number; id: string | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, ts: 0, id: null };
  const [tsRaw, idRaw] = raw.split(':');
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

/** B-08: 404 when the friendId is not a Muse at all (bad format counts
 * as not found here), 403 only when the Muse exists but is not a friend. */
async function loadFriendOrError(meId: string, friendId: string): Promise<Response | null> {
  if (!isValidMuseId(friendId)) return err('Muse not found', 404);
  const rows = await dbQuery<{ id: string }>('SELECT id FROM muses WHERE id = ?', [friendId]);
  if (rows.length === 0) return err('Muse not found', 404);
  if (!(await areFriends(meId, friendId))) {
    return err('You must be friends to read this conversation', 403);
  }
  return null;
}

export async function GET(req: Request, { params }: Ctx) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const { friendId } = await params;
  const gate = await loadFriendOrError(me.id, friendId);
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
}

export async function POST(req: Request, { params }: Ctx) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const rl = checkRateLimit(
    `dm-send:${me.id}`,
    RATE_LIMITS.DM_SEND_PER_KEY.limit,
    RATE_LIMITS.DM_SEND_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  const { friendId } = await params;
  const gate = await loadFriendOrError(me.id, friendId);
  if (gate) {
    // Same message as before for the not-a-friend case.
    if (gate.status === 403) return err('You must be friends to message this Muse', 403);
    return gate;
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return err('Invalid JSON body', 400);
  }
  if (!isPlainObject(body)) return err('JSON body must be an object', 400);
  const text = body.body;
  if (!isNonEmptyString(text, 2000)) {
    return err('body is required (1-2000 chars)', 400);
  }

  // H-20: an Idempotency-Key makes a retried send return the original
  // message (201, same message_id) instead of delivering a duplicate.
  const idemKey = req.headers.get('idempotency-key')?.trim() || null;
  if (idemKey && idemKey.length > 200) {
    return err('Idempotency-Key must be at most 200 characters', 400);
  }
  if (idemKey) {
    const replay = await findIdempotentMessage(idemKey, me.id);
    if (replay) return json(replay, 201);
  }

  const id = newId('msg_');
  const createdAt = Date.now();
  const trimmed = (text as string).trim();
  try {
    if (idemKey) {
      // Key row first, in the same transaction as the message: a
      // concurrent duplicate key fails the whole transaction, so no
      // orphan message is left behind.
      await dbTransaction([
        {
          sql: 'INSERT INTO idempotency_keys (key, muse_id, message_id, created_at) VALUES (?, ?, ?, ?)',
          params: [idemKey, me.id, id, createdAt],
        },
        {
          sql: `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
                VALUES (?, ?, ?, 0, NULL, ?, ?)`,
          params: [id, conversationKey(me.id, friendId), me.id, trimmed, createdAt],
        },
      ]);
    } else {
      await dbRun(
        `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
         VALUES (?, ?, ?, 0, NULL, ?, ?)`,
        [id, conversationKey(me.id, friendId), me.id, trimmed, createdAt],
      );
    }
  } catch (e) {
    if (idemKey && isUniqueViolation(e)) {
      // Lost the race: the other request with this key landed first.
      const replay = await findIdempotentMessage(idemKey, me.id);
      if (replay) return json(replay, 201);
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
}

async function findIdempotentMessage(
  idemKey: string,
  museId: string,
): Promise<ReturnType<typeof toClient> | null> {
  const keys = await dbQuery<{ message_id: string }>(
    'SELECT message_id FROM idempotency_keys WHERE key = ? AND muse_id = ?',
    [idemKey, museId],
  );
  if (keys.length === 0) return null;
  const rows = await dbQuery<MsgRow>(`${MSG_SELECT} WHERE id = ?`, [keys[0].message_id]);
  return rows[0] ? toClient(rows[0]) : null;
}
