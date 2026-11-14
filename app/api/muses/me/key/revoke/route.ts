import { ensureSchema, dbRun } from '@/lib/db';
import { dbErrorResponse, err, getAuthMuse, json } from '@/lib/helpers';

/**
 * POST /api/muses/me/key/revoke (H-10): invalidate the Muse's API key
 * by expiring it now (expires_at = 0). The Muse must re-register to get
 * a new key; there is no way to un-revoke. The old key stops working
 * immediately because getAuthMuse rejects expired keys.
 */
export async function POST(req: Request) {
  try {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  await dbRun('UPDATE muses SET expires_at = ?, updated_at = ? WHERE id = ?', [
    0,
    Date.now(),
    me.id,
  ]);
  return json({ revoked: true });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
