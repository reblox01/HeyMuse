// POST /api/human/login — verify a human's password, start a session.
//
// Body (JSON or form): { email, password }.
// CSRF: the anonymous double-submit token is required (see
// lib/human-auth.ts). A form post redirects to `next` (default /);
// a JSON post returns { human_id, email, csrf_token }.
//
// Rate limit (H-01 + L6, R15): 5 FAILED logins per IP per 15 minutes
// AND 10 FAILED logins per account per 15 minutes. Both budgets are
// RESERVED atomically before the password is verified (R15 cycle 2,
// Claude N5): at most that many attempts per window ever reach
// verification, concurrently or not, and an exhausted budget answers
// 429 without burning a scrypt. A correct password from a burned
// budget 429s at that gate (the old R4-1 design verified first so a
// correct password never 429'd, but that let guessing continue past
// 429s; cycle 1 peeked instead of reserving, which concurrent
// guesses all slipped past). A failed verification keeps its
// reservations (they are the recorded failures); a success refunds
// both, so successes never count. The account cap was raised 5 -> 10
// to make a deliberate lockout harder; the IP cap stays 5 as flood
// control.

import { dbQuery, dbRun } from '@/lib/db';
import { dbErrorResponse, err, json } from '@/lib/helpers';
import { readBody } from '@/lib/body';
import {
  createSession,
  deleteSession,
  DUMMY_PASSWORD_HASH,
  formErrorRedirect,
  hashPassword,
  isLegacyPasswordHash,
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
import { clientIp, loginFailAccountKey, rateLimited, refundLoginAttempt, reserveLoginAttempt, RATE_LIMITS, type LoginReservation } from '@/lib/rate-limit';

export async function POST(req: Request) {
  // NEW-R6-03 (round 6): the whole handler body runs inside this
  // try/catch so a DB error (e.g. SQLITE_BUSY under a held write
  // lock, at the SELECT, the re-hash UPDATE, or createSession)
  // answers through dbErrorResponse (503 on busy) instead of a bare
  // 500 with an empty body. Responses are returned, never thrown,
  // so the catch cannot swallow an already-built response.
  try {
    return await postLogin(req);
  } catch (e) {
    return dbErrorResponse(e);
  }
}

async function postLogin(req: Request): Promise<Response> {
  const ip = clientIp(req);
  const ipFailKey = `login-fail:${ip}`;

  const read = await readBody(req);
  if (!read.ok) return err(read.error, read.status ?? 400);
  const { kind, fields } = read;
  const next = safeNext(fields.next ?? new URL(req.url).searchParams.get('next'));
  const fail = (code: string, message: string, status: number): Response =>
    kind === 'form' ? formErrorRedirect(next, code) : err(message, status);
  if (!validAnonCsrf(req, presentedCsrf(req, fields))) {
    return fail('csrf', 'Invalid or missing CSRF token', 403);
  }
  const email = normalizeEmail(fields.email);
  const acctFailKey = email ? loginFailAccountKey(email) : null;
  // R15 cycle 2 (Claude N5): reserve BOTH failure budgets atomically
  // BEFORE verifying. Cycle 1 peeked: a peek reserves nothing, so
  // concurrent guesses all passed it, verified in parallel, and the
  // correct password 150ms after 9 wrong ones still returned 200
  // with an IP cap of 5. A reservation is the atomic upsert itself,
  // so at most `limit` attempts per window ever reach verification.
  // The IP budget is reserved first: when it is exhausted the
  // account budget is never touched, so a burned IP cannot burn a
  // victim account's budget. When the account budget is exhausted
  // the IP reservation is deliberately kept (round-7 property:
  // exhausting the account bucket first must not dodge per-IP
  // throttling). A failed verification keeps both reservations;
  // a success refunds both (below), so successes never count.
  const ipRes = await reserveLoginAttempt(
    ipFailKey,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
  );
  if (!ipRes.allowed) return rateLimited(ipRes.retryAfterSec);
  let acctRes: LoginReservation | null = null;
  if (acctFailKey) {
    acctRes = await reserveLoginAttempt(
      acctFailKey,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.windowMs,
    );
    if (!acctRes.allowed) return rateLimited(acctRes.retryAfterSec);
  }
  const refundReservations = async (): Promise<void> => {
    await refundLoginAttempt(ipFailKey, ipRes.resetAt);
    if (acctFailKey && acctRes) await refundLoginAttempt(acctFailKey, acctRes.resetAt);
  };
  if (!email || !isValidPassword(fields.password)) {
    // Same 401 as a wrong password: no account-enumeration leak, and a
    // malformed attempt still counts as a failed login. The
    // reservations above are the recorded failure; nothing more to
    // record.
    return fail('invalid', 'Invalid email or password', 401);
  }
  const rows = await dbQuery<HumanRow>('SELECT id, email, password_hash, created_at FROM humans WHERE email = ?', [
    email,
  ]);
  const human = rows[0] ?? null;
  // M1: always run scrypt, even for an unknown email, so the timing
  // does not reveal whether the email is registered. The dummy hash
  // can never verify, so the result is discarded and the 401 below
  // is identical either way.
  // NEW-A2: the scrypt semaphore (lib/human-auth.ts) answers a cheap
  // 429 when a flood has filled every slot and the queue; that 429
  // only means "too many verifications at once", and the
  // reservations are refunded because nothing was verified.
  let ok: boolean;
  try {
    ok = human
      ? await verifyPassword(fields.password as string, human.password_hash, req.signal)
      : await verifyPassword(fields.password as string, DUMMY_PASSWORD_HASH, req.signal);
  } catch (e) {
    if (e instanceof ScryptBusyError) {
      // No verification happened, so the attempt must not count
      // against the failure budgets: refund both reservations.
      await refundReservations();
      return rateLimited(1);
    }
    throw e;
  }
  if (!ok) {
    // The reservations stand as the recorded failure (R15 cycle 2);
    // nothing more to record.
    return fail('invalid', 'Invalid email or password', 401);
  }
  // Success: refund both reservations so successes never count
  // against the failure budgets.
  await refundReservations();
  // M1 follow-up: opportunistically upgrade a legacy (N=16384) hash to
  // the current params on a successful login, so legacy accounts stop
  // verifying faster than unknown emails. Best-effort: a failed
  // re-hash must never fail the login.
  // R6 S-03: a successful legacy login pays 3 scrypts, legacy +
  // current dummy (verifyPassword's NEW-A1 timing cover, which runs
  // on every legacy attempt) + current re-hash here. That is extra
  // cost, not a bug: the dummy and the re-hash serve different
  // purposes and neither can be skipped without reopening the timing
  // gap or dropping the upgrade. Concurrent logins racing the
  // re-hash are safe too: each writes a fresh valid hash of the same
  // password (no read-modify-write), so last write wins and either
  // stored hash verifies.
  if (isLegacyPasswordHash(human.password_hash)) {
    try {
      await dbRun('UPDATE humans SET password_hash = ? WHERE id = ?', [
        await hashPassword(fields.password as string, req.signal),
        human.id,
      ]);
    } catch (e) {
      console.warn('[heymuse-auth] failed to re-hash legacy password', e);
    }
  }
  // NEW-R11-B8 (round 11, Group B): same disconnect guard as the
  // register paths (NEW-R8-02). The verify above and the legacy
  // re-hash yield to the event loop, so a disconnect during either
  // is visible here; do not mint a session row for a client that is
  // already gone. 499 is never read by anyone; the point is skipping
  // createSession, not the status. Logged (NEW-R10-F3): the server
  // log is the only record of an aborted login, and no identifier
  // is logged.
  if (req.signal.aborted) {
    console.warn('[heymuse-auth] login aborted before session creation, no session minted');
    return new Response(null, { status: 499 });
  }
  const session = await createSession(human.id);
  // NEW-R11-B8 (round 11, Group B): login abort guard, copied from
  // the register route (NEW-R10-F5). Round 10 added the
  // post-createSession re-check to both register minting paths but
  // login had no guard at all, so an abort after the session INSERT
  // committed left a 7-day orphan row whose cookie never reached
  // anyone. The pre-check below catches an abort observed during
  // the verify / legacy re-hash above (both yield to the event loop,
  // so the disconnect is visible here); the post-check catches one
  // observed after the session INSERT committed. Residual window:
  // an abort delivered after the post-check passes but before the
  // socket flush still leaves an unusable row that expires in 7
  // days (same residual as register). Best-effort delete: a failed
  // delete must not turn a dead-client return into a 500.
  // NEW-R11-B10: the success log fires only when deleteSession
  // confirms exactly one row deleted (see register route).
  // NEW-R11-B8Y (round 11, Group B): yield to the event loop BEFORE
  // the re-check. On SQLite the INSERT above is synchronous
  // (node:sqlite DatabaseSync.run never yields), so an abort that
  // lands while the INSERT runs is still invisible to an immediate
  // re-check; a 10ms timer lets the next poll phase deliver the
  // pending disconnect first (see the register route for the full
  // note and the live lock-held proof). Best-effort, not a
  // guarantee (NEW-R11-7, round 12, item 6): under load the poll
  // phase may not run before the timers phase, and the yield then
  // misses the abort; the residual is a bounded 7-day cookie-less
  // orphan session. Cost ~10ms on a path that already pays ~1s of
  // scrypt.
  await new Promise((resolve) => setTimeout(resolve, 10));
  if (req.signal.aborted) {
    try {
      const deleted = await deleteSession(session.id);
      if (deleted === 1) {
        console.warn('[heymuse-auth] login aborted after session creation, session deleted');
      } else if (deleted === 0) {
        console.warn('[heymuse-auth] login aborted after session creation, cleanup deleted 0 rows');
      } else {
        console.warn('[heymuse-auth] login aborted after session creation, cleanup result unknown');
      }
    } catch (e) {
      console.warn('[heymuse-auth] login aborted after session creation, cleanup failed', e);
    }
    return new Response(null, { status: 499 });
  }
  const headers = new Headers();
  headers.append('Set-Cookie', sessionCookieHeader(session.token));
  if (kind === 'form') {
    headers.append('Location', next);
    return new Response(null, { status: 303, headers });
  }
  return json(
    { human_id: human.id, email: human.email, created_at: human.created_at, csrf_token: session.csrfToken },
    200,
    headers,
  );
}
