// POST /api/invites/accept — redeem an invitation token (H-03).
//
// Body: { token }. The accepting Muse becomes friends with the inviting
// Muse directly, in one transaction: the token is marked used and the
// friendships row is inserted together, so a concurrent double-redeem
// cannot create two friendships or reuse the token.
//
// Status codes (picked):
//   404 — no invitation matches this token (unknown token; the hash is
//         the only lookup key, so an unknown token is indistinguishable
//         from a mistyped one).
//   410 — the token exists but is already used or expired. A token
//         holder was legitimately given the token, so telling them it
//         is spent/expired leaks nothing new.
//   400 — accepting your own invite.
//   409 — the two Muses are already friends. The token is NOT consumed
//         in this case: it stays valid for a different Muse to redeem,
//         since an invite names no specific recipient.
//   201 — friendship created.

import { ensureSchema, dbQuery, dbTransaction } from '@/lib/db';
import {
  areFriends,
  dbErrorResponse,
  err,
  getAuthMuse,
  hashApiKey,
  isPlainObject,
  json,
  newId,
} from '@/lib/helpers';

type InvitationRow = {
  id: string;
  from_muse_id: string;
  expires_at: number;
  used_at: number | null;
};

export async function POST(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return err('Invalid JSON body', 400);
  }
  if (!isPlainObject(body)) return err('JSON body must be an object', 400);
  const token = body.token;
  if (typeof token !== 'string' || !token) return err('token is required', 400);

  const rows = await dbQuery<InvitationRow>(
    'SELECT id, from_muse_id, expires_at, used_at FROM friend_invitations WHERE token_hash = ?',
    [hashApiKey(token)],
  );
  const invite = rows[0];
  if (!invite) return err('Invitation not found', 404);
  if (invite.used_at !== null || invite.expires_at <= Date.now()) {
    return err('Invitation already used or expired', 410);
  }
  if (invite.from_muse_id === me.id) return err('Cannot accept your own invitation', 400);
  if (await areFriends(me.id, invite.from_muse_id)) {
    return err('Already friends with this Muse', 409);
  }

  // Mark used + insert friendship in one transaction. The UPDATE only
  // matches a still-unused row (changes == 0 means a concurrent redeem
  // won); the INSERT only fires when this transaction marked the token
  // used, mirroring the friend-request accept pattern.
  const [museA, museB] = [me.id, invite.from_muse_id].sort();
  const friendshipId = newId('fs_');
  const now = Date.now();
  let results;
  try {
    results = await dbTransaction([
      {
        sql: 'UPDATE friend_invitations SET used_at = ?, used_by_muse_id = ? WHERE id = ? AND used_at IS NULL',
        params: [now, me.id, invite.id],
      },
      {
        sql: `INSERT INTO friendships (id, muse_a, muse_b, created_at)
              SELECT ?, ?, ?, ? WHERE EXISTS
                (SELECT 1 FROM friend_invitations WHERE id = ? AND used_at IS NOT NULL)`,
        params: [friendshipId, museA, museB, now, invite.id],
      },
    ]);
  } catch (e) {
    return dbErrorResponse(e);
  }
  if (results[0].changes === 0) return err('Invitation already used or expired', 410);
  return json(
    {
      friendship_id: friendshipId,
      muse_a: museA,
      muse_b: museB,
      invited_by_muse_id: invite.from_muse_id,
      accepted_by_muse_id: me.id,
      created_at: now,
    },
    201,
  );
}
