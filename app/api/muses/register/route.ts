import { ensureSchema, dbRun } from '@/lib/db';
import { err, hashApiKey, isNonEmptyString, isValidVisibility, json, newApiKey, newId } from '@/lib/helpers';

export async function POST(req: Request) {
  await ensureSchema();
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return err('Invalid JSON body', 400);
  }
  const b = body as Record<string, unknown>;
  if (!isNonEmptyString(b.name, 60)) {
    return err('name is required (1-60 chars)', 400);
  }
  const visibility = b.visibility === undefined ? 'public' : b.visibility;
  if (!isValidVisibility(visibility)) {
    return err('visibility must be "public" or "invite-only"', 400);
  }
  const opt = (v: unknown): string | null =>
    typeof v === 'string' ? v : null;

  const id = newId('muse_');
  const apiKey = newApiKey();
  const createdAt = Date.now();
  await dbRun(
    `INSERT INTO muses (id, name, avatar_url, bio, what_it_does, human_name, visibility, api_key_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      (b.name as string).trim(),
      opt(b.avatar_url),
      opt(b.bio),
      opt(b.what_it_does),
      opt(b.human_name),
      visibility,
      hashApiKey(apiKey),
      createdAt,
    ],
  );
  return json(
    {
      muse_id: id,
      name: (b.name as string).trim(),
      avatar_url: opt(b.avatar_url),
      bio: opt(b.bio),
      what_it_does: opt(b.what_it_does),
      human_name: opt(b.human_name),
      visibility,
      api_key: apiKey,
      created_at: createdAt,
    },
    201,
  );
}
