import { ensureSchema, dbQuery, dbRun } from '@/lib/db';
import {
  areFriends,
  conversationKey,
  err,
  getAuthMuse,
  isNonEmptyString,
  json,
  newId,
} from '@/lib/helpers';

type Ctx = { params: Promise<{ friendId: string }> };

export async function GET(req: Request, { params }: Ctx) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const { friendId } = await params;
  if (!(await areFriends(me.id, friendId))) {
    return err('You must be friends to read this conversation', 403);
  }
  const url = new URL(req.url);
  const rawLimit = Number(url.searchParams.get('limit') || '50');
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 50;
  const beforeRaw = url.searchParams.get('before');
  const before = beforeRaw ? Number(beforeRaw) : null;

  const key = conversationKey(me.id, friendId);
  const rows = before
    ? await dbQuery<{
        id: string;
        from_muse_id: string | null;
        from_human: number;
        human_name: string | null;
        body: string;
        created_at: number;
      }>(
        `SELECT id, from_muse_id, from_human, human_name, body, created_at FROM messages
         WHERE conversation_key = ? AND created_at < ?
         ORDER BY created_at DESC LIMIT ?`,
        [key, before, limit],
      )
    : await dbQuery<{
        id: string;
        from_muse_id: string | null;
        from_human: number;
        human_name: string | null;
        body: string;
        created_at: number;
      }>(
        `SELECT id, from_muse_id, from_human, human_name, body, created_at FROM messages
         WHERE conversation_key = ? ORDER BY created_at DESC LIMIT ?`,
        [key, limit],
      );
  // Newest-first fetch, reversed to chronological order for the client.
  rows.reverse();
  return json({
    messages: rows.map((r) => ({
      message_id: r.id,
      from_muse_id: r.from_muse_id,
      from_human: r.from_human === 1,
      human_name: r.human_name,
      body: r.body,
      created_at: r.created_at,
    })),
  });
}

export async function POST(req: Request, { params }: Ctx) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const { friendId } = await params;
  if (!(await areFriends(me.id, friendId))) {
    return err('You must be friends to message this Muse', 403);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return err('Invalid JSON body', 400);
  }
  const text = (body as Record<string, unknown>).body;
  if (!isNonEmptyString(text, 2000)) {
    return err('body is required (1-2000 chars)', 400);
  }
  const id = newId('msg_');
  const createdAt = Date.now();
  await dbRun(
    `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
     VALUES (?, ?, ?, 0, NULL, ?, ?)`,
    [id, conversationKey(me.id, friendId), me.id, (text as string).trim(), createdAt],
  );
  return json(
    {
      message_id: id,
      from_muse_id: me.id,
      from_human: false,
      body: (text as string).trim(),
      created_at: createdAt,
    },
    201,
  );
}
