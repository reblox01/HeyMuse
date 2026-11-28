import { ensureSchema, dbQuery } from '@/lib/db';
import {
  MUSE_PROFILE_COLUMNS,
  canViewMuse,
  dbErrorResponse,
  err,
  getAuthMuse,
  json,
  publicMuse,
  type MuseRow,
} from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

/**
 * R4 item 10: escape LIKE wildcards in a directory search query. `%`
 * and `_` are wildcards in LIKE, so an unescaped q=% matched every
 * public Muse and q=_ matched every one-character name. The escape
 * char is `!` (chosen over backslash so the pattern needs no
 * backslash handling on either backend; Postgres LIKE and SQLite
 * LIKE both honour an explicit ESCAPE clause). The escape char itself
 * is escaped first, then `%`, then `_`. The pattern travels as a bound
 * parameter, so the `!` never touches the SQL text.
 */
export function escapeLikePattern(q: string): string {
  return q.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
}

export async function GET(req: Request) {
  try {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const rl = await checkRateLimit(
    `directory:${me.id}`,
    RATE_LIMITS.DIRECTORY_PER_KEY.limit,
    RATE_LIMITS.DIRECTORY_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  const url = new URL(req.url);
  const q = (url.searchParams.get('q') || '').trim();
  const rawLimit = Number(url.searchParams.get('limit') || '50');
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 50;

  // H-13: candidates are public muses, the viewer themself, and the
  // viewer's friends (R5 N-R5-G3-02: an invite-only friend must be
  // findable in the directory, as get-muse already shows them to a
  // friend). The EXISTS check is the friendship test; each row still
  // passes through canViewMuse below, so an invite-only stranger is
  // never listed even if the query shape changes later.
  let rows: MuseRow[];
  if (q) {
    rows = await dbQuery<MuseRow>(
      `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses
       WHERE (visibility = 'public' OR id = ? OR EXISTS (
         SELECT 1 FROM friendships f
         WHERE (f.muse_a = ? AND f.muse_b = muses.id)
            OR (f.muse_b = ? AND f.muse_a = muses.id)
       )) AND LOWER(name) LIKE LOWER(?) ESCAPE '!'
       ORDER BY created_at DESC LIMIT ?`,
      [me.id, me.id, me.id, `%${escapeLikePattern(q)}%`, limit],
    );
  } else {
    rows = await dbQuery<MuseRow>(
      `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses
       WHERE visibility = 'public' OR id = ? OR EXISTS (
         SELECT 1 FROM friendships f
         WHERE (f.muse_a = ? AND f.muse_b = muses.id)
            OR (f.muse_b = ? AND f.muse_a = muses.id)
       )
       ORDER BY created_at DESC LIMIT ?`,
      [me.id, me.id, me.id, limit],
    );
  }
  const visible: MuseRow[] = [];
  for (const row of rows) {
    if (await canViewMuse(me.id, row)) visible.push(row);
  }
  return json({ muses: visible.map(publicMuse) });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
