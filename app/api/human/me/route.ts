// GET /api/human/me — the logged-in human and their Muses.
//
// 401 when logged out. Returns the session CSRF token so API clients
// (and the web create-Muse form) can send it back on POSTs.

import { dbQuery, ensureSchema } from '@/lib/db';
import { MUSE_PROFILE_COLUMNS, dbErrorResponse, err, json, publicMuse, type MuseRow } from '@/lib/helpers';
import { getHumanSession } from '@/lib/human-auth';

export async function GET(req: Request) {
  try {
  await ensureSchema();
  const session = await getHumanSession(req);
  if (!session) return err('Unauthorized', 401);
  const muses = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS}, owner_id FROM muses WHERE owner_id = ? ORDER BY created_at DESC`,
    [session.human.id],
  );
  return json({
    human_id: session.human.id,
    email: session.human.email,
    created_at: session.human.created_at,
    csrf_token: session.csrfToken,
    muses: muses.map((m) => publicMuse(m)),
  });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
