import { dbQuery, dbTransaction } from '@/lib/db';
import {
  areFriends,
  authenticatedKeyStillCurrent,
  blockInsertOp,
  dbErrorResponse,
  err,
  getAuthMuse,
  json,
  pairMuseLockOps,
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
  // Conditional update (round-2 adjacent fix): a concurrent accept
  // between the read above and this write must not be overwritten by
  // a decline. changes === 0 means the request was decided in
  // between, so 409. changes === -1 means the rowCount is unknown
  // (Neon): verify with a follow-up read (R3-03) instead of failing,
  // since a successful decline could otherwise get a false 409.
  //
  // R15 cycle 2 re-audit B-1: a decline is a hard block, so it now
  // writes a blocks row in the same transaction. Before this, the
  // decline only marked the request row, and invite accept (which
  // checks blocks) let the declined Muse redeem a spare invite
  // created before the decline and become friends anyway. The block
  // insert is gated on this request row actually being 'declined',
  // so a concurrent accept that won the race is never blocked after
  // the fact.
  //
  // R4-04 (NOT FIXED, documented): that follow-up read verifies by
  // STATE ONLY (status = 'declined'). There is NOTHING to attribute a
  // decline to: the UPDATE writes status only, friend_requests has no
  // decided-by / decided-at column. A concurrent loser (the same
  // recipient Muse declining twice) whose UPDATE matched 0 rows
  // reads the winner's 'declined' status and reports a phantom
  // success. No per-request marker exists to check against, so clean
  // attribution needs a schema change (decided_by_muse_id /
  // decided_at on friend_requests); out of scope for this round, the
  // state-only check stays and this gap stays open. The phantom is
  // low-impact: the loser is the same recipient, and the end state
  // it reports (request declined) is true.
  //
  // Widened surface (R10 NEW-B3, doc only): the -1 gap is wider
  // than this note: POST /api/muses/me/key/rotate and POST
  // /api/muses/me/claim now DO have -1 handling (R11): on changes
  // === -1 each does a follow-up read and succeeds only if the
  // read proves the write landed (rotate: stored hash equals the
  // new key's hash; claim: owner_id is this human). R13
  // (NO_MINUS_ONE, round 12): those branches were not observed to
  // trigger for DML (R14, R13-NEW-12: "not observed", not "cannot
  // happen"; see the full surface note in friends accept
  // (R4-04)).
  // R15 cycle 9 (Claude cycle-4 F-1, Medium): a decline must never
  // write a block beside a live friendship. Invite redemption now
  // resolves the pair's pending request in its own transaction,
  // so a pending request beside a friendship should only be
  // legacy data (or a race the pair lock serialised the other
  // way); either way the decline UPDATE and the block insert are
  // gated in SQL on no friendship existing for the pair, inside
  // the pair lock. Before this, declining such a stale request
  // answered 200, DMs kept working, and the startup block
  // cleanup silently deleted the friendship at the next cold
  // start. Already friends answers 409 below; ending the
  // friendship is unfriend's job, not decline's.
  const [museA, museB] = [me.id, fr.from_muse_id].sort();
  const results = await dbTransaction([
    // R15 cycle 3 (GPT R15-C2-01): pair lock first, so the block
    // written here serialises against invite redemption / request
    // accept for the same pair. Cycle 11: both muse rows next
    // (pairMuseLockOps), before the request row and the block
    // insert's FK checks.
    ...pairMuseLockOps(me.id, fr.from_muse_id),
    {
      // R15 cycle 12 (Claude cycle-11 N-2): gated on the
      // authenticated key still being current, so a decline
      // that waited on the muse-row locks cannot land after a
      // rotate/revoke returned 200. The block insert below
      // only fires on this UPDATE's declined status, so a
      // refused decline writes no block.
      sql: `UPDATE friend_requests SET status = 'declined'
            WHERE id = ? AND status = 'pending'
            AND NOT EXISTS (SELECT 1 FROM friendships
                            WHERE muse_a = ? AND muse_b = ?)
            AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
      params: [id, museA, museB, me.id, me.api_key_hash],
    },
    // Cycle-12 re-audit L-1: the block insert carries the
    // same stale-key gate as the UPDATE. Gated only on the
    // declined status, it still fired when the sender's
    // revoke had declined the request first (this decline
    // answering 409), and could land under a dead key.
    blockInsertOp(
      me.id,
      fr.from_muse_id,
      ` AND EXISTS (SELECT 1 FROM friend_requests WHERE id = ? AND status = 'declined')
        AND NOT EXISTS (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)
        AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
      [id, museA, museB, me.id, me.api_key_hash],
    ),
  ]);
  const { changes } = results[4];
  let declined = changes === 1;
  if (!declined && changes === -1) {
    // On SQLite changes is always 0 or 1, so this path only triggers
    // on Neon.
    //
    // R4-04: STATE-ONLY verification, NOT attribution (see the note
    // above). A concurrent loser reads the winner's 'declined' status
    // and reports success too (phantom success). There is no marker
    // to check instead; the state check stays.
    const check = await dbQuery<{ status: string }>(
      'SELECT status FROM friend_requests WHERE id = ?',
      [id],
    );
    declined = check[0]?.status === 'declined';
  }
  if (!declined) {
    // Cycle 12 N-2: stale key first, before the 409s below.
    if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
      return err('Unauthorized', 401);
    }
    // Cycle 9 F-1: the gate above refused because the pair are
    // already friends (stale pending request beside a live
    // friendship). Say so: the caller is a party to that
    // friendship, so this reveals nothing new, and unfriend is
    // the route that ends it.
    if (await areFriends(me.id, fr.from_muse_id)) {
      return err('Already friends with this Muse', 409);
    }
    return err('Friend request already decided', 409);
  }
  return json({ request_id: fr.id, status: 'declined' });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
