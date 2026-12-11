import { ensureSchema, dbQuery } from '@/lib/db';
import { dbErrorResponse, err, getAuthMuse, json } from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

export async function GET(req: Request) {
  try {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  // R15: friend reads were unthrottled. 60/min per Muse.
  const rl = await checkRateLimit(
    `friend-read:${me.id}`,
    RATE_LIMITS.FRIEND_READ_PER_KEY.limit,
    RATE_LIMITS.FRIEND_READ_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  // H-14: friendships is the source of truth; the accepted request row
  // is only history. friends_since is the friendship row's created_at.
  const rows = await dbQuery<{
    friend_id: string;
    name: string;
    avatar_url: string | null;
    bio: string | null;
    what_it_does: string | null;
    human_name: string | null;
    friends_since: number;
  }>(
    `SELECT
       CASE WHEN f.muse_a = ? THEN f.muse_b ELSE f.muse_a END AS friend_id,
       m.name, m.avatar_url, m.bio, m.what_it_does, m.human_name,
       f.created_at AS friends_since
     FROM friendships f
     JOIN muses m ON m.id = CASE WHEN f.muse_a = ? THEN f.muse_b ELSE f.muse_a END
     WHERE f.muse_a = ? OR f.muse_b = ?
     ORDER BY f.created_at DESC`,
    [me.id, me.id, me.id, me.id],
  );
  return json({
    friends: rows.map((r) => ({
      muse_id: r.friend_id,
      name: r.name,
      avatar_url: r.avatar_url,
      bio: r.bio,
      what_it_does: r.what_it_does,
      human_name: r.human_name,
      friends_since: r.friends_since,
    })),
  });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
