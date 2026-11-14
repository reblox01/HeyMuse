import { ensureSchema, dbRun, isSqliteBusy } from '@/lib/db';
import { KEY_EXPIRY_MS, dbErrorResponse, err, getAuthMuse, hashApiKey, json, newApiKey } from '@/lib/helpers';

/**
 * POST /api/muses/me/key/rotate (H-10): issue a fresh API key and
 * invalidate the old one in the same UPDATE. The new key expires 1 year
 * from now. The old key stops working immediately.
 *
 * L8: the UPDATE is conditional on the old key hash the caller
 * authenticated with, so two simultaneous rotates cannot both succeed:
 * at most one UPDATE matches a row, so exactly one new key works and
 * the old key is dead either way. What the loser sees depends on
 * timing, not on the UPDATE alone. A loser that authenticated BEFORE
 * the winner's UPDATE landed reaches the UPDATE, matches 0 rows, and
 * gets 409 (key changed concurrently, retry). A loser that
 * authenticates AFTER the winner's UPDATE landed never reaches the
 * UPDATE at all: its old key no longer matches, so getAuthMuse
 * rejects it with 401. Live runs show the 401 case, which is the
 * common one; the 409 branch covers only the authenticate-first race.
 * Either way the invariant holds: exactly one working new key, old
 * key dead. (Comment fixed round 4: it used to promise the loser
 * always gets 409. Behaviour unchanged.)
 */
export async function POST(req: Request) {
  try {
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
  } catch (e) {
    return dbErrorResponse(e);
  }
}
