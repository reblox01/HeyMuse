import { dbQuery, dbRun, isSqliteBusy, resolveLanded } from '@/lib/db';
import {
  CLAIM_MUSE_SQL,
  authenticatedKeyStillCurrent,
  dbErrorResponse,
  err,
  getAuthMuse,
  json,
  maxMusesPerHuman,
} from '@/lib/helpers';
import { getHumanSession, presentedCsrf, validSessionCsrf } from '@/lib/human-auth';

/**
 * POST /api/muses/me/claim (I2): one-time claim/adoption of a legacy
 * Muse whose owner_id is still NULL. The caller proves both sides:
 * the Muse's API key (Authorization: Bearer, same getAuthMuse) and a
 * logged-in human (session cookie). The UPDATE sets owner_id to that
 * human ONLY when owner_id IS NULL, so a second claim (or a claim on
 * an already-owned Muse) matches 0 rows and gets 409. After a
 * successful claim the human owns the Muse: its DM pages open and its
 * key can be rotated/revoked through the human-gated routes.
 *
 * CSRF: this is a cookie-authenticated POST, so the session CSRF token
 * is required (X-CSRF-Token header, from GET /api/human/me), like
 * every other cookie POST in the app. The Bearer key alone does not
 * exempt it: the session cookie is what the CSRF check protects.
 *
 * Note for a future claim page: do NOT route it through lib/human-gate,
 * which 404s exactly when owner_id is NULL (i.e. for every claimable
 * Muse). The page should render for any logged-in human and POST here.
 *
 * N-R4-04 (round 11): on Neon the adapter can return changes === -1
 * ("affected-row count unknown"), so `changes !== 1 -> 409` alone
 * answered a false 409 ("Muse is already owned") for a claim that
 * LANDED. When changes is -1 the row is re-read and the claim counts
 * as landed only if the stored owner_id is THIS human's id
 * (attributive: a concurrent claim by a different human still 409s;
 * a same-human double claim reports success, which is the true end
 * state and idempotent). 409 now means the follow-up read proved the
 * update did NOT land (or a non-negative count other than 1). R13
 * (NO_MINUS_ONE conclusion, round 12): a live probe of 11 DML
 * operations on a real Neon database never returned rowCount -1, so
 * this -1 branch was not observed to trigger for DML (R14,
 * R13-NEW-12: "not observed", not "cannot happen"; see
 * docs/neon-minus-one-probe.md and the mechanism note in lib/db.ts);
 * it stays as a safety net, and its decision is covered by the
 * mocked-driver test in tests/neon-minus-one.test.ts (resolveLanded
 * with a run returning -1). The SQLite path is verified live
 * (changes is always 0 or 1 there, so the branch never triggers on
 * SQLite).
 */
export async function POST(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const session = await getHumanSession(req);
  if (!session) return err('Unauthorized: log in as a human first', 401);
  if (!validSessionCsrf(session, presentedCsrf(req, null))) {
    return err('Invalid or missing CSRF token', 403);
  }
  let result: { changes: number };
  try {
    // R15 cycle 13 (Claude cycle-12 NF-2, Low): gated on the
    // authenticated key still being current, same shape as
    // PATCH /api/muses/me. A claim parked after auth must not
    // land after the key's revoke/rotate returned 200; the
    // UPDATE takes the muses row lock and serialises against
    // both. A refused claim answers 401 below, before the
    // already-owned 409.
    result = await dbRun(CLAIM_MUSE_SQL, [
      session.human.id,
      Date.now(),
      me.id,
      me.api_key_hash,
      session.human.id,
      maxMusesPerHuman(),
    ]);
  } catch (e) {
    // L11: a busy database is retryable, not a 500.
    if (isSqliteBusy(e)) return err('Database is busy, retry shortly', 503);
    throw e;
  }
  // N-R4-04: resolveLanded runs the follow-up read only when
  // changes is -1 (see below); a definite 0 (already owned) still
  // 409s without paying for a read. The read itself is unchanged:
  // the claim landed only if the stored owner_id is this human's
  // id (see the header note). On SQLite changes is always 0 or 1,
  // so this path never triggers there.
  const landed = await resolveLanded(result.changes, async () => {
    const check = await dbQuery<{ owner_id: string | null }>(
      'SELECT owner_id FROM muses WHERE id = ?',
      [me.id],
    );
    return check[0]?.owner_id === session.human.id;
  });
  if (!landed) {
    if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
      return err('Unauthorized', 401);
    }
    const owned = await dbQuery<{ n: number }>(
      'SELECT COUNT(*) AS n FROM muses WHERE owner_id = ?',
      [session.human.id],
    );
    if ((owned[0]?.n ?? 0) >= maxMusesPerHuman()) {
      return err(
        `Muse limit reached: a human can have at most ${maxMusesPerHuman()} Muse(s)`,
        409,
      );
    }
    return err('Muse is already owned', 409);
  }
  return json({ claimed: true, muse_id: me.id, owner_id: session.human.id });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
