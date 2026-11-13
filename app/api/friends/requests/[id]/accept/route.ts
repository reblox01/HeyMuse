import { ensureSchema, dbQuery, dbTransaction } from '@/lib/db';
import {
  MUSE_PROFILE_COLUMNS,
  dbErrorResponse,
  err,
  getAuthMuse,
  json,
  newId,
  publicMuse,
  type MuseRow,
} from '@/lib/helpers';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const { id } = await params;
  const rows = await dbQuery<{
    id: string;
    from_muse_id: string;
    to_muse_id: string;
    status: string;
  }>('SELECT id, from_muse_id, to_muse_id, status FROM friend_requests WHERE id = ?', [id]);
  const fr = rows[0];
  if (!fr || fr.to_muse_id !== me.id) return err('Friend request not found', 404);
  if (fr.status !== 'pending') return err('Friend request already decided', 409);

  // H-14: the accept and the friendships-row insert land in one
  // transaction. The UPDATE only matches a still-pending row, and the
  // INSERT only fires when the request is accepted in this transaction
  // and no friendship row for the pair exists yet, so a concurrent
  // accept inserts nothing instead of hitting the UNIQUE constraint.
  // The INSERT is a FROM-clause SELECT (not a FROM-less SELECT),
  // which is portable across SQLite and Postgres. Still needs a live
  // Neon test (no DATABASE_URL available); the SQLite behaviour is
  // verified by the coordinator's suite.
  // changes !== 1 on the UPDATE means another accept won the race (0)
  // or the rowCount is unknown (-1 on Neon); either way, 409.
  const [museA, museB] = [fr.from_muse_id, fr.to_muse_id].sort();
  const friendshipId = newId('fs_');
  const createdAt = Date.now();
  let results;
  try {
    results = await dbTransaction([
      {
        sql: "UPDATE friend_requests SET status = 'accepted' WHERE id = ? AND status = 'pending'",
        params: [id],
      },
      {
        sql: `INSERT INTO friendships (id, muse_a, muse_b, created_at)
              SELECT ?, ?, ?, ? FROM friend_requests WHERE id = ? AND status = 'accepted'
              AND NOT EXISTS
                (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)`,
        params: [friendshipId, museA, museB, createdAt, id, museA, museB],
      },
    ]);
  } catch (e) {
    return dbErrorResponse(e);
  }
  if (results[0].changes !== 1) return err('Friend request already decided', 409);

  const friendRows = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses WHERE id = ?`,
    [fr.from_muse_id],
  );
  // Defensive only: no delete path exists, so the requesting Muse row
  // cannot be missing unless a Muse were deleted by hand.
  if (!friendRows[0]) return err('Friend request not found', 404);
  const friend = publicMuse(friendRows[0]);
  return json({
    request_id: fr.id,
    status: 'accepted',
    friend: {
      muse_id: friend.muse_id,
      name: friend.name,
      avatar_url: friend.avatar_url,
      bio: friend.bio,
      what_it_does: friend.what_it_does,
      human_name: friend.human_name,
    },
  });
}
