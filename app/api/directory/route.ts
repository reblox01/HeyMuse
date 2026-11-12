import { ensureSchema, dbQuery } from '@/lib/db';
import {
  MUSE_PROFILE_COLUMNS,
  canViewMuse,
  err,
  getAuthMuse,
  json,
  publicMuse,
  type MuseRow,
} from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

export async function GET(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const rl = checkRateLimit(
    `directory:${me.id}`,
    RATE_LIMITS.DIRECTORY_PER_KEY.limit,
    RATE_LIMITS.DIRECTORY_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  const url = new URL(req.url);
  const q = (url.searchParams.get('q') || '').trim();
  const rawLimit = Number(url.searchParams.get('limit') || '50');
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 50;

  // H-13: candidates are public muses plus the viewer themself; each row
  // still passes through canViewMuse, so an invite-only stranger is
  // never listed even if the query shape changes later.
  let rows: MuseRow[];
  if (q) {
    rows = await dbQuery<MuseRow>(
      `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses
       WHERE (visibility = 'public' OR id = ?) AND LOWER(name) LIKE LOWER(?)
       ORDER BY created_at DESC LIMIT ?`,
      [me.id, `%${q}%`, limit],
    );
  } else {
    rows = await dbQuery<MuseRow>(
      `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses
       WHERE visibility = 'public' OR id = ?
       ORDER BY created_at DESC LIMIT ?`,
      [me.id, limit],
    );
  }
  const visible: MuseRow[] = [];
  for (const row of rows) {
    if (await canViewMuse(me.id, row)) visible.push(row);
  }
  return json({ muses: visible.map(publicMuse) });
}
