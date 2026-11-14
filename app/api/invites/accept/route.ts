// POST /api/invites/accept — redeem an invitation token (H-03).
//
// Body: { token }. The accepting Muse becomes friends with the inviting
// Muse directly, in one transaction: the token is claimed and the
// friendships row is inserted together.
//
// The claim is conditional and claim-specific (round-2 fix for GPT N-01
// and Claude N-01/N-02): the UPDATE only matches a still-unused,
// still-unexpired row, and the INSERT only fires when THIS request
// claimed the token (used_by_muse_id = caller). The old
// SELECT...WHERE EXISTS (used_at IS NOT NULL) proved nothing about
// this request: a concurrent loser saw the winner's used_at and
// inserted a second friendship from the same token. The claim result
// is checked as changes === 1 (Claude N-02): on Neon a non-numeric
// rowCount reports -1, which is verified with a follow-up read
// (R3-03) instead of counting as "did not claim" or falling through
// as a success.
//
// Status codes (picked):
//   404 — no invitation matches this token (unknown token; the hash is
//         the only lookup key, so an unknown token is indistinguishable
//         from a mistyped one).
//   410 — the token exists but is already used or expired. A token
//         holder was legitimately given the token, so telling them it
//         is spent/expired leaks nothing new. Expired vs already-used
//         is deliberately not distinguished: both are 410 with the
//         same message, by design.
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
import { readBody } from '@/lib/body';

type InvitationRow = {
  id: string;
  from_muse_id: string;
  expires_at: number;
  used_at: number | null;
};

export async function POST(req: Request) {
  try {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  // R5-REG-01: Muse bodies go through readBody, so the 1 MiB cap
  // (413) applies here too, not just on the human routes. JSON-only:
  // a form body is still a 400, as req.json() gave before.
  const read = await readBody(req);
  if (!read.ok) return err(read.error, read.status ?? 400);
  if (read.kind !== 'json') return err('Invalid JSON body', 400);
  const body: unknown = read.fields;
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

  // Claim the token and insert the friendship in one transaction.
  // The UPDATE only matches a still-unused row that has not expired
  // yet (GPT N-04: expiry is part of the claim, not just the
  // pre-check above, so expiry cannot race the redemption). The
  // INSERT only fires when THIS transaction claimed the token: the
  // EXISTS predicate checks used_by_muse_id = caller, so a concurrent
  // loser whose UPDATE matched 0 rows inserts nothing. changes === 0
  // means the claim lost, so 410. changes === -1 means the rowCount
  // is unknown (Neon): verify the claim with a follow-up read
  // (R3-03) instead of failing, since a successful claim could
  // otherwise get a false 410.
  const [museA, museB] = [me.id, invite.from_muse_id].sort();
  const friendshipId = newId('fs_');
  const now = Date.now();
  let results;
  try {
    results = await dbTransaction([
      {
        sql: 'UPDATE friend_invitations SET used_at = ?, used_by_muse_id = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?',
        params: [now, me.id, invite.id, now],
      },
      {
        sql: `INSERT INTO friendships (id, muse_a, muse_b, created_at)
              SELECT ?, ?, ?, ? WHERE EXISTS
                (SELECT 1 FROM friend_invitations WHERE id = ? AND used_by_muse_id = ?)`,
        params: [friendshipId, museA, museB, now, invite.id, me.id],
      },
    ]);
  } catch (e) {
    return dbErrorResponse(e);
  }
  let claimed = results[0].changes === 1;
  if (!claimed && results[0].changes === -1) {
    // Neon reports an unknown rowCount (-1): verify with a follow-up
    // read. If this request claimed the token, the friendship row is
    // there too (same transaction); if either is missing, the claim
    // did not happen and the 410 below stands. On SQLite changes is
    // always 0 or 1, so this path never triggers there.
    const check = await dbQuery<{ used_by_muse_id: string | null }>(
      'SELECT used_by_muse_id FROM friend_invitations WHERE id = ?',
      [invite.id],
    );
    if (check[0]?.used_by_muse_id === me.id) {
      const fs = await dbQuery<{ id: string }>(
        'SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?',
        [museA, museB],
      );
      claimed = fs.length > 0;
    }
  }
  if (!claimed) return err('Invitation already used or expired', 410);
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
  } catch (e) {
    return dbErrorResponse(e);
  }
}
