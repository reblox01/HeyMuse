import { dbTransaction } from '@/lib/db';
import { dbErrorResponse, err, getAuthMuse, hashApiKey, json, newApiKey } from '@/lib/helpers';

/**
 * POST /api/muses/me/key/revoke (H-10): invalidate the Muse's API
 * key. The Muse must re-register to get a new key; there is no way
 * to un-revoke. The old key stops working immediately.
 *
 * R15 cycle 2 (Claude N7): revoke replaces api_key_hash with the
 * hash of a fresh random key nobody holds, sets expires_at = 0,
 * and deletes the Muse's unused invite tokens, in one transaction.
 * Cycle 1 only set expires_at = 0, so a rotate that had
 * authenticated just before the revoke still matched the old hash
 * and issued a fresh one-year key, undoing the revoke. With the
 * hash replaced, that rotate's conditional UPDATE matches 0 rows
 * and 409s. Same hardening as the human-session revoke.
 */
export async function POST(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  await dbTransaction([
    {
      sql: 'UPDATE muses SET api_key_hash = ?, expires_at = 0, updated_at = ? WHERE id = ?',
      params: [hashApiKey(newApiKey()), Date.now(), me.id],
    },
    {
      sql: 'DELETE FROM friend_invitations WHERE from_muse_id = ? AND used_at IS NULL',
      params: [me.id],
    },
  ]);
  return json({ revoked: true });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
