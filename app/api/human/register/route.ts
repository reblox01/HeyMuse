// POST /api/human/register — create a human account.
//
// Body (JSON or form): { email, password }.
// Email must be a valid address (lowercased, unique); password 8-128 chars.
// CSRF: the anonymous double-submit token is required (X-CSRF-Token
// header for JSON, csrf_token field for forms; see lib/human-auth.ts).
// On success a session is created and its cookie set, so a fresh account
// is logged in immediately. A form post redirects to `next` (default /);
// a JSON post returns { human_id, email, csrf_token }.

import { dbQuery, dbRun, ensureSchema, isUniqueViolation } from '@/lib/db';
import { err, json, newId } from '@/lib/helpers';
import { readBody } from '@/lib/body';
import { RATE_LIMITS, checkRateLimit, clientIp, rateLimited } from '@/lib/rate-limit';
import {
  createSession,
  ensureAnonCsrf,
  formErrorRedirect,
  hashPassword,
  isStrongPassword,
  isValidPassword,
  normalizeEmail,
  presentedCsrf,
  safeNext,
  sessionCookieHeader,
  validAnonCsrf,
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
  try {
    await dbRun('INSERT INTO humans (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)', [
      id,
      email,
      await hashPassword(fields.password as string),
      createdAt,
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) return fail('exists', 'An account with this email already exists', 409);
    console.error('[heymuse-db]', e);
    return err('Internal server error', 500);
  }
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
}
