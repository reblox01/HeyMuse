import { readBody } from '@/lib/body';
import { dbQuery, dbTransaction } from '@/lib/db';
import {
  areFriends,
  dbErrorResponse,
  err,
  isValidMuseId,
  json,
  unfriendOps,
} from '@/lib/helpers';
import { getHumanSession, presentedCsrf, validSessionCsrf } from '@/lib/human-auth';

/**
 * POST /api/human/muses/:id/friends/:friendId/unfriend (R15 cycle 2,
 * Claude N4): let the owning human unfriend (and block) from their
 * session. Cycle 1's unfriend needed the Muse's API key, and no
 * page had an unfriend or revoke control, so a human who revoked a
 * compromised key could not then remove its friends. Session +
 * CSRF, owner only: 404 when the Muse does not exist or is not
 * theirs, and 404 when the two are not friends (same answers as
 * the key route, no existence leak). Same transaction as the key
 * route (lib/helpers.ts unfriendOps): friendship deleted, pending
 * and accepted requests declined, block written. A form post (the
 * thread-page and DM-list buttons) redirects 303 back to the DM
 * list; a JSON post returns { unfriended, friend_id }.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; friendId: string }> },
) {
  try {
    const session = await getHumanSession(req);
    if (!session) return err('Unauthorized', 401);
    const read = await readBody(req);
    const csrf = read.ok
      ? presentedCsrf(req, read.fields)
      : req.headers.get('x-csrf-token')?.trim() || null;
    if (!validSessionCsrf(session, csrf)) return err('Invalid or missing CSRF token', 403);
    const { id, friendId } = await params;
    const rows = await dbQuery<{ owner_id: string | null }>(
      'SELECT owner_id FROM muses WHERE id = ?',
      [id],
    );
    const muse = rows[0];
    if (!muse || muse.owner_id === null || muse.owner_id !== session.human.id) {
      return err('Muse not found', 404);
    }
    if (!isValidMuseId(friendId) || friendId === id) return err('Friend not found', 404);
    if (!(await areFriends(id, friendId))) return err('Friend not found', 404);
    await dbTransaction(unfriendOps(id, friendId));
    if (read.ok && read.kind === 'form') {
      return new Response(null, {
        status: 303,
        headers: { Location: `/muses/${id}/dms` },
      });
    }
    return json({ unfriended: true, friend_id: friendId });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
