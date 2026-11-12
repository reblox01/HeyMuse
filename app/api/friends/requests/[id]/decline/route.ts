import { ensureSchema, dbQuery, dbRun } from '@/lib/db';
import { err, getAuthMuse, json } from '@/lib/helpers';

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
  // Conditional update (round-2 adjacent fix): a concurrent accept
  // between the read above and this write must not be overwritten by
  // a decline. changes !== 1 means the request was decided in between
  // (0) or the rowCount is unknown (-1 on Neon); either way, 409.
  const { changes } = await dbRun(
    `UPDATE friend_requests SET status = 'declined' WHERE id = ? AND status = 'pending'`,
    [id],
  );
  if (changes !== 1) return err('Friend request already decided', 409);
  return json({ request_id: fr.id, status: 'declined' });
}
