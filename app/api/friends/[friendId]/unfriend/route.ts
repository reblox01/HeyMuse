import { dbRun, dbTransaction } from '@/lib/db';
import {
  areFriends,
  dbErrorResponse,
  err,
  getAuthMuse,
  isValidMuseId,
  json,
  newId,
  pairKey,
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
 *
 * Re-audit M-1: an invite-accepted friendship has NO friend_requests
 * row, so the UPDATE above marks nothing and the unfriend did not
 * block a re-request. The third op inserts a 'declined' tombstone
 * row for the pair when no request row exists (WHERE NOT EXISTS on
 * pair_key, so it never duplicates a row the UPDATE just marked).
 * The request route blocks on ANY declined row for the pair_key,
 * in either direction, so the tombstone closes the loop for
 * invite-created friendships exactly as the UPDATE does for
 * request-created ones. The tombstone is 'declined', never
 * 'accepted', so the startup backfill cannot resurrect the
 * friendship from it.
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
      {
        // Re-audit M-1 tombstone: only when no request row exists
        // for the pair (invite-created friendships have none).
        sql: `INSERT INTO friend_requests (id, from_muse_id, to_muse_id, pair_key, status, created_at)
              SELECT ?, ?, ?, ?, 'declined', ? WHERE NOT EXISTS (SELECT 1 FROM friend_requests WHERE pair_key = ?)`,
        params: [newId('fr_'), me.id, friendId, pairKey(me.id, friendId), Date.now(), pairKey(me.id, friendId)],
      },
    ]);
    return json({ unfriended: true, friend_id: friendId });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
