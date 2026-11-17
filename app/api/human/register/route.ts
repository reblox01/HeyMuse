// POST /api/human/register — create a human account.
//
// Body (JSON or form): { email, password }.
// Email must be a valid address (lowercased, unique); password 8-128 chars.
// CSRF: the anonymous double-submit token is required (X-CSRF-Token
// header for JSON, csrf_token field for forms; see lib/human-auth.ts).
// On success a session is created and its cookie set, so a fresh account
// is logged in immediately. A form post redirects to `next` (default /);
// a JSON post returns { human_id, email, csrf_token }.

import crypto from 'node:crypto';

import { dbQuery, dbRun, ensureSchema, isUniqueViolation } from '@/lib/db';
import { dbErrorResponse, err, json, newId } from '@/lib/helpers';
import { readBody } from '@/lib/body';
import {
  RATE_LIMITS,
  checkRateLimit,
  clientIp,
  loginFailAccountKey,
  rateLimited,
  recordLoginFailure,
} from '@/lib/rate-limit';
import {
  createSession,
  DUMMY_PASSWORD_HASH,
  ensureAnonCsrf,
  formErrorRedirect,
  hashPassword,
  isStrongPassword,
  isValidPassword,
  normalizeEmail,
  presentedCsrf,
  safeNext,
  ScryptBusyError,
  sessionCookieHeader,
  validAnonCsrf,
  verifyPassword,
  type HumanRow,
} from '@/lib/human-auth';

export async function POST(req: Request) {
  await ensureSchema();
  const read = await readBody(req);
  if (!read.ok) return err(read.error, read.status ?? 400);
  const { kind, fields } = read;
  const next = safeNext(fields.next ?? new URL(req.url).searchParams.get('next'));
  const fail = (code: string, message: string, status: number): Response =>
    kind === 'form' ? formErrorRedirect(next, code) : err(message, status);
  if (!validAnonCsrf(req, presentedCsrf(req, fields))) {
    return fail('csrf', 'Invalid or missing CSRF token', 403);
  }
  // L1: rate-limit human registration per IP (5/hr), same budget as
  // Muse registration, separate bucket. Checked after CSRF, before
  // any account is created, mirroring the Muse register route.
  const rl = checkRateLimit(
    `human-register:${clientIp(req)}`,
    RATE_LIMITS.HUMAN_REGISTER_PER_IP.limit,
    RATE_LIMITS.HUMAN_REGISTER_PER_IP.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  const email = normalizeEmail(fields.email);
  if (!email) return fail('invalid', 'email must be a valid email address', 400);
  if (!isValidPassword(fields.password)) {
    return fail('invalid', 'password must be 8-128 characters', 400);
  }
  // L2: registration-only strength bar. Login still uses
  // isValidPassword() alone, so existing weak passwords keep working.
  if (!isStrongPassword(fields.password, email)) {
    return fail(
      'invalid',
      'password is too weak: use a password that is not a common password, not one repeated character, not a simple sequence like 12345678, and not your email name',
      400,
    );
  }
  const id = newId('human_');
  const createdAt = Date.now();
  // NEW-A2: hash outside the insert's try so a saturated scrypt
  // guard answers a cheap 429 instead of falling into the DB-error
  // path below (which would 500 it).
  let passwordHash: string;
  try {
    passwordHash = await hashPassword(fields.password as string, req.signal);
  } catch (e) {
    if (e instanceof ScryptBusyError) return rateLimited(1);
    throw e;
  }
  try {
    await dbRun('INSERT INTO humans (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)', [
      id,
      email,
      passwordHash,
      createdAt,
    ]);
  } catch (e) {
    // NEW-A3 (round 5): re-registering an existing email must not
    // reveal that the email is registered: no 409, no "already
    // exists" message. The response below is indistinguishable in
    // status and body shape from a fresh registration (see
    // existingEmailResponse()).
    if (isUniqueViolation(e)) {
      return existingEmailResponse(req, kind, next, email, fields.password as string);
    }
    // R5 item 6: DB errors go through dbErrorResponse so SQLITE_BUSY
    // under a held write lock answers 503, not a bare 500.
    return dbErrorResponse(e);
  }
  // NEW-R6-06 (round 6): the tail after the INSERT (createSession +
  // response building) runs inside this try/catch so a DB error
  // there (e.g. SQLITE_BUSY under a held write lock) answers
  // through dbErrorResponse (503 on busy), not a bare 500. The
  // form (303) paths below still redirect on success; only errors
  // go through dbErrorResponse.
  try {
    // NEW-R6-05 (round 6): timing cover. A re-registration costs a
    // second scrypt (verifyPassword against the existing hash), so a
    // fresh registration must cost one too, or the timing leaks
    // existence (fresh ~1 scrypt vs re-register ~2). This runs AFTER
    // the INSERT succeeds, which is the only point where the request
    // is known to be fresh: running it before the INSERT would also
    // charge re-registrations and leave them a full scrypt slower
    // than fresh. One dummy verify against DUMMY_PASSWORD_HASH,
    // result discarded. Best-effort: the account already exists at
    // this point, so a ScryptBusyError (or any other error) here is
    // swallowed and registration still succeeds, it only loses the
    // timing cover for this one request. Round 7: req.signal is
    // threaded through, so a disconnected client no longer burns a
    // scrypt slot (~450ms) on a response that goes nowhere.
    try {
      await verifyPassword(crypto.randomBytes(16).toString('hex'), DUMMY_PASSWORD_HASH, req.signal);
    } catch (e) {
      console.warn('[heymuse-auth] fresh-register dummy scrypt failed, continuing', e);
    }
    // NEW-R8-02 (round 8): if the client disconnected during the dummy
    // scrypt above, do not mint a session row nobody will ever present.
    // withScryptSlot converts an abort into a ScryptBusyError, which
    // the catch above swallows, so without this check execution would
    // fall through to createSession and leave a 7-day TTL orphan row
    // for a response that goes nowhere. 499 (client closed request)
    // is never read by anyone; the point is skipping createSession,
    // not the status.
    if (req.signal.aborted) return new Response(null, { status: 499 });
    const session = await createSession(id);
    const headers = new Headers();
    headers.append('Set-Cookie', sessionCookieHeader(session.token));
    if (kind === 'form') {
      headers.append('Location', next);
      return new Response(null, { status: 303, headers });
    }
    // Mint an anonymous CSRF token for the next login/register form too.
    const anon = ensureAnonCsrf(req);
    if (anon.setCookie) headers.append('Set-Cookie', anon.setCookie);
    return json({ human_id: id, email, created_at: createdAt, csrf_token: session.csrfToken }, 201, headers);
  } catch (e) {
    return dbErrorResponse(e);
  }
}

/** NEW-A3 (round 5): answer a re-registration of an existing email
 * exactly like a fresh registration (201, same body shape), so the
 * response reveals nothing about whether the email is registered.
 * When the presented password verifies against the existing account,
 * this is the owner re-registering, so they are logged in exactly
 * like a fresh account (real session, real session cookie). When it
 * does not verify, the response still carries 201 and the same keys,
 * but with freshly minted values and a DECOY session cookie (item 8,
 * round 6): a random token with no session row behind it, set with
 * the same sessionCookieHeader() helper and attributes as a real
 * session cookie, so the response is indistinguishable from a fresh
 * registration in status, body shape, and Set-Cookie header count.
 * Presenting the decoy later just yields 401 like having no cookie,
 * so it hands the account to nobody.
 *
 * NEW-R6-06 (round 6): the whole helper body runs inside a
 * try/catch (see the inner function) so a DB error in its dbQuery,
 * verifyPassword-adjacent reads, or createSession answers through
 * dbErrorResponse (503 on busy), not a bare 500. */
async function existingEmailResponse(
  req: Request,
  kind: 'json' | 'form',
  next: string,
  email: string,
  password: string,
): Promise<Response> {
  try {
    return await existingEmailResponseInner(req, kind, next, email, password);
  } catch (e) {
    return dbErrorResponse(e);
  }
}

async function existingEmailResponseInner(
  req: Request,
  kind: 'json' | 'form',
  next: string,
  email: string,
  password: string,
): Promise<Response> {
  const rows = await dbQuery<HumanRow>('SELECT id, email, password_hash, created_at FROM humans WHERE email = ?', [
    email,
  ]);
  const existing = rows[0];
  if (existing) {
    let ok = false;
    // Round 7: a ScryptBusyError from the verify is swallowed and the
    // request falls through to the normal 201 decoy below, exactly
    // like the fresh path swallows a busy dummy verify and still
    // returns 201. Returning 429 here instead distinguished a
    // re-registration from a fresh registration under scrypt
    // saturation (fresh 201 vs re-register 429 in the window where
    // the first scrypt succeeded but the second found no slot).
    // Swallowing reopens no oracle: both paths answer the same 201
    // decoy, and the failure budget is only charged for a CONFIRMED
    // wrong password (verifyPassword returned false), never for a
    // verify that could not run. It weakens throttling only in that
    // an unconfirmed attempt is not charged; the flood itself is
    // still bounded by the scrypt semaphore (the first hashPassword
    // scrypt 429s when saturated), the 5/hr per-IP register limit,
    // and the failure budgets on every confirmed wrong password.
    // Round 8 (comment only): interaction with a concurrent fresh
    // registration for the same email. A second register attempt
    // racing the first insert (or racing while the first is still
    // mid-flight) lands here too, and under scrypt saturation its
    // verify either runs and fails (wrong password) or cannot run at
    // all (ScryptBusyError, swallowed above); both cases answer the
    // same 201 decoy with no session minted, so the race reveals
    // nothing and hands the account to nobody. The swallow never
    // mints a session for an unverified password: createSession is
    // reached only after verifyPassword returned true, so a racing
    // attempt that carries the correct password simply waits for a
    // free scrypt slot and logs in on a retry once saturation
    // clears. No oracle, no session, no retry loop is needed here.
    let busy = false;
    try {
      ok = await verifyPassword(password, existing.password_hash, req.signal);
    } catch (e) {
      if (e instanceof ScryptBusyError) busy = true;
      else throw e;
    }
    if (ok) {
      // NEW-R8-02 (round 8): same disconnect guard as the fresh path.
      // withScryptSlot converts an abort DURING the verify into a
      // ScryptBusyError (swallowed above, decoy, no session), but the
      // signal can still fire after verifyPassword returned true and
      // before createSession runs; do not mint a session row for a
      // client that is already gone.
      if (req.signal.aborted) return new Response(null, { status: 499 });
      const session = await createSession(existing.id);
      const headers = new Headers();
      headers.append('Set-Cookie', sessionCookieHeader(session.token));
      if (kind === 'form') {
        headers.append('Location', next);
        return new Response(null, { status: 303, headers });
      }
      const anon = ensureAnonCsrf(req);
      if (anon.setCookie) headers.append('Set-Cookie', anon.setCookie);
      return json(
        { human_id: existing.id, email: existing.email, created_at: existing.created_at, csrf_token: session.csrfToken },
        201,
        headers,
      );
    }
    // S-02 (round 6): a wrong-password re-registration consumed a
    // scrypt slot, so charge the login failure budget in BOTH the
    // per-IP and per-account buckets (same budgets as the login
    // route). This runs only AFTER verifyPassword returned false, so
    // a correct-password re-registration never touches the buckets
    // and can never 429 here. The return is deliberately ignored:
    // answering 429 would distinguish a re-registration from a
    // fresh registration, so the normal 201 below is returned
    // regardless of whether either bucket is exhausted. Skipped when
    // the verify could not run at all (busy, round 7): no confirmed
    // failure, so nothing to charge.
    if (!busy) {
      await recordLoginFailure(`login-fail:${clientIp(req)}`, loginFailAccountKey(email));
    }
  }
  // Wrong password (or, defensively, no row survived the race):
  // same 201 and same body shape as a fresh registration, fresh
  // values, and a decoy session cookie (item 8, round 6): a random
  // token corresponding to NO session row, set with the same
  // sessionCookieHeader() helper and attributes as a real session
  // cookie, so the response matches a fresh registration in status,
  // body keys, and Set-Cookie header count. Presenting it later
  // just yields 401 like having no cookie. No session row is
  // created for it.
  // NEW-R8-01 (round 8): the decoy csrf_token must be a fresh random
  // value, NEVER anon.token. ensureAnonCsrf reuses the anon cookie
  // value when one was presented, so the old code returned a token
  // byte-for-byte equal to the anon cookie the client sent, while a
  // fresh registration returns a fresh random session csrf_token:
  // one JSON register attempt revealed whether the email exists.
  // The anon cookie itself is untouched (the form flow still needs
  // it, and anon.setCookie above still sets it when minted); only
  // the decoy body token is minted fresh here, 64 hex like a real
  // session csrf_token.
  const decoyCsrfToken = crypto.randomBytes(32).toString('hex');
  const anon = ensureAnonCsrf(req);
  const headers = new Headers();
  headers.append('Set-Cookie', sessionCookieHeader(crypto.randomBytes(32).toString('hex')));
  if (anon.setCookie) headers.append('Set-Cookie', anon.setCookie);
  if (kind === 'form') {
    headers.append('Location', next);
    return new Response(null, { status: 303, headers });
  }
  return json(
    { human_id: newId('human_'), email, created_at: Date.now(), csrf_token: decoyCsrfToken },
    201,
    headers,
  );
}
