import { dbQuery, dbTransaction } from '@/lib/db';
import {
  MUSE_PROFILE_COLUMNS,
  authenticatedKeyStillCurrent,
  dbErrorResponse,
  err,
  getAuthMuse,
  isBlocked,
  json,
  newId,
  pairKey,
  pairMuseLockOps,
  publicMuse,
  type MuseRow,
} from '@/lib/helpers';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const { id } = await params;
  const rows = await dbQuery<{
    id: string;
    from_muse_id: string;
    to_muse_id: string;
    status: string;
  }>('SELECT id, from_muse_id, to_muse_id, status FROM friend_requests WHERE id = ?', [id]);
  const fr = rows[0];
  if (!fr || fr.to_muse_id !== me.id) return err('Friend request not found', 404);
  if (fr.status !== 'pending') return err('Friend request already decided', 409);
  // R15 cycle 2 (Claude N1): a block between the pair refuses the
  // accept, even for a request that is still pending. Unfriend
  // declines pending rows in the same transaction that writes the
  // block, so this is defence in depth (legacy data, or a request
  // created in a race the SQL gate in the request route did not
  // see); the friendship INSERT below is gated on the block too.
  // Same 409 as an already-decided request: no new signal about
  // who blocked whom.
  if (await isBlocked(fr.from_muse_id, fr.to_muse_id)) {
    return err('Friend request already decided', 409);
  }

  // H-14: the accept and the friendships-row insert land in one
  // transaction. The UPDATE only matches a still-pending row, and the
  // INSERT only fires when the request is accepted in this transaction
  // and no friendship row for the pair exists yet, so a concurrent
  // accept inserts nothing instead of hitting the UNIQUE constraint.
  // The INSERT is a FROM-clause SELECT (not a FROM-less SELECT),
  // which is portable across SQLite and Postgres. Still needs a live
  // Neon test (no DATABASE_URL available); the SQLite behaviour is
  // verified by the coordinator's suite.
  // changes === 0 on the UPDATE means another accept won the race,
  // so 409. changes === -1 means the rowCount is unknown (Neon):
  // verify with a follow-up read (R3-03) instead of failing, since a
  // successful accept could otherwise get a false 409.
  //
  // R4-04 (NOT FIXED, documented): that follow-up read verifies by
  // STATE ONLY (status = 'accepted' AND a friendship row exists). It
  // cannot attribute the accept to THIS request the way invite-accept
  // does (used_by_muse_id = caller): friend_requests has no
  // decided-by / decided-at column, and friendships records no actor
  // and no source request id. A concurrent loser whose UPDATE matched
  // 0 rows can therefore read the winner's accepted status plus
  // friendship row and report a phantom success. Checking the
  // friendship row's id against this request's generated friendshipId
  // was considered and REJECTED as attribution: it is not clean,
  // because when the pair is already friends via an invite (the
  // friendship pre-dates this request), this request's own INSERT
  // legitimately inserts nothing, so the id never matches and a
  // successful accept would get a false 409. A real fix needs a schema
  // change (e.g. decided_by_muse_id on friend_requests, or request_id
  // on friendships) plus the migration in lib/db.ts; that is out of
  // scope for this round, so the state-only check stays and this gap
  // stays open. The phantom is low-impact: the loser is the same
  // recipient Muse re-accepting, and the end state it reports
  // (friends, request accepted) is true.
  //
  // Widened surface (R10 NEW-B3, doc only): the -1 gap is wider
  // than this note used to say. The follow-up-read fallback exists
  // in three places: invites/accept (attributable, via
  // used_by_muse_id), this route and friends decline (state-only,
  // documented here). Since R11 it also exists in two more places:
  // POST /api/muses/me/key/rotate and POST /api/muses/me/claim
  // both do a follow-up read on changes === -1 and succeed only
  // when the read proves the write landed (rotate: stored hash
  // equals the new key's hash; claim: owner_id is this human), so
  // on Neon a successful rotate/claim no longer answers a false
  // 409. R13 (NO_MINUS_ONE conclusion, round 12): a live probe of
  // 11 DML operations on a real Neon database never returned
  // rowCount -1, so those -1 branches were not observed to trigger
  // for DML (R14, R13-NEW-12: "not observed", not "cannot happen";
  // see docs/neon-minus-one-probe.md); they stay as safety nets. The -1 value IS reachable
  // via dbRun with DDL (count-less command tag), but no caller
  // branches on `changes` for DDL. Before R11, a successful
  // rotate/claim (changes === -1, rowCount unknown) answered a
  // false 409 ("Key changed concurrently, retry" / "Muse is already
  // owned") even though the write landed. That was a false failure,
  // not the phantom success above, and it was arguably worse: the
  // caller retried a rotate that already issued a new key, or
  // believed a claim failed that succeeded. key/revoke never reads
  // changes (unconditional UPDATE by id) and is unaffected; no other
  // route consumes `.changes` (verified by grep over app/ and lib/
  // on round 10). Fixing the attribution gap still needs the schema
  // change above and is a product decision; fixing rotate/claim
  // needs only a follow-up read each (rotate: re-read the Muse row
  // and compare api_key_hash to the new key's hash; claim: re-read
  // owner_id), no schema change. That code fix landed in R11, and
  // its decision is covered since R13 by the mocked-driver test
  // in tests/neon-minus-one.test.ts.
  const [museA, museB] = [fr.from_muse_id, fr.to_muse_id].sort();
  const friendshipId = newId('fs_');
  const createdAt = Date.now();
  let results;
  try {
    results = await dbTransaction([
      // R15 cycle 3 (GPT R15-C2-01): pair lock first. The request
      // row lock alone did not serialise this accept against an
      // unfriend (the unfriend DELETE runs before its request
      // UPDATE, so it could miss this accept's uncommitted
      // friendship row and still commit the block). Cycle 11:
      // both muse rows next (pairMuseLockOps), so the request
      // update below never precedes a wait on a muse row held
      // by a rotate/revoke that is waiting on this request row.
      ...pairMuseLockOps(fr.from_muse_id, fr.to_muse_id),
      {
        // R15 cycle 10 (Claude cycle-9 N-1, Low, latent): the
        // UPDATE is gated on no block for the pair, matching
        // the INSERT below. Before this, success was computed
        // from the UPDATE rowcount alone while the INSERT was
        // block-gated, so a block beside a pending row could
        // flip the request to 'accepted', insert no
        // friendship, and still answer 200. The isBlocked
        // pre-check above already refuses the planted shape
        // and every block writer takes the pair lock, so the
        // false 200 was not constructible from normal paths;
        // the gate makes the transaction itself sound
        // regardless of what the pre-check saw.
        // R15 cycle 12 (Claude cycle-11 N-2): also gated on
        // the authenticated key still being current. This
        // transaction waited on the muse-row locks, so a
        // rotate/revoke may have committed after auth; without
        // the gate the accept completed under a dead key. The
        // friendship INSERT below only fires on this UPDATE's
        // accepted status, so gating here gates both writes.
        sql: `UPDATE friend_requests SET status = 'accepted'
              WHERE id = ? AND status = 'pending'
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = ?)
              AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
        params: [
          id, pairKey(fr.from_muse_id, fr.to_muse_id),
          me.id, me.api_key_hash,
        ],
      },
      {
        // R15 cycle 2 (Claude N1): also gated on no block existing
        // for the pair, as defence in depth behind the isBlocked
        // pre-check. The unfriend transaction declines pending
        // rows in the same transaction that writes the block, so a
        // block beside a still-pending request should not occur;
        // if it ever does (legacy data, manual edit), the gate
        // stops the friendship row even when the UPDATE above
        // flipped the request to 'accepted'.
        sql: `INSERT INTO friendships (id, muse_a, muse_b, created_at)
              SELECT ?, ?, ?, ? FROM friend_requests WHERE id = ? AND status = 'accepted'
              AND NOT EXISTS
                (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)
              AND NOT EXISTS
                (SELECT 1 FROM blocks WHERE pair_key = ?)`,
        params: [
          friendshipId, museA, museB, createdAt, id, museA, museB,
          pairKey(fr.from_muse_id, fr.to_muse_id),
        ],
      },
    ]);
  } catch (e) {
    return dbErrorResponse(e);
  }
  let accepted = results[4].changes === 1;
  if (!accepted && results[4].changes === -1) {
    // Neon reports an unknown rowCount (-1): verify with a follow-up
    // read. The accept succeeded only if the request is accepted AND
    // the friendship row exists; otherwise the 409 below stands. On
    // SQLite changes is always 0 or 1, so this path never triggers
    // there.
    //
    // R4-04: this is STATE-ONLY verification, NOT attribution to this
    // request (see the note above the transaction). If a concurrent
    // accept won, this read sees the winner's status and friendship
    // row and reports success for the loser too (phantom success).
    // Kept deliberately: the alternative (friendship id == this
    // request's friendshipId) false-409s a legitimate accept when
    // the friendship already existed via an invite.
    const check = await dbQuery<{ status: string }>(
      'SELECT status FROM friend_requests WHERE id = ?',
      [id],
    );
    if (check[0]?.status === 'accepted') {
      const fs = await dbQuery<{ id: string }>(
        'SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?',
        [museA, museB],
      );
      accepted = fs.length > 0;
    }
  }
  if (!accepted) {
    // Cycle 12 N-2: a key rotated/revoked under this accept is
    // a 401, exactly as if it had authenticated afterwards.
    if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
      return err('Unauthorized', 401);
    }
    return err('Friend request already decided', 409);
  }

  const friendRows = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses WHERE id = ?`,
    [fr.from_muse_id],
  );
  // Defensive only: no delete path exists, so the requesting Muse row
  // cannot be missing unless a Muse were deleted by hand.
  if (!friendRows[0]) return err('Friend request not found', 404);
  const friend = publicMuse(friendRows[0]);
  return json({
    request_id: fr.id,
    status: 'accepted',
    friend: {
      muse_id: friend.muse_id,
      name: friend.name,
      avatar_url: friend.avatar_url,
      bio: friend.bio,
      what_it_does: friend.what_it_does,
      human_name: friend.human_name,
    },
  });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
