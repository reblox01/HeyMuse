import { ensureSchema, dbQuery, dbRun } from '@/lib/db';
import { err, getAuthMuse, json, newId } from '@/lib/helpers';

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
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return err('Invalid JSON body', 400);
  }
  const toId = (body as Record<string, unknown>).to_muse_id;
  if (typeof toId !== 'string' || !toId) return err('to_muse_id is required', 400);
  if (toId === me.id) return err('Cannot friend yourself', 400);

  // Unknown target OR invite-only target -> 404 (do not leak existence).
  const targets = await dbQuery<{ id: string; visibility: string }>(
    'SELECT id, visibility FROM muses WHERE id = ?',
    [toId],
  );
  if (targets.length === 0 || targets[0].visibility === 'invite-only') {
    return err('Muse not found', 404);
  }

  const existing = await dbQuery<FriendRequestRow>(
    `SELECT * FROM friend_requests
     WHERE (from_muse_id = ? AND to_muse_id = ?) OR (from_muse_id = ? AND to_muse_id = ?)`,
    [me.id, toId, toId, me.id],
  );
  for (const row of existing) {
    if (row.status === 'pending' || row.status === 'accepted') {
      return err('Friend request already exists', 409);
    }
  }
  // Re-request after a decline: update my own declined row back to pending.
  const myDeclined = existing.find(
    (r) => r.status === 'declined' && r.from_muse_id === me.id && r.to_muse_id === toId,
  );
  const createdAt = Date.now();
  if (myDeclined) {
    await dbRun(
      `UPDATE friend_requests SET status = 'pending', created_at = ? WHERE id = ?`,
      [createdAt, myDeclined.id],
    );
    return json(
      {
        request_id: myDeclined.id,
        from_muse_id: me.id,
        to_muse_id: toId,
        status: 'pending',
        created_at: createdAt,
      },
      201,
    );
  }
  const id = newId('fr_');
  await dbRun(
    `INSERT INTO friend_requests (id, from_muse_id, to_muse_id, status, created_at)
     VALUES (?, ?, ?, 'pending', ?)`,
    [id, me.id, toId, createdAt],
  );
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
