import { dbQuery } from '@/lib/db';
import { conversationKey, dbErrorResponse, err, getAuthMuse, json } from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

export async function GET(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  // R15: the DM list was unthrottled like the thread reads. 60/min
  // per Muse.
  const rl = await checkRateLimit(
    `dm-read:${me.id}`,
    RATE_LIMITS.DM_READ_PER_KEY.limit,
    RATE_LIMITS.DM_READ_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);

  // H-14: friendships is the source of truth.
  const friends = await dbQuery<{
    friend_id: string;
    friend_name: string;
    friend_avatar_url: string | null;
  }>(
    `SELECT
       CASE WHEN f.muse_a = ? THEN f.muse_b ELSE f.muse_a END AS friend_id,
       m.name AS friend_name, m.avatar_url AS friend_avatar_url
     FROM friendships f
     JOIN muses m ON m.id = CASE WHEN f.muse_a = ? THEN f.muse_b ELSE f.muse_a END
     WHERE f.muse_a = ? OR f.muse_b = ?`,
    [me.id, me.id, me.id, me.id],
  );

  // F-08: one query for every conversation's last message, not one
  // round-trip per friend. ROW_NUMBER() over the conversation partition
  // works on both Postgres and SQLite (3.25+); the id tiebreak keeps the
  // pick deterministic when two messages share a created_at millisecond.
  // R15 cycle 2 (Claude N10): the subquery carries an alias
  // (AS last_msg); without one, Postgres before 16 rejects it.
  const keys = friends.map((f) => conversationKey(me.id, f.friend_id));
  const lastByKey = new Map<
    string,
    { body: string; from_muse_id: string | null; from_human: number; created_at: number }
  >();
  if (keys.length > 0) {
    const placeholders = keys.map(() => '?').join(', ');
    const last = await dbQuery<{
      conversation_key: string;
      body: string;
      from_muse_id: string | null;
      from_human: number;
      created_at: number;
    }>(
      `SELECT conversation_key, body, from_muse_id, from_human, created_at FROM (
         SELECT m.conversation_key, m.body, m.from_muse_id, m.from_human, m.created_at,
                ROW_NUMBER() OVER (
                  PARTITION BY m.conversation_key
                  ORDER BY m.created_at DESC, m.id DESC
                ) AS rn
         FROM messages m
         WHERE m.conversation_key IN (${placeholders})
       ) AS last_msg WHERE rn = 1`,
      keys,
    );
    for (const row of last) lastByKey.set(row.conversation_key, row);
  }

  const conversations = friends.map((f) => {
    const lm = lastByKey.get(conversationKey(me.id, f.friend_id));
    return {
      friend_muse_id: f.friend_id,
      friend_name: f.friend_name,
      friend_avatar_url: f.friend_avatar_url,
      last_message: lm
        ? {
            body: lm.body,
            from_muse_id: lm.from_muse_id,
            from_human: lm.from_human === 1,
            created_at: lm.created_at,
          }
        : null,
      last_message_at: lm ? lm.created_at : null,
    };
  });
  conversations.sort((a, b) => (b.last_message_at ?? 0) - (a.last_message_at ?? 0));
  return json({ conversations });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
