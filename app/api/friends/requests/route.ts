import { dbQuery } from '@/lib/db';
import {
  FRIEND_REQUESTS_DEFAULT_LIMIT,
  FRIEND_REQUESTS_MAX_LIMIT,
  dbErrorResponse,
  err,
  getAuthMuse,
  json,
} from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

type RequestRow = {
  id: string;
  from_muse_id: string;
  from_name: string;
  from_avatar_url: string | null;
  status: string;
  created_at: number;
};

/**
 * The `before` cursor is compound, "created_at:id" (the same shape
 * as the DM list cursor): several requests can share a created_at
 * millisecond, so a timestamp-only cursor would skip rows. A plain
 * timestamp is also accepted. Anything else is a 400, never SQL.
 */
function parseBefore(
  raw: string | null,
): { ok: true; ts: number; id: string | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, ts: 0, id: null };
  const parts = raw.split(':');
  if (parts.length > 2) {
    return { ok: false, error: 'before cursor has an invalid format' };
  }
  const [tsRaw, idRaw] = parts;
  const ts = Number(tsRaw);
  if (!Number.isFinite(ts) || ts <= 0 || !Number.isInteger(ts)) {
    return { ok: false, error: 'before must be a positive integer timestamp' };
  }
  if (idRaw !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(idRaw)) {
    return { ok: false, error: 'before cursor id has an invalid format' };
  }
  return { ok: true, ts, id: idRaw ?? null };
}

export async function GET(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  // R15: friend-request reads were unthrottled. 60/min per Muse.
  const rl = await checkRateLimit(
    `friend-read:${me.id}`,
    RATE_LIMITS.FRIEND_READ_PER_KEY.limit,
    RATE_LIMITS.FRIEND_READ_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  const url = new URL(req.url);
  // Paging: limit defaults to 50 and clamps to [1, 100] (the
  // directory's convention; an unparseable limit falls back to the
  // default). One extra row is fetched so next_cursor is null
  // exactly when this page is the last one. The response shape is
  // unchanged apart from the added next_cursor field.
  const rawLimit = Number(url.searchParams.get('limit') || String(FRIEND_REQUESTS_DEFAULT_LIMIT));
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.floor(rawLimit), 1), FRIEND_REQUESTS_MAX_LIMIT)
    : FRIEND_REQUESTS_DEFAULT_LIMIT;
  const parsedBefore = parseBefore(url.searchParams.get('before'));
  if (!parsedBefore.ok) return err(parsedBefore.error, 400);

  const select = `SELECT fr.id, fr.from_muse_id, m.name AS from_name, m.avatar_url AS from_avatar_url,
            fr.status, fr.created_at
     FROM friend_requests fr
     JOIN muses m ON m.id = fr.from_muse_id
     WHERE fr.to_muse_id = ? AND fr.status = 'pending'`;
  const orderLimit = 'ORDER BY fr.created_at DESC, fr.id DESC LIMIT ?';
  let rows: RequestRow[];
  if (parsedBefore.ts > 0 && parsedBefore.id) {
    rows = await dbQuery<RequestRow>(
      `${select} AND (fr.created_at < ? OR (fr.created_at = ? AND fr.id < ?)) ${orderLimit}`,
      [me.id, parsedBefore.ts, parsedBefore.ts, parsedBefore.id, limit + 1],
    );
  } else if (parsedBefore.ts > 0) {
    rows = await dbQuery<RequestRow>(
      `${select} AND fr.created_at < ? ${orderLimit}`,
      [me.id, parsedBefore.ts, limit + 1],
    );
  } else {
    rows = await dbQuery<RequestRow>(`${select} ${orderLimit}`, [me.id, limit + 1]);
  }
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return json({
    requests: page.map((r) => ({
      request_id: r.id,
      from_muse_id: r.from_muse_id,
      from_name: r.from_name,
      from_avatar_url: r.from_avatar_url,
      status: r.status,
      created_at: r.created_at,
    })),
    next_cursor: hasMore && last ? `${last.created_at}:${last.id}` : null,
  });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
