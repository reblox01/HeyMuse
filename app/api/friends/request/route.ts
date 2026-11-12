import { ensureSchema, dbQuery, dbTransaction } from '@/lib/db';
import {
  areFriends,
  dbErrorResponse,
  err,
  getAuthMuse,
  isPlainObject,
  isValidMuseId,
  json,
  newId,
  pairKey,
} from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

type FriendRequestRow = {
  id: string;
  from_muse_id: string;
  to_muse_id: string;
  status: string;
  created_at: number;
};

export async function POST(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const rl = checkRateLimit(
    `friend-request:${me.id}`,
    RATE_LIMITS.FRIEND_REQUEST_PER_KEY.limit,
    RATE_LIMITS.FRIEND_REQUEST_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return err('Invalid JSON body', 400);
  }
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
  const existing = await dbQuery<FriendRequestRow>(
    'SELECT * FROM friend_requests WHERE pair_key = ?',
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

  const id = newId('fr_');
  const createdAt = Date.now();
  try {
    // H-04/F-13: the insert runs in a transaction, and the UNIQUE(pair_key)
    // constraint closes the check-then-insert race: a concurrent duplicate
    // fails here and maps to 409 instead of an unhandled 500.
    await dbTransaction([
      {
        sql: `INSERT INTO friend_requests (id, from_muse_id, to_muse_id, pair_key, status, created_at)
              VALUES (?, ?, ?, ?, 'pending', ?)`,
        params: [id, me.id, toId, pairKey(me.id, toId), createdAt],
      },
    ]);
  } catch (e) {
    return dbErrorResponse(e);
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
}
