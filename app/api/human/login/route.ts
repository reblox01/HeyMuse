// POST /api/human/login — verify a human's password, start a session.
//
// Body (JSON or form): { email, password }.
// CSRF: the anonymous double-submit token is required (see
// lib/human-auth.ts). A form post redirects to `next` (default /);
// a JSON post returns { human_id, email, csrf_token }.
//
// Rate limit (H-01 + L6): 5 FAILED logins per IP per 15 minutes AND
// 5 FAILED logins per account per 15 minutes. Both buckets are peeked
// before verifying and recorded only after a failure, so successful
// logins never consume either. A wrong password for an unknown
// email costs the same as for a known one, so the endpoint does not
// leak whether an email is registered (both are 401).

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
  const peek = peekRateLimit(
    ipFailKey,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
  );
  if (!peek.allowed) return rateLimited(peek.retryAfterSec);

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
  // L6: peek the per-account bucket before verifying, so an account
  // whose failure budget is exhausted is rejected even from a fresh IP.
  const acctFailKey = loginFailAccountKey(email);
  const acctPeek = peekRateLimit(
    acctFailKey,
    RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.windowMs,
  );
  if (!acctPeek.allowed) return rateLimited(acctPeek.retryAfterSec);
  const rows = await dbQuery<HumanRow>('SELECT id, email, password_hash, created_at FROM humans WHERE email = ?', [
    email,
  ]);
  const human = rows[0] ?? null;
  // M1: always run scrypt, even for an unknown email, so the timing
  // does not reveal whether the email is registered. The dummy hash
  // can never verify, so the result is discarded and the 401 below
  // is identical either way.
  const ok = human
    ? await verifyPassword(fields.password as string, human.password_hash)
    : await verifyPassword(fields.password as string, DUMMY_PASSWORD_HASH);
  if (!ok) {
    const rl = await recordFailure(ipFailKey, acctFailKey);
    if (!rl.allowed) return rateLimited(rl.retryAfterSec);
    return fail('invalid', 'Invalid email or password', 401);
  }
  // M1 follow-up: opportunistically upgrade a legacy (N=16384) hash to
  // the current params on a successful login, so legacy accounts stop
  // verifying faster than unknown emails. Best-effort: a failed
  // re-hash must never fail the login.
  if (isLegacyPasswordHash(human.password_hash)) {
    try {
      await dbRun('UPDATE humans SET password_hash = ? WHERE id = ?', [
        await hashPassword(fields.password as string),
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
 * parsed, in the per-account bucket too. Returns the first exhausted
 * bucket (if any) so the caller can answer 429. */
async function recordFailure(ipFailKey: string, acctFailKey: string | null) {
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
