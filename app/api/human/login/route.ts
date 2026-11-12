// POST /api/human/login — verify a human's password, start a session.
//
// Body (JSON or form): { email, password }.
// CSRF: the anonymous double-submit token is required (see
// lib/human-auth.ts). A form post redirects to `next` (default /);
// a JSON post returns { human_id, email, csrf_token }.
//
// Rate limit (H-01): 5 FAILED logins per IP per 15 minutes. The bucket
// is peeked before verifying and recorded only after a failure, so
// successful logins never consume it. A wrong password for an unknown
// email costs the same as for a known one, so the endpoint does not
// leak whether an email is registered (both are 401).

import { dbQuery, ensureSchema } from '@/lib/db';
import { err, json } from '@/lib/helpers';
import { readBody } from '@/lib/body';
import {
  createSession,
  formErrorRedirect,
  isValidPassword,
  normalizeEmail,
  presentedCsrf,
  safeNext,
  sessionCookieHeader,
  validAnonCsrf,
  verifyPassword,
  type HumanRow,
} from '@/lib/human-auth';
import { RATE_LIMITS, checkRateLimit, clientIp, peekRateLimit, rateLimited } from '@/lib/rate-limit';

export async function POST(req: Request) {
  await ensureSchema();
  const ip = clientIp(req);
  const failKey = `login-fail:${ip}`;
  const peek = peekRateLimit(
    failKey,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
  );
  if (!peek.allowed) return rateLimited(peek.retryAfterSec);

  const read = await readBody(req);
  if (!read.ok) return err(read.error, 400);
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
    // malformed attempt still counts as a failed login.
    const rl = await recordFailure(failKey);
    if (!rl.allowed) return rateLimited(rl.retryAfterSec);
    return fail('invalid', 'Invalid email or password', 401);
  }
  const rows = await dbQuery<HumanRow>('SELECT id, email, password_hash, created_at FROM humans WHERE email = ?', [
    email,
  ]);
  const human = rows[0] ?? null;
  const ok = human ? await verifyPassword(fields.password as string, human.password_hash) : false;
  if (!ok) {
    const rl = await recordFailure(failKey);
    if (!rl.allowed) return rateLimited(rl.retryAfterSec);
    return fail('invalid', 'Invalid email or password', 401);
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

async function recordFailure(failKey: string) {
  return checkRateLimit(
    failKey,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
  );
}
