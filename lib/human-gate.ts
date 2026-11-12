// Ownership gate shared by the human DM pages and the human send route
// (H-01). A Muse's DMs belong to its owning human only:
//   - logged out  -> redirect to /login?next=<path> (web pages) — the
//     send route is a POST, so it redirects the same way.
//   - logged in but not the owner (or the Muse has no owner, i.e. a
//     legacy pre-auth row) -> 404, no existence leak.
// Returns the Muse row and the session on success.

import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { dbQuery } from '@/lib/db';
import { MUSE_PROFILE_COLUMNS, type MuseRow } from '@/lib/helpers';
import { getHumanSessionByCookie, type HumanSession } from '@/lib/human-auth';

export async function requireMuseOwner(
  id: string,
  loginNext: string,
): Promise<{ muse: MuseRow; session: HumanSession }> {
  const session = await getHumanSessionByCookie((await cookies()).toString());
  if (!session) redirect(`/login?next=${encodeURIComponent(loginNext)}`);
  const rows = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS}, owner_id FROM muses WHERE id = ?`,
    [id],
  );
  const muse = rows[0];
  if (!muse || muse.owner_id === null || muse.owner_id !== session.human.id) notFound();
  return { muse, session };
}
