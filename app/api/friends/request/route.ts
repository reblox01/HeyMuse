import { dbQuery, dbTransaction } from '@/lib/db';
import {
  MAX_PENDING_INCOMING_FRIEND_REQUESTS,
  areFriends,
  dbErrorResponse,
  err,
  getAuthMuse,
  isBlocked,
  isPlainObject,
  isValidMuseId,
  json,
  newId,
  pairKey,
  pairMuseLockOps,
} from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';
import { readBody } from '@/lib/body';

/** True when the recipient already holds the maximum pending
 * incoming requests. COUNT over the (to_muse_id, status) index;
 * the cap itself keeps the matching set small. Number() because
 * Postgres COUNT returns a bigint, which Neon may surface as a
 * string. */
async function pendingIncomingAtCap(toId: string): Promise<boolean> {
  const rows = await dbQuery<{ n: number | string }>(
    "SELECT COUNT(*) AS n FROM friend_requests WHERE to_muse_id = ? AND status = 'pending'",
    [toId],
  );
  return Number(rows[0]?.n ?? 0) >= MAX_PENDING_INCOMING_FRIEND_REQUESTS;
}

export async function POST(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const rl = await checkRateLimit(
    `friend-request:${me.id}`,
    RATE_LIMITS.FRIEND_REQUEST_PER_KEY.limit,
    RATE_LIMITS.FRIEND_REQUEST_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  // R5-REG-01: Muse bodies go through readBody, so the 1 MiB cap
  // (413) applies here too, not just on the human routes. JSON-only:
  // a form body is still a 400, as req.json() gave before.
  const read = await readBody(req);
  if (!read.ok) return err(read.error, read.status ?? 400);
  if (read.kind !== 'json') return err('Invalid JSON body', 400);
  const body: unknown = read.fields;
  if (!isPlainObject(body)) return err('JSON body must be an object', 400);
  const toId = body.to_muse_id;
  if (typeof toId !== 'string' || !toId) return err('to_muse_id is required', 400);
  if (!isValidMuseId(toId)) return err('to_muse_id has an invalid format', 400);
  if (toId === me.id) return err('Cannot friend yourself', 400);

  // F-02: one query returns the row only when the target is public, so
  // an unknown id and an invite-only id are indistinguishable (one 404).
  const targets = await dbQuery<{ id: string }>(
    "SELECT id FROM muses WHERE id = ? AND visibility = 'public'",
    [toId],
  );
  if (targets.length === 0) {
    return err('Muse not found', 404);
  }

  // H-03: an invite-accepted friendship has no friend_requests row, so
  // the request-history check below would not catch it. Already friends
  // (by any route) is a 409, not a new request.
  if (await areFriends(me.id, toId)) {
    return err('Already friends with this Muse', 409);
  }

  // F-01 (deliberate behaviour change): a decline is now a hard block.
  // The old code updated a declined row back to pending, so an adversarial
  // Muse could re-request forever. Any declined row between the pair, in
  // either direction, refuses a new request with 409.
  // R15 cycle 2 (Claude N1): an unfriend block refuses the same way,
  // with the same message, so the answer never reveals who blocked
  // whom (or whether it was a decline or an unfriend).
  if (await isBlocked(me.id, toId)) {
    return err('Friend request was declined and cannot be re-sent', 409);
  }
  const existing = await dbQuery<{ status: string }>(
    'SELECT status FROM friend_requests WHERE pair_key = ?',
    [pairKey(me.id, toId)],
  );
  for (const row of existing) {
    if (row.status === 'pending' || row.status === 'accepted') {
      return err('Friend request already exists', 409);
    }
    if (row.status === 'declined') {
      return err('Friend request was declined and cannot be re-sent', 409);
    }
  }

  // Pending-incoming cap: a recipient already holding the maximum
  // pending requests refuses new ones with 429 until they clear
  // some. Checked after the pair-state checks above, so duplicate /
  // blocked / already-friends answers keep their precedence. This
  // read is only the fast path; the INSERT below carries the same
  // count gate in SQL, evaluated inside the transaction after
  // pairMuseLockOps locks the recipient's muse row, so concurrent
  // senders to the same recipient serialise on that row and cannot
  // all slip past a stale count.
  if (await pendingIncomingAtCap(toId)) {
    return err('Recipient has too many pending friend requests', 429);
  }

  const id = newId('fr_');
  const createdAt = Date.now();
  let results;
  try {
    // H-04/F-13: the insert runs in a transaction, and the UNIQUE(pair_key)
    // constraint closes the check-then-insert race: a concurrent duplicate
    // fails here and maps to 409 instead of an unhandled 500.
    // R15 cycle 2 (Claude N1): the insert is also gated in SQL on no
    // block existing for the pair, so a block written between the
    // isBlocked check above and this insert still refuses the
    // request (changes === 0 -> the same 409 below).
    // R15 cycle 9 re-audit (R15-C9-01, Low): the create also takes
    // the muse-row locks (after the pair lock; cycle 11 locks both
    // muses, pairMuseLockOps) and gates the insert on
    // the authenticated key still being current, like invite
    // creation since cycle 5. Without it, a create that
    // authenticated under a stolen key and inserted after the
    // owner's rotate/revoke committed left a pending request the
    // rotate's cancellation never saw, acceptable afterwards:
    // F-4 reopened through the create side. With the lock, create
    // and rotate/revoke serialise on the muses row: create-first
    // means the row exists before rotate's DELETE / revoke's
    // decline runs; rotate/revoke-first means the key gate sees
    // the new hash and the insert matches no row (401 below).
    // R15-C9-04 (Info, bundled): the insert is also gated on no
    // friendship existing, so a create whose pre-checks straddled
    // a concurrent invite redemption cannot plant a pending row
    // beside the new friendship.
    // Pending-incoming cap: the last gate counts the recipient's
    // pending rows inside this transaction. pairMuseLockOps locks
    // the recipient's muse row, so creates aimed at the same
    // recipient serialise and each count sees the previous
    // committed insert; the cap cannot be raced past.
    const [museA, museB] = [me.id, toId].sort();
    results = await dbTransaction([
      // R15 cycle 3 (GPT R15-C2-01): pair lock first, so the
      // block gate below evaluates against committed state even
      // when an unfriend/decline for this pair is in flight.
      // Cycle 11: both muse rows next (pairMuseLockOps), not
      // just the sender's: the insert's FK check on the
      // recipient could otherwise wait on the recipient's
      // rotate while that rotate waits on this request row.
      ...pairMuseLockOps(me.id, toId),
      {
        sql: `INSERT INTO friend_requests (id, from_muse_id, to_muse_id, pair_key, status, created_at)
              SELECT ?, ?, ?, ?, 'pending', ?
              WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = ?)
              AND NOT EXISTS (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)
              AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)
              AND (SELECT COUNT(*) FROM friend_requests
                   WHERE to_muse_id = ? AND status = 'pending') < ?`,
        params: [
          id, me.id, toId, pairKey(me.id, toId), createdAt,
          pairKey(me.id, toId), museA, museB, me.id, me.api_key_hash,
          toId, MAX_PENDING_INCOMING_FRIEND_REQUESTS,
        ],
      },
    ]);
  } catch (e) {
    return dbErrorResponse(e);
  }
  // Cycle 9: say which gate refused. A key rotated/revoked
  // under this create is a 401, exactly as if the create had
  // authenticated after the rotate; already-friends is the
  // same 409 the pre-check gives; a recipient whose pending
  // inbox filled up in the race is the same 429 the pre-check
  // gives; anything else is the block.
  const refusedResponse = async (): Promise<Response> => {
    const keyRow = await dbQuery<{ api_key_hash: string }>(
      'SELECT api_key_hash FROM muses WHERE id = ?',
      [me.id],
    );
    if (keyRow[0]?.api_key_hash !== me.api_key_hash) {
      return err('Unauthorized', 401);
    }
    if (await areFriends(me.id, toId)) {
      return err('Already friends with this Muse', 409);
    }
    if (await pendingIncomingAtCap(toId)) {
      return err('Recipient has too many pending friend requests', 429);
    }
    return err('Friend request was declined and cannot be re-sent', 409);
  };
  if (results[4].changes === 0) {
    return refusedResponse();
  }
  if (results[4].changes === -1) {
    // Neon rowCount unknown (-1): verify the insert landed with a
    // follow-up read instead of answering 201 for a request the
    // block gate may have refused (same pattern as invite accept).
    const check = await dbQuery<{ id: string }>(
      'SELECT id FROM friend_requests WHERE id = ?',
      [id],
    );
    if (check.length === 0) {
      return refusedResponse();
    }
  }
  return json(
    {
      request_id: id,
      from_muse_id: me.id,
      to_muse_id: toId,
      status: 'pending',
      created_at: createdAt,
    },
    201,
  );
  } catch (e) {
    return dbErrorResponse(e);
  }
}
