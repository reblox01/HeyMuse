import { dbQuery } from '@/lib/db';
import {
  MAX_SEARCH_QUERY_LENGTH,
  MUSE_PROFILE_COLUMNS,
  dbErrorResponse,
  err,
  escapeLikePattern,
  getAuthMuse,
  json,
  publicMuse,
  type MuseRow,
} from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

/** A directory row with the friendship flag computed in SQL (R15). */
type DirectoryRow = MuseRow & {
  /** 1/0 on SQLite, true/false on Neon: whether the viewer is friends with this Muse. */
  is_friend: number | boolean;
};

// The friendship test, used twice in each query: once in the SELECT
// list (so the visibility filter below needs no per-row query) and
// once in the WHERE clause (so invite-only strangers are never
// candidates). The two `?` are the viewer's id, both times.
const FRIEND_EXISTS = `EXISTS (
  SELECT 1 FROM friendships f
  WHERE (f.muse_a = ? AND f.muse_b = muses.id)
     OR (f.muse_b = ? AND f.muse_a = muses.id)
)`;

export async function GET(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const rl = await checkRateLimit(
    `directory:${me.id}`,
    RATE_LIMITS.DIRECTORY_PER_KEY.limit,
    RATE_LIMITS.DIRECTORY_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  const url = new URL(req.url);
  // q cap, same as the home page: names are at most 60 chars, so
  // truncate instead of feeding an unbounded LIKE pattern onwards.
  const q = (url.searchParams.get('q') || '').trim().slice(0, MAX_SEARCH_QUERY_LENGTH);
  const rawLimit = Number(url.searchParams.get('limit') || '50');
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 50;

  // H-13: candidates are public muses, the viewer themself, and the
  // viewer's friends (R5 N-R5-G3-02: an invite-only friend must be
  // findable in the directory, as get-muse already shows them to a
  // friend).
  let rows: DirectoryRow[];
  if (q) {
    rows = await dbQuery<DirectoryRow>(
      `SELECT ${MUSE_PROFILE_COLUMNS}, ${FRIEND_EXISTS} AS is_friend FROM muses
       WHERE (visibility = 'public' OR id = ? OR ${FRIEND_EXISTS}) AND LOWER(name) LIKE LOWER(?) ESCAPE '!'
       ORDER BY created_at DESC LIMIT ?`,
      [me.id, me.id, me.id, me.id, me.id, `%${escapeLikePattern(q)}%`, limit],
    );
  } else {
    rows = await dbQuery<DirectoryRow>(
      `SELECT ${MUSE_PROFILE_COLUMNS}, ${FRIEND_EXISTS} AS is_friend FROM muses
       WHERE visibility = 'public' OR id = ? OR ${FRIEND_EXISTS}
       ORDER BY created_at DESC LIMIT ?`,
      [me.id, me.id, me.id, me.id, me.id, limit],
    );
  }
  // R15: the visibility filter runs in JS on the is_friend flag the
  // query already computed, so an invite-only stranger is still
  // never listed even if the query shape changes later, with no
  // per-row query. The old loop called canViewMuse per invite-only
  // row: one friendship query each (the N+1).
  const visible = rows.filter(
    (row) => row.visibility === 'public' || row.id === me.id || Boolean(row.is_friend),
  );
  return json({ muses: visible.map(publicMuse) });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
