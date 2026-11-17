// POST /api/human/login — verify a human's password, start a session.
//
// Body (JSON or form): { email, password }.
// CSRF: the anonymous double-submit token is required (see
// lib/human-auth.ts). A form post redirects to `next` (default /);
// a JSON post returns { human_id, email, csrf_token }.
//
// Rate limit (H-01 + L6): 5 FAILED logins per IP per 15 minutes AND
// 5 FAILED logins per account per 15 minutes. The password is
// verified FIRST and the buckets are consulted only on the FAILURE
// path, so a correct password still logs in from a burned IP (or
// against a burned account budget from a fresh IP) and a success
// consumes neither bucket. On failure both buckets are peeked, 429
// if either is exhausted, otherwise the failure is recorded in both
// and the answer is 401. A wrong password for an unknown email costs
// the same as for a known one, so the endpoint does not leak whether
// an email is registered (both are 401).

import { dbQuery, dbRun, ensureSchema } from '@/lib/db';
import { err, json } from '@/lib/helpers';
import { readBody } from '@/lib/body';
import {
  createSession,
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
import { RATE_LIMITS, checkRateLimit, clientIp, loginFailAccountKey, peekRateLimit, rateLimited } from '@/lib/rate-limit';

export async function POST(req: Request) {
  await ensureSchema();
  const ip = clientIp(req);
  const ipFailKey = `login-fail:${ip}`;
  // R4-1: NO peek before verifying. The old code peeked the per-IP
  // bucket (and the per-account bucket) before verifyPassword, so a
  // correct password from a burned IP got 429. The buckets are
  // consulted only on the failure path, in recordFailure() below.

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
  if (!email || !isValidPassword(fields.password)) {
    // Same 401 as a wrong password: no account-enumeration leak, and a
    // malformed attempt still counts as a failed login. When the email
    // itself parsed, it also counts against that account's bucket.
    const rl = await recordFailure(ipFailKey, email ? loginFailAccountKey(email) : null);
    if (!rl.allowed) return rateLimited(rl.retryAfterSec);
    return fail('invalid', 'Invalid email or password', 401);
  }
  // R4-1: no per-account peek before verifying either. The account
  // bucket is consulted only after a failed verification, in
  // recordFailure() below, so a burned account budget cannot lock a
  // correct password out.
  const acctFailKey = loginFailAccountKey(email);
  const rows = await dbQuery<HumanRow>('SELECT id, email, password_hash, created_at FROM humans WHERE email = ?', [
    email,
  ]);
  const human = rows[0] ?? null;
  // M1: always run scrypt, even for an unknown email, so the timing
  // does not reveal whether the email is registered. The dummy hash
  // can never verify, so the result is discarded and the 401 below
  // is identical either way.
  // NEW-A2: the scrypt semaphore (lib/human-auth.ts) answers a cheap
  // 429 when a flood has filled every slot and the queue; the login
  // still never rejects a correct password on a burned failure
  // budget, this 429 only means "too many verifications at once".
  let ok: boolean;
  try {
    ok = human
      ? await verifyPassword(fields.password as string, human.password_hash, req.signal)
      : await verifyPassword(fields.password as string, DUMMY_PASSWORD_HASH, req.signal);
  } catch (e) {
    if (e instanceof ScryptBusyError) return rateLimited(1);
    throw e;
  }
  if (!ok) {
    const rl = await recordFailure(ipFailKey, acctFailKey);
    if (!rl.allowed) return rateLimited(rl.retryAfterSec);
    return fail('invalid', 'Invalid email or password', 401);
  }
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
  const session = await createSession(human.id);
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

/** Record one failed login in the per-IP bucket and, when the email
 * parsed, in the per-account bucket too. Peeks BOTH buckets first and
 * returns the first exhausted one (if any) so the caller can answer
 * 429 without consuming the other bucket; only when both have budget
 * is the failure recorded in each. Returns the first exhausted
 * bucket (if any) so the caller can answer 429.
 *
 * R5 item 5 (latent cross-bucket race): the "IP check succeeds but
 * the account one fails on a race, so the IP budget was already
 * consumed for a request answered 429" case cannot happen with the
 * current store. This whole function contains no await: peek, peek,
 * record, record run as one synchronous block, so no other request
 * can interleave between the peeks and the recordings while the
 * buckets live in the in-process Map in lib/rate-limit.ts. The
 * residual is for a future shared store (Redis/DB): if the buckets
 * ever move to an async backend, peek-then-record must become one
 * atomic operation (a Lua script or a transaction) or the race
 * returns. Do not "fix" this by adding locking here; there is
 * nothing to lock while the store is synchronous. */
async function recordFailure(ipFailKey: string, acctFailKey: string | null) {
  const ipPeek = peekRateLimit(
    ipFailKey,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
  );
  if (!ipPeek.allowed) return ipPeek;
  if (acctFailKey) {
    const acctPeek = peekRateLimit(
      acctFailKey,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.windowMs,
    );
    if (!acctPeek.allowed) return acctPeek;
  }
  // Both buckets have budget: the peeks above just proved it, and no
  // other request can interleave before the recordings below (this
  // function has no await; see the doc comment above).
  const ipRl = checkRateLimit(
    ipFailKey,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
  );
  if (acctFailKey) {
    const acctRl = checkRateLimit(
      acctFailKey,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.windowMs,
    );
    if (!acctRl.allowed) return acctRl;
  }
  return ipRl;
}
