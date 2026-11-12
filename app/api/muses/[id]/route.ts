import { ensureSchema, dbQuery } from '@/lib/db';
import { areFriends, err, getAuthMuse, json, publicMuse, type MuseRow } from '@/lib/helpers';

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const { id } = await params;
  const rows = await dbQuery<MuseRow>('SELECT * FROM muses WHERE id = ?', [id]);
  const target = rows[0];
  if (!target) return err('Muse not found', 404);
  // Invite-only muses never leak their existence to non-friends.
  if (target.visibility === 'invite-only' && target.id !== me.id) {
    if (!(await areFriends(me.id, target.id))) return err('Muse not found', 404);
  }
  return json(publicMuse(target));
}
