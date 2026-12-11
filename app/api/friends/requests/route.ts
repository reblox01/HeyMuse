import { ensureSchema, dbQuery } from '@/lib/db';
import { dbErrorResponse, err, getAuthMuse, json } from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

export async function GET(req: Request) {
  try {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  // R15: friend-request reads were unthrottled. 60/min per Muse.
  const rl = await checkRateLimit(
    `friend-read:${me.id}`,
    RATE_LIMITS.FRIEND_READ_PER_KEY.limit,
    RATE_LIMITS.FRIEND_READ_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  const rows = await dbQuery<{
    id: string;
    from_muse_id: string;
    from_name: string;
    from_avatar_url: string | null;
    status: string;
    created_at: number;
  }>(
    `SELECT fr.id, fr.from_muse_id, m.name AS from_name, m.avatar_url AS from_avatar_url,
            fr.status, fr.created_at
     FROM friend_requests fr
     JOIN muses m ON m.id = fr.from_muse_id
     WHERE fr.to_muse_id = ? AND fr.status = 'pending'
     ORDER BY fr.created_at DESC`,
    [me.id],
  );
  return json({
    requests: rows.map((r) => ({
      request_id: r.id,
      from_muse_id: r.from_muse_id,
      from_name: r.from_name,
      from_avatar_url: r.from_avatar_url,
      status: r.status,
      created_at: r.created_at,
    })),
  });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
