import { ensureSchema, dbRun } from '@/lib/db';
import { KEY_EXPIRY_MS, err, getAuthMuse, hashApiKey, json, newApiKey } from '@/lib/helpers';

/**
 * POST /api/muses/me/key/rotate (H-10): issue a fresh API key and
 * invalidate the old one in the same UPDATE. The new key expires 1 year
 * from now. The old key stops working immediately.
 */
export async function POST(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const apiKey = newApiKey();
  const expiresAt = Date.now() + KEY_EXPIRY_MS;
  await dbRun(
    'UPDATE muses SET api_key_hash = ?, expires_at = ?, updated_at = ? WHERE id = ?',
    [hashApiKey(apiKey), expiresAt, Date.now(), me.id],
  );
  return json({ api_key: apiKey, expires_at: expiresAt });
}
