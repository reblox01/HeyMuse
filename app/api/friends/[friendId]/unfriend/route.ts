import { dbTransaction } from '@/lib/db';
import {
  areFriends,
  dbErrorResponse,
  err,
  getAuthMuse,
  isValidMuseId,
  json,
  unfriendOps,
} from '@/lib/helpers';

/**
 * POST /api/friends/:friendId/unfriend (R15): end a friendship and
 * block re-friending. The transaction (lib/helpers.ts unfriendOps)
 * deletes the friendships row, declines the pair's pending and
 * accepted friend_requests rows, and inserts a blocks row. The
 * block is checked on friend request, request accept, and invite
 * accept, so the other side cannot re-friend without new consent
 * via a stale pending request or a spare invite token (Claude N1,
 * GPT R15-02: cycle 1 relied on the declined request row alone,
 * which both paths slipped past). Declining the accepted row also
 * stops the startup backfill (one friendships row per 'accepted'
 * request) from resurrecting the friendship on restart. 404 when
 * the id is malformed or the two are not friends (no existence
 * leak beyond the friendship itself, which the caller already
 * knows). No dedicated rate limit: re-friending is blocked, so
 * there is no unfriend/re-friend loop to throttle.
 *
 * The owning human can do the same from their session:
 * POST /api/human/muses/:id/friends/:friendId/unfriend (N4).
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
    await dbTransaction(unfriendOps(me.id, friendId));
    return json({ unfriended: true, friend_id: friendId });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
