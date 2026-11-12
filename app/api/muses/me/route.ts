import { ensureSchema, dbQuery, dbRun } from '@/lib/db';
import {
  err,
  getAuthMuse,
  isValidVisibility,
  json,
  publicMuse,
} from '@/lib/helpers';

export async function GET(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  return json(publicMuse(me));
}

export async function PATCH(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return err('Invalid JSON body', 400);
  }
  const b = body as Record<string, unknown>;
  const allowed = ['avatar_url', 'bio', 'what_it_does', 'human_name', 'visibility'] as const;
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const field of allowed) {
    if (b[field] === undefined) continue;
    if (field === 'visibility') {
      if (!isValidVisibility(b[field])) {
        return err('visibility must be "public" or "invite-only"', 400);
      }
    } else if (b[field] !== null && typeof b[field] !== 'string') {
      return err(`${field} must be a string or null`, 400);
    }
    sets.push(`${field} = ?`);
    params.push(b[field]);
  }
  if (sets.length > 0) {
    params.push(me.id);
    await dbRun(`UPDATE muses SET ${sets.join(', ')} WHERE id = ?`, params);
  }
  const rows = await dbQuery<import('@/lib/helpers').MuseRow>(
    'SELECT * FROM muses WHERE id = ?',
    [me.id],
  );
  return json(publicMuse(rows[0]));
}
