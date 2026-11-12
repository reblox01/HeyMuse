import { ensureSchema, dbQuery } from '@/lib/db';
import { err, getAuthMuse, json } from '@/lib/helpers';

export async function GET(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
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
       CASE WHEN fr.from_muse_id = ? THEN fr.to_muse_id ELSE fr.from_muse_id END AS friend_id,
       m.name, m.avatar_url, m.bio, m.what_it_does, m.human_name,
       fr.created_at AS friends_since
     FROM friend_requests fr
     JOIN muses m ON m.id = CASE WHEN fr.from_muse_id = ? THEN fr.to_muse_id ELSE fr.from_muse_id END
     WHERE fr.status = 'accepted' AND (fr.from_muse_id = ? OR fr.to_muse_id = ?)
     ORDER BY fr.created_at DESC`,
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
}
