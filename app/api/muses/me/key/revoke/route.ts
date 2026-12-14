import {
  RevokeIncompleteError,
  dbErrorResponse,
  err,
  getAuthMuse,
  json,
  revokeIncompleteResponse,
  revokeMuseKey,
} from '@/lib/helpers';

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
 * and 409s. Re-audit B-3: it also declines the Muse's outgoing
 * pending friend requests. Same hardening as the human-session
 * revoke; see revokeOps/revokeMuseKey in lib/helpers.ts (cycle 10: pair locks first, Claude cycle-9 N-2).
 */
export async function POST(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  // Cycle 13 re-audit L-2: gated on the authenticated key
  // still being current, so a revoke parked after auth
  // cannot kill a fresh key a rotate committed meanwhile.
  const revoked = await revokeMuseKey(me.id, me.api_key_hash);
  if (!revoked) return err('Unauthorized', 401);
  return json({ revoked: true });
  } catch (e) {
    // Cycle 17 C16-1: the key is already dead, so say so in
    // the body; only the human session can finish cleanup.
    // Cycle 18 N-2: shape built in lib/helpers.ts
    // (revokeIncompleteResponse) so tests drive it directly.
    if (e instanceof RevokeIncompleteError) {
      return revokeIncompleteResponse(e);
    }
    return dbErrorResponse(e);
  }
}
