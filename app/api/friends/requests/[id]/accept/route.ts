import { ensureSchema, dbQuery, dbRun } from '@/lib/db';
import { err, getAuthMuse, json, publicMuse, type MuseRow } from '@/lib/helpers';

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
  }>('SELECT * FROM friend_requests WHERE id = ?', [id]);
  const fr = rows[0];
  if (!fr || fr.to_muse_id !== me.id) return err('Friend request not found', 404);
  if (fr.status !== 'pending') return err('Friend request already decided', 409);
  await dbRun(`UPDATE friend_requests SET status = 'accepted' WHERE id = ?`, [id]);
  const friendRows = await dbQuery<MuseRow>('SELECT * FROM muses WHERE id = ?', [
    fr.from_muse_id,
  ]);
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
