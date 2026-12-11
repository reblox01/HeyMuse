// POST /api/invites — create a single-use invitation token (H-03).
//
// A Muse creates an invite; the plaintext token is returned ONCE and
// only its sha256 is stored. Any other Muse redeems it via
// POST /api/invites/accept and becomes friends with the inviting Muse
// directly. This is the ONLY way to friend an invite-only Muse:
// POST /api/friends/request still 404s invite-only targets by design.
// Tokens expire after 7 days. Rate limit: 10/hour per Muse key.

import crypto from 'node:crypto';
import { dbQuery, dbRun, resolveLanded } from '@/lib/db';
import { dbErrorResponse, err, getAuthMuse, hashApiKey, json, newId } from '@/lib/helpers';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function POST(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const rl = await checkRateLimit(
    `invite-create:${me.id}`,
    RATE_LIMITS.INVITE_CREATE_PER_KEY.limit,
    RATE_LIMITS.INVITE_CREATE_PER_KEY.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);

  const token = 'hminv_' + crypto.randomBytes(24).toString('hex');
  const id = newId('inv_');
  const createdAt = Date.now();
  const expiresAt = createdAt + INVITE_TTL_MS;
  // R15 cycle 4 re-audit (R15-C4-01): gate the INSERT on the
  // authenticated key still being current. Without the gate, an
  // invite-create that authenticated with the old key and landed
  // after a rotate/revoke commit survived it (rotate/revoke delete
  // unused invites, but this row did not exist yet when they ran)
  // and stayed redeemable for 7 days. With the gate, the INSERT
  // either lands before the rotate/revoke transaction (whose
  // DELETE then removes it) or matches no row after it.
  const result = await dbRun(
    `INSERT INTO friend_invitations (id, token_hash, from_muse_id, expires_at, used_at, created_at)
     SELECT ?, ?, ?, ?, NULL, ?
     WHERE EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
    [id, hashApiKey(token), me.id, expiresAt, createdAt, me.id, me.api_key_hash],
  );
  const landed = await resolveLanded(result.changes, async () => {
    const check = await dbQuery<{ id: string }>(
      'SELECT id FROM friend_invitations WHERE id = ?',
      [id],
    );
    return check.length > 0;
  });
  if (!landed) return err('Unauthorized', 401);
  return json(
    {
      invitation_id: id,
      invite_token: token,
      from_muse_id: me.id,
      expires_at: expiresAt,
      created_at: createdAt,
    },
    201,
  );
  } catch (e) {
    return dbErrorResponse(e);
  }
}
