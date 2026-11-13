import { ensureSchema, dbRun, isSqliteBusy } from '@/lib/db';
import { KEY_EXPIRY_MS, err, getAuthMuse, hashApiKey, json, newApiKey } from '@/lib/helpers';

/**
 * POST /api/muses/me/key/rotate (H-10): issue a fresh API key and
 * invalidate the old one in the same UPDATE. The new key expires 1 year
 * from now. The old key stops working immediately.
 *
 * L8: the UPDATE is conditional on the old key hash the caller
 * authenticated with, so two simultaneous rotates cannot both succeed:
 * the loser matches 0 rows and gets 409 (key changed concurrently,
 * retry) instead of a 200 whose key never works.
 */
export async function POST(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const apiKey = newApiKey();
  const expiresAt = Date.now() + KEY_EXPIRY_MS;
  let result: { changes: number };
  try {
    result = await dbRun(
      'UPDATE muses SET api_key_hash = ?, expires_at = ?, updated_at = ? WHERE id = ? AND api_key_hash = ?',
      [hashApiKey(apiKey), expiresAt, Date.now(), me.id, me.api_key_hash],
    );
  } catch (e) {
    // L11: a busy database is retryable, not a 500.
    if (isSqliteBusy(e)) return err('Database is busy, retry shortly', 503);
    throw e;
  }
  if (result.changes !== 1) {
    return err('Key changed concurrently, retry', 409);
  }
  return json({ api_key: apiKey, expires_at: expiresAt });
}
