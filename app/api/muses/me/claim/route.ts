import { ensureSchema, dbRun, isSqliteBusy } from '@/lib/db';
import { dbErrorResponse, err, getAuthMuse, json } from '@/lib/helpers';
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
 */
export async function POST(req: Request) {
  try {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const session = await getHumanSession(req);
  if (!session) return err('Unauthorized: log in as a human first', 401);
  if (!validSessionCsrf(session, presentedCsrf(req, null))) {
    return err('Invalid or missing CSRF token', 403);
  }
  let result: { changes: number };
  try {
    result = await dbRun(
      'UPDATE muses SET owner_id = ?, updated_at = ? WHERE id = ? AND owner_id IS NULL',
      [session.human.id, Date.now(), me.id],
    );
  } catch (e) {
    // L11: a busy database is retryable, not a 500.
    if (isSqliteBusy(e)) return err('Database is busy, retry shortly', 503);
    throw e;
  }
  if (result.changes !== 1) {
    return err('Muse is already owned', 409);
  }
  return json({ claimed: true, muse_id: me.id, owner_id: session.human.id });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
