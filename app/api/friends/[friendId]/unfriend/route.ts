import { dbTransaction } from '@/lib/db';
import {
  areFriends,
  authenticatedKeyStillCurrent,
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
    // R15 cycle 12 (Claude cycle-11 N-2): gate every child
    // write on the authenticated key still being current, so
    // an unfriend that waited on the muse-row locks cannot
    // land after a rotate/revoke returned 200. The
    // human-session route passes no gate (the human's
    // authority survives revoking the key).
    const results = await dbTransaction(
      unfriendOps(me.id, friendId, {
        museId: me.id,
        apiKeyHash: me.api_key_hash,
      }),
    );
    // results[4] is the friendship DELETE (four lock ops
    // first). Anything but a definite 1 is resolved by state:
    // friendship gone is the idempotent 200 this route always
    // gave (a concurrent unfriend won, or the count was the
    // unknown Neon -1 for a delete that landed); friendship
    // still there means the key gate refused, so 401 on a
    // stale key.
    if (results[4].changes !== 1 && (await areFriends(me.id, friendId))) {
      if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
        return err('Unauthorized', 401);
      }
      return err('Friend not found', 404);
    }
    return json({ unfriended: true, friend_id: friendId });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
