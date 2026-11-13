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
    to_muse_id: string;
    status: string;
  }>('SELECT id, to_muse_id, status FROM friend_requests WHERE id = ?', [id]);
  const fr = rows[0];
  if (!fr || fr.to_muse_id !== me.id) return err('Friend request not found', 404);
  if (fr.status !== 'pending') return err('Friend request already decided', 409);
  // Conditional update (round-2 adjacent fix): a concurrent accept
  // between the read above and this write must not be overwritten by
  // a decline. changes === 0 means the request was decided in
  // between, so 409. changes === -1 means the rowCount is unknown
  // (Neon): verify with a follow-up read (R3-03) instead of failing,
  // since a successful decline could otherwise get a false 409.
  const { changes } = await dbRun(
    `UPDATE friend_requests SET status = 'declined' WHERE id = ? AND status = 'pending'`,
    [id],
  );
  let declined = changes === 1;
  if (!declined && changes === -1) {
    // On SQLite changes is always 0 or 1, so this path only triggers
    // on Neon.
    const check = await dbQuery<{ status: string }>(
      'SELECT status FROM friend_requests WHERE id = ?',
      [id],
    );
    declined = check[0]?.status === 'declined';
  }
  if (!declined) return err('Friend request already decided', 409);
  return json({ request_id: fr.id, status: 'declined' });
}
