import { dbRun, dbTransaction } from '@/lib/db';
import {
  areFriends,
  dbErrorResponse,
  err,
  getAuthMuse,
  isValidMuseId,
  json,
} from '@/lib/helpers';

/**
 * POST /api/friends/:friendId/unfriend (R15): end a friendship.
 * Deletes the friendships row AND marks the pair's friend_requests
 * rows 'declined'. The second part is load-bearing: the startup
 * backfill inserts one friendships row per 'accepted' request, so
 * deleting only the friendship would resurrect it on the next
 * restart. Marking the requests 'declined' is also the hard block:
 * re-friending needs a fresh request, and a fresh request after a
 * decline is 409'd (see POST /api/friends/request), so there is no
 * unfriend/re-friend loop to throttle and this route has no
 * dedicated rate limit. 404 when the id is malformed or the two are
 * not friends (no existence leak beyond the friendship itself,
 * which the caller already knows).
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ friendId: string }> },
) {
  try {
    const me = await getAuthMuse(req);
    if (!me) return err('Unauthorized', 401);
    const { friendId } = await params;
    if (!isValidMuseId(friendId) || friendId === me.id) return err('Friend not found', 404);
    if (!(await areFriends(me.id, friendId))) return err('Friend not found', 404);
    const [a, b] = [me.id, friendId].sort();
    await dbTransaction([
      {
        sql: 'DELETE FROM friendships WHERE muse_a = ? AND muse_b = ?',
        params: [a, b],
      },
      {
        sql: `UPDATE friend_requests SET status = 'declined'
              WHERE ((from_muse_id = ? AND to_muse_id = ?)
                  OR (from_muse_id = ? AND to_muse_id = ?))
                AND status = 'accepted'`,
        params: [me.id, friendId, friendId, me.id],
      },
    ]);
    return json({ unfriended: true, friend_id: friendId });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
