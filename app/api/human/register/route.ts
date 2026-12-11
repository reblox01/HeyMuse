// POST /api/human/register — create a human account.
//
// Body (JSON or form): { email, password, invite_code }.
// Email must be a valid address (lowercased, unique); password 8-128 chars.
// invite_code is required (R15): registration is invite-only until
// email verification exists; the code comes from
// HEYMUSE_REGISTRATION_INVITE_CODE. CSRF: the anonymous double-submit
// token is required (X-CSRF-Token header for JSON, csrf_token field
// for forms; see lib/human-auth.ts).
// On success a session is created and its cookie set, so a fresh account
// is logged in immediately. A form post redirects to `next` (default /);
// a JSON post returns { human_id, email, csrf_token }.

import crypto from 'node:crypto';

import { dbQuery, dbRun, isUniqueViolation } from '@/lib/db';
import { dbErrorResponse, err, json, newId } from '@/lib/helpers';
import { readBody } from '@/lib/body';
import {
  RATE_LIMITS,
  checkRateLimit,
  clientIp,
  loginFailAccountKey,
  rateLimited,
  refundLoginAttempt,
  reserveLoginAttempt,
  type LoginReservation,
} from '@/lib/rate-limit';
import {
  createSession,
  deleteSession,
  DUMMY_PASSWORD_HASH,
  ensureAnonCsrf,
  formErrorRedirect,
  hashPassword,
  isStrongPassword,
  isValidPassword,
  normalizeEmail,
  presentedCsrf,
  safeEqual,
  safeNext,
  ScryptBusyError,
  sessionCookieHeader,
  validAnonCsrf,
  verifyPassword,
  type HumanRow,
} from '@/lib/human-auth';

export async function POST(req: Request) {
  // NEW-R10-F1 (round 10): single request-start timestamp for the
  // whole handler. Fresh registrations used to capture createdAt
  // here (before two scrypts, ~1s of work) while the wrong-password
  // re-register decoy captured created_at at response build (~ms),
  // so one calibrated register attempt separated fresh from decoy
  // by the created_at lag (live-proved round 9: fresh ~1032ms vs
  // decoy ~5ms). Both paths now stamp requestStartedAt, captured
  // before any await, so the two can no longer be told apart by
  // timing. Threaded through to existingEmailResponse() for the
  // decoy; the correct-password re-register path still returns the
  // account's real created_at (that caller proved the password, so
  // no existence oracle is involved there).
  const requestStartedAt = Date.now();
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
  const rl = await checkRateLimit(
    `human-register:${clientIp(req)}`,
    RATE_LIMITS.HUMAN_REGISTER_PER_IP.limit,
    RATE_LIMITS.HUMAN_REGISTER_PER_IP.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  // R15: invite-only registration. There is no email verification
  // yet, so open registration would let anyone create accounts with
  // no way to confirm they own the address. Until verification
  // exists, registration needs the invite code from
  // HEYMUSE_REGISTRATION_INVITE_CODE (set by the operator and shared
  // out of band). Checked after CSRF + rate limit, before email
  // parsing, so a wrong code costs nothing and leaks nothing about
  // the email. 403 when the env var is unset (registration closed)
  // or the presented code does not match (constant-time compare).
  // This is a deliberate product gate, not a security boundary: the
  // code is a shared secret, not per-user, and it goes away once
  // email verification lands.
  const inviteCode = process.env.HEYMUSE_REGISTRATION_INVITE_CODE;
  const presented = typeof fields.invite_code === 'string' ? fields.invite_code : null;
  if (!inviteCode || !presented || !safeEqual(presented, inviteCode)) {
    return fail('invite', 'Registration is invite-only: a valid invite code is required', 403);
  }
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
  // NEW-R10-F1: stamp the request-start time, not now: the two
  // scrypts below take ~1s, and stamping here is what made fresh
  // created_at lag the response by ~1s while the decoy stamped at
  // response build lagged ~0ms.
  const createdAt = requestStartedAt;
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
  // NEW-R11-B9 (round 11, Group B): abort-during-INSERT residual,
  // documented, not fixed by deleting the row. An abort that lands
  // while this INSERT runs (on Neon, a network round-trip; on SQLite
  // the run is synchronous so the window is ~1ms) can leave a
  // committed, log-in-able account row with no session behind it.
  // That state is harmless and self-healing, so the row is kept
  // deliberately: the owner logs in normally with the same password,
  // or a correct-password re-register recovers the SAME account id
  // and created_at (live-proved round 10), and a wrong-password
  // re-register still answers the same-shaped 201 decoy (see the
  // F-3 residual-oracle note on existingEmailResponse).
  // Deleting the row on abort was rejected: it would destroy an
  // account the user did intend to create because of a transient
  // disconnect, and it races a concurrent correct-password login /
  // re-register that may already hold a session on this row. The
  // tail below still guards the session: an abort observed after
  // the INSERT (during the dummy scrypt, which yields to the event
  // loop) answers 499 with no session minted.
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
    // exists" message. The response below matches a fresh
    // registration in status and body shape (see
    // existingEmailResponse() for the residual oracle that
    // remains once the returned cookie is presented).
    if (isUniqueViolation(e)) {
      return existingEmailResponse(req, kind, next, email, fields.password as string, requestStartedAt);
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
    // NEW-R10-F3 (round 10): the 499 returns used to be silent. The
    // repo has no error-monitoring infra (no Sentry/telemetry; the
    // only server-side record is console.warn/error, e.g.
    // dbErrorResponse logs 500s), so each 499 is logged here: the
    // server log is the only place an aborted register is visible.
    // No identifier is logged (no email, no IP): an abort is not an
    // attack signal on its own, and the log line must not become a
    // PII trail.
    if (req.signal.aborted) {
      console.warn('[heymuse-auth] fresh register aborted before session creation, no session minted');
      return new Response(null, { status: 499 });
    }
    const session = await createSession(id);
    // NEW-R10-F5 (round 10): abort-guard TOCTOU. The pre-check above
    // and this createSession call are adjacent synchronous statements,
    // so no abort can land between them, but the abort CAN land while
    // createSession's INSERT is awaited, or between the INSERT
    // committing and the response being flushed: the row is then
    // committed while the cookie never reaches anyone. Re-check here
    // and delete the just-minted row, so no orphan survives any abort
    // observed before the response is built. Residual window: an
    // abort delivered after this check passes but before the socket
    // flush still leaves a row whose token was never delivered; it
    // expires in 7 days and is unusable by anyone, and no check can
    // close that window short of knowing the client received the
    // response. The delete is best-effort: a failed delete must not
    // turn a dead-client return into a 500.
    // NEW-R11-B10 (round 11, Group B): the success log lives inside
    // the success branch and only fires when deleteSession confirms
    // exactly one row deleted. Round 10 logged "session deleted"
    // unconditionally after the try/catch, so a throwing delete
    // produced both "cleanup failed" and "session deleted".
    // NEW-R11-B8Y (round 11, Group B): yield to the event loop
    // BEFORE the re-check. On SQLite the INSERT above is synchronous
    // (node:sqlite DatabaseSync.run never yields), so an abort that
    // lands while the INSERT runs is still invisible to an immediate
    // re-check: the socket-close event can only be delivered by a
    // poll phase, and no poll phase runs between the pre-check and
    // here. Live-proved round 11 with a lock-held INSERT (probe
    // reg-abort-lock): the R10 guard left 1 orphan session. A
    // 10ms timer is the best-effort form of that yield (round 12,
    // item 6): the next poll phase USUALLY delivers the pending
    // disconnect before the timer fires, so the check below sees
    // it, but it is a heuristic, not a guarantee (NEW-R11-7):
    // under load a poll phase may not run before the timers phase,
    // and the yield then misses the abort. The residual is bounded
    // and self-healing: the orphan session's cookie was never
    // delivered, so it is unreachable by anyone, and it expires in
    // 7 days. No stronger mechanism is used here: waitUntil-style
    // tracking would need the platform to keep the handler alive
    // past the response, which this route does not do; documenting
    // the yield as best-effort is the honest fix.
    // (A setTimeout(0) would NOT do: it fires in the timers phase
    // before the next poll. On Neon the INSERT already awaits a
    // network round-trip, so the yield is harmless there, and the
    // abort is visible to the re-check without it.) Cost is
    // ~10ms on a path that already pays ~1s of scrypt.
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (req.signal.aborted) {
      try {
        const deleted = await deleteSession(session.id);
        if (deleted === 1) {
          console.warn('[heymuse-auth] fresh register aborted after session creation, session deleted');
        } else if (deleted === 0) {
          console.warn('[heymuse-auth] fresh register aborted after session creation, cleanup deleted 0 rows');
        } else {
          console.warn('[heymuse-auth] fresh register aborted after session creation, cleanup result unknown');
        }
      } catch (e) {
        console.warn('[heymuse-auth] fresh register aborted after session creation, cleanup failed', e);
      }
      return new Response(null, { status: 499 });
    }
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
 * response itself reveals nothing about whether the email is
 * registered.
 * When the presented password verifies against the existing account,
 * this is the owner re-registering, so they are logged in exactly
 * like a fresh account (real session, real session cookie). When it
 * does not verify, the response still carries 201 and the same keys,
 * but with freshly minted values and a DECOY session cookie (item 8,
 * round 6): a random token with no session row behind it, set with
 * the same sessionCookieHeader() helper and attributes as a real
 * session cookie, so the response matches a fresh registration in
 * status, body shape, and Set-Cookie header count.
 * Presenting the decoy later just yields 401 like having no cookie,
 * so it hands the account to nobody.
 *
 * R15 cycle 9 (Claude cycle-4 F-3, Low, residual, documented not
 * fixed): that 401 is itself an account-existence oracle. A caller
 * holding the invite code who registers an unused email gets a real
 * session (GET /api/human/me answers 200); registering a taken
 * email with a wrong password gets the decoy (me answers 401), so
 * one extra request separates the two. The register response, its
 * timing, and its headers do not; only presenting the cookie does.
 * Bounded by the invite code and the 5/hour per-IP register limit,
 * and it reveals existence only, never the password (cycle 4
 * bounded guessing). Closing it needs the fresh session to be
 * unusable until the address is verified (email verification),
 * which is a product change, not a wording fix; until then this
 * residual stands and no comment or doc may call the two paths
 * indistinguishable.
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
  // NEW-R10-F1: the request-start timestamp (see POST): the decoy
  // created_at must stamp this, never Date.now() at response build.
  requestStartedAt: number,
): Promise<Response> {
  try {
    return await existingEmailResponseInner(req, kind, next, email, password, requestStartedAt);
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
  requestStartedAt: number,
): Promise<Response> {
  const rows = await dbQuery<HumanRow>('SELECT id, email, password_hash, created_at FROM humans WHERE email = ?', [
    email,
  ]);
  const existing = rows[0];
  if (existing) {
    // R15 cycle 4 (Claude cycle-2 finding 1): reserve BOTH login
    // failure budgets BEFORE verifying the presented password,
    // exactly as the login route does. This path used to verify
    // first and record the failure afterwards, ignoring whether
    // either budget was already exhausted: with the invite code, a
    // victim email, and rotating IPs, register was an unlimited
    // password oracle even after /login had started answering 429,
    // and the correct guess minted a real session. Reservations
    // make the budgets bound verifications, not just recorded
    // failures. The IP budget is reserved first, so a burned IP
    // never touches the account budget; if the account budget is
    // exhausted, the IP reservation is deliberately kept, matching
    // login's round-7 property. A wrong password keeps both
    // reservations (they are the recorded failure); a correct
    // password refunds both, so successes never count.
    const ipFailKey = `login-fail:${clientIp(req)}`;
    const acctFailKey = loginFailAccountKey(email);
    const ipRes = await reserveLoginAttempt(
      ipFailKey,
      RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
      RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
    );
    let acctRes: LoginReservation | null = null;
    let budgetExhausted = !ipRes.allowed;
    if (!budgetExhausted) {
      acctRes = await reserveLoginAttempt(
        acctFailKey,
        RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit,
        RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.windowMs,
      );
      budgetExhausted = !acctRes.allowed;
    }
    const refundReservations = async (): Promise<void> => {
      await refundLoginAttempt(ipFailKey, ipRes.resetAt);
      if (acctRes) await refundLoginAttempt(acctFailKey, acctRes.resetAt);
    };
    let ok = false;
    if (budgetExhausted) {
      // Never verify against the victim hash once either budget is
      // exhausted, and never answer 429: that would distinguish a
      // re-registration from a fresh registration. Fall through to
      // the same 201 decoy below. The dummy verify is timing cover:
      // the fresh path pays hash + dummy verify, and a verified
      // re-registration pays hash + verify, so an exhausted-budget
      // decoy must pay the second scrypt too or its faster response
      // leaks that the email exists. It verifies a random password
      // against DUMMY_PASSWORD_HASH, never the account hash, so it
      // cannot become a password oracle. Best-effort like the fresh
      // path's dummy: a busy/aborted dummy only loses timing cover
      // for this request, it never mints a session.
      try {
        await verifyPassword(crypto.randomBytes(16).toString('hex'), DUMMY_PASSWORD_HASH, req.signal);
      } catch (e) {
        console.warn('[heymuse-auth] exhausted-budget register dummy scrypt failed, continuing', e);
      }
    } else {
      // Round 7: a ScryptBusyError from the verify is swallowed and
      // the request falls through to the normal 201 decoy below,
      // exactly like the fresh path swallows a busy dummy verify and
      // still returns 201. Returning 429 here instead distinguished
      // a re-registration from a fresh registration under scrypt
      // saturation (fresh 201 vs re-register 429 in the window where
      // the first scrypt succeeded but the second found no slot).
      // Swallowing reopens no oracle: both paths answer the same 201
      // decoy. Cycle 4: the reservations are refunded when the
      // verify could not run, mirroring login, because no password
      // was confirmed wrong. The flood itself is still bounded by
      // the scrypt semaphore (the first hashPassword scrypt 429s
      // when saturated), the 5/hr per-IP register limit, and the
      // reservations on every attempt that does verify.
      // Round 8 (comment only): interaction with a concurrent fresh
      // registration for the same email. A second register attempt
      // racing the first insert (or racing while the first is still
      // mid-flight) lands here too, and under scrypt saturation its
      // verify either runs and fails (wrong password) or cannot run
      // at all (ScryptBusyError, swallowed here); both cases answer
      // the same 201 decoy with no session minted, so the race
      // reveals nothing and hands the account to nobody. The swallow
      // never mints a session for an unverified password:
      // createSession is reached only after verifyPassword returned
      // true, so a racing attempt that carries the correct password
      // simply waits for a free scrypt slot and logs in on a retry
      // once saturation clears. No oracle, no session, no retry loop
      // is needed here.
      let busy = false;
      try {
        ok = await verifyPassword(password, existing.password_hash, req.signal);
      } catch (e) {
        if (e instanceof ScryptBusyError) busy = true;
        else throw e;
      }
      if (busy || ok) await refundReservations();
    }
    if (ok) {
      // NEW-R8-02 (round 8): same disconnect guard as the fresh path.
      // withScryptSlot converts an abort DURING the verify into a
      // ScryptBusyError (swallowed above, decoy, no session), but the
      // signal can still fire after verifyPassword returned true and
      // before createSession runs; do not mint a session row for a
      // client that is already gone.
      // NEW-R10-F3: log the 499 (see the fresh path): no monitoring
      // infra exists, the server log is the only record.
      if (req.signal.aborted) {
        console.warn('[heymuse-auth] re-register aborted before session creation, no session minted');
        return new Response(null, { status: 499 });
      }
      const session = await createSession(existing.id);
      // NEW-R10-F5: same TOCTOU as the fresh path: an abort observed
      // after the session INSERT committed but before the response is
      // built must delete the just-minted row instead of leaving a
      // 7-day orphan. See the fresh-path comment for the residual
      // post-check window.
      // NEW-R11-B10 (round 11, Group B): success log only on a
      // confirmed deletion (see the fresh path).
      // NEW-R11-B8Y: same 10ms event-loop yield as the fresh path
      // before the re-check (see there for why a bare re-check
      // misses aborts delivered during the synchronous SQLite
      // INSERT, and why the yield is best-effort, not a guarantee).
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (req.signal.aborted) {
        try {
          const deleted = await deleteSession(session.id);
          if (deleted === 1) {
            console.warn('[heymuse-auth] re-register aborted after session creation, session deleted');
          } else if (deleted === 0) {
            console.warn('[heymuse-auth] re-register aborted after session creation, cleanup deleted 0 rows');
          } else {
            console.warn('[heymuse-auth] re-register aborted after session creation, cleanup result unknown');
          }
        } catch (e) {
          console.warn('[heymuse-auth] re-register aborted after session creation, cleanup failed', e);
        }
        return new Response(null, { status: 499 });
      }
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
  // NEW-R10-F4 (round 10): ORDERING DEPENDENCY, do not reorder the
  // two lines below. The decoy csrf_token must be minted fresh here,
  // BEFORE ensureAnonCsrf is consulted, and must NEVER be anon.token:
  // ensureAnonCsrf reuses the anon cookie value the client presented,
  // so deriving the decoy token from it (or moving the mint after
  // ensureAnonCsrf and reusing its result) would return a token
  // byte-for-byte equal to the presented anon cookie while a fresh
  // registration returns a fresh random session csrf_token, which is
  // exactly the R8-01 oracle this mint exists to close. The mint has
  // no dependency on anon (fresh random bytes only); the ordering is
  // a guard against a future reorder reintroducing the oracle, not a
  // data dependency.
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
    // NEW-R10-F1: stamp requestStartedAt, not Date.now(): the fresh
    // path stamps requestStartedAt too, so a fresh registration and
    // this decoy now carry the same handler-entry timestamp and the
    // created_at lag can no longer separate them.
    { human_id: newId('human_'), email, created_at: requestStartedAt, csrf_token: decoyCsrfToken },
    201,
    headers,
  );
}
