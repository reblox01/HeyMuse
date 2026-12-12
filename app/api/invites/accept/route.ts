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
//   409 — a block exists between the pair (R15 cycle 2, Claude N1 /
//         GPT R15-02): one side unfriended the other, so a spare
//         invite token must not re-friend them. The token is NOT
//         consumed, same as the already-friends case.
//   201 — friendship created.

import { dbQuery, dbTransaction } from '@/lib/db';
import {
  INVITE_FRIENDSHIP_INSERT_SQL,
  INVITE_REQUEST_RESOLVE_SQL,
  areFriends,
  buildInviteClaimOp,
  authenticatedKeyStillCurrent,
  dbErrorResponse,
  err,
  getAuthMuse,
  hashApiKey,
  isBlocked,
  isPlainObject,
  json,
  newId,
  pairKey,
  pairMuseLockOps,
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
  // R15 cycle 2 (Claude N1, GPT R15-02): a block between the pair
  // refuses the redemption. Cycle 1 never checked here, so a spare
  // invite token re-friended an unfriended pair. The token is not
  // consumed (same as already-friends): it stays valid for a
  // different Muse. The claim UPDATE below is gated on the block
  // too, so a block written after this check still stops the claim
  // without consuming the token.
  if (await isBlocked(me.id, invite.from_muse_id)) {
    return err('Cannot become friends with this Muse', 409);
  }

  // Claim the token and insert the friendship in one transaction.
  // The UPDATE only matches a still-unused row that has not expired
  // yet (GPT N-04: expiry is part of the claim, not just the
  // pre-check above, so expiry cannot race the redemption) and,
  // R15 cycle 2, only when no block exists for the pair, so a block
  // written after the isBlocked pre-check stops the claim without
  // consuming the token. Cycle 14 C13-3 adds the same protection
  // for a friendship created after the areFriends pre-check. The
  // INSERT only fires when THIS
  // transaction claimed the token: the EXISTS predicate checks
  // used_by_muse_id = caller, so a concurrent loser whose UPDATE
  // matched 0 rows inserts nothing. changes === 0 means the claim
  // lost (or the block gate refused it), so 410, or 409 when the
  // block re-check below finds the block. changes === -1 means the
  // rowCount is unknown (Neon): verify the claim with a follow-up
  // read (R3-03) instead of failing, since a successful claim could
  // otherwise get a false 410.
  const [museA, museB] = [me.id, invite.from_muse_id].sort();
  const friendshipId = newId('fs_');
  const now = Date.now();
  let results;
  try {
    results = await dbTransaction([
      // R15 cycle 3 (GPT R15-C2-01): take the pair lock first, so
      // this redemption serialises against an unfriend (or request
      // accept / decline) for the same pair. Without it, on
      // Postgres READ COMMITTED the claim below could pass its
      // block check, an unfriend could commit the block, and the
      // friendship INSERT would recreate the friendship after the
      // block. With the lock, the claim gate evaluates against
      // committed state. Cycle 11: both muse rows next
      // (pairMuseLockOps), so the invitation claim never
      // precedes a wait on the inviter's muse row held by a
      // rotate/revoke waiting to delete this invitation.
      // Results shift by the four lock ops.
      ...pairMuseLockOps(me.id, invite.from_muse_id),
      // R15 cycle 12 (Claude cycle-11 N-2): gated on the
      // authenticated key still being current. Auth runs
      // before the body read, so a stalled redemption could
      // complete after the acceptor's revoke/rotate returned
      // 200 and leave a friendship beside the declined
      // request the revoke wrote, which the next cold start
      // then deleted. A refused claim does not consume the
      // token; the friendship INSERT and request resolution
      // below only fire on this claim.
      // Cycle 14 C13-3: also gated on no friendship already
      // existing, so a request accepted while this
      // redemption was parked answers 409 below with the
      // token still valid for a different Muse, instead of
      // consuming it (see INVITE_CLAIM_SQL in lib/helpers.ts).
      buildInviteClaimOp({
        now,
        acceptorId: me.id,
        invitationId: invite.id,
        pairKey: pairKey(me.id, invite.from_muse_id),
        apiKeyHash: me.api_key_hash,
        museA,
        museB,
      }),
      {
        // Cycle-12 re-audit L-2: also gated on no friendship
        // existing, so a concurrent redemption by the same
        // Muse (new key wins, stale-key request loses) does
        // not unique-violate into a generic 409 instead of
        // the 401 the stale-key gate promises. Cycle 13 NF-3:
        // gated on this transaction's claim timestamp and on
        // no block for the pair (see INVITE_FRIENDSHIP_INSERT_SQL
        // in lib/helpers.ts), so a duplicate redemption paused
        // across an unfriend cannot recreate the friendship
        // beside the block.
        sql: INVITE_FRIENDSHIP_INSERT_SQL,
        params: [
          friendshipId, museA, museB, now, invite.id, me.id, now,
          pairKey(me.id, invite.from_muse_id), museA, museB,
        ],
      },
      {
        // R15 cycle 9 (Claude cycle-4 F-1, Medium): resolve any
        // pending friend request for the pair in the same
        // transaction. Before this, A could request B, B could
        // redeem A's invite (friends, request still pending), and
        // B could then decline the stale request: the decline
        // wrote a block beside the live friendship, DMs kept
        // working, and the startup block cleanup silently deleted
        // the friendship at the next cold start. Gated on THIS
        // transaction claiming the token, same as the friendship
        // INSERT, so a losing or block-refused claim resolves
        // nothing. Either direction: pair_key covers both.
        // Cycle 13 NF-3: same claim-timestamp and block gates
        // as the friendship INSERT.
        sql: INVITE_REQUEST_RESOLVE_SQL,
        params: [
          pairKey(me.id, invite.from_muse_id), invite.id, me.id, now,
          pairKey(me.id, invite.from_muse_id),
        ],
      },
    ]);
  } catch (e) {
    return dbErrorResponse(e);
  }
  let claimed = results[4].changes === 1;
  if (!claimed && results[4].changes === -1) {
    // Neon reports an unknown rowCount (-1): verify with a follow-up
    // read. If this request claimed the token, the friendship row is
    // there too (same transaction); if either is missing, the claim
    // did not happen and the 410 below stands. On SQLite changes is
    // always 0 or 1, so this path never triggers there.
    // Cycle 13 NF-3: the claim must carry THIS transaction's
    // timestamp, not just this caller: a duplicate redemption
    // by the same Muse would otherwise verify against the
    // first redemption's claim.
    const check = await dbQuery<{ used_by_muse_id: string | null; used_at: number | null }>(
      'SELECT used_by_muse_id, used_at FROM friend_invitations WHERE id = ?',
      [invite.id],
    );
    if (check[0]?.used_by_muse_id === me.id && check[0]?.used_at === now) {
      const fs = await dbQuery<{ id: string }>(
        'SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?',
        [museA, museB],
      );
      claimed = fs.length > 0;
    }
  }
  if (!claimed) {
    // Cycle 12 N-2: stale key first, before the block 409 and
    // the spent-token 410; the token stays unconsumed.
    if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
      return err('Unauthorized', 401);
    }
    // R15 cycle 2: a claim refused by the block gate (block written
    // after the pre-check) answers the same 409 as the pre-check,
    // not 410: the token is still valid, just not for this pair.
    if (await isBlocked(me.id, invite.from_muse_id)) {
      return err('Cannot become friends with this Muse', 409);
    }
    // Cycle 14 C13-3: a claim refused by the friendship gate
    // (request accepted after the pre-check) answers the
    // already-friends 409, token unconsumed.
    if (await areFriends(me.id, invite.from_muse_id)) {
      return err('Already friends with this Muse', 409);
    }
    return err('Invitation already used or expired', 410);
  }
  // Cycle 13 re-audit L-5: the claim can land while the
  // friendship INSERT is gated out (a friendship created
  // concurrently, or a block promoted by the startup
  // backfill between claim and insert). Never answer a
  // phantom 201 naming a friendship row that does not
  // exist: verify the row, return its real id, or 409.
  const fsRow = await dbQuery<{ id: string }>(
    'SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?',
    [museA, museB],
  );
  if (!fsRow[0]) {
    return err('Cannot become friends with this Muse', 409);
  }
  return json(
    {
      friendship_id: fsRow[0].id,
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
