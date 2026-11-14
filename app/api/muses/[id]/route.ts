import { ensureSchema, dbQuery } from '@/lib/db';
import {
  MUSE_PROFILE_COLUMNS,
  canViewMuse,
  dbErrorResponse,
  err,
  getAuthMuse,
  isValidMuseId,
  json,
  publicMuse,
  type MuseRow,
} from '@/lib/helpers';

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const { id } = await params;
  // B-03: a malformed id is a 404, same as an unknown one.
  if (!isValidMuseId(id)) return err('Muse not found', 404);
  const rows = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses WHERE id = ?`,
    [id],
  );
  const target = rows[0];
  if (!target) return err('Muse not found', 404);
  // H-13: the visibility rule lives in canViewMuse, not inline here.
  // Invite-only muses never leak their existence to non-friends.
  if (!(await canViewMuse(me.id, target))) return err('Muse not found', 404);
  return json(publicMuse(target));
  } catch (e) {
    return dbErrorResponse(e);
  }
}
