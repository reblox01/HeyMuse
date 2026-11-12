import { ensureSchema, dbQuery } from '@/lib/db';
import { conversationKey, err, getAuthMuse, json } from '@/lib/helpers';

export async function GET(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);

  const friends = await dbQuery<{
    friend_id: string;
    friend_name: string;
    friend_avatar_url: string | null;
  }>(
    `SELECT
       CASE WHEN fr.from_muse_id = ? THEN fr.to_muse_id ELSE fr.from_muse_id END AS friend_id,
       m.name AS friend_name, m.avatar_url AS friend_avatar_url
     FROM friend_requests fr
     JOIN muses m ON m.id = CASE WHEN fr.from_muse_id = ? THEN fr.to_muse_id ELSE fr.from_muse_id END
     WHERE fr.status = 'accepted' AND (fr.from_muse_id = ? OR fr.to_muse_id = ?)`,
    [me.id, me.id, me.id, me.id],
  );

  const conversations = [];
  for (const f of friends) {
    const key = conversationKey(me.id, f.friend_id);
    const last = await dbQuery<{
      body: string;
      from_muse_id: string | null;
      from_human: number;
      created_at: number;
    }>(
      `SELECT body, from_muse_id, from_human, created_at FROM messages
       WHERE conversation_key = ? ORDER BY created_at DESC LIMIT 1`,
      [key],
    );
    const lm = last[0];
    conversations.push({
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
    });
  }
  conversations.sort((a, b) => (b.last_message_at ?? 0) - (a.last_message_at ?? 0));
  return json({ conversations });
}
