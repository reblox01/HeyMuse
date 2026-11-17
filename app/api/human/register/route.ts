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
import { dbErrorResponse, err, json, newId } from '@/lib/helpers';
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

/** NEW-A3 (round 5): answer a re-registration of an existing email
 * exactly like a fresh registration (201, same body shape), so the
 * response reveals nothing about whether the email is registered.
 * When the presented password verifies against the existing account,
 * this is the owner re-registering, so they are logged in exactly
 * like a fresh account (real session, real session cookie). When it
 * does not verify, the response still carries 201 and the same keys,
 * but with freshly minted values and no session cookie: the caller
 * cannot tell it apart from a fresh registration, and repeated
 * probes do not even leak a stable human_id. The one deliberate
 * difference from a fresh registration is the missing session cookie
 * in the wrong-password case; minting a session there would hand the
 * account to anyone who guesses an email, so that channel stays
 * closed and the human logs in with their real password instead. */
async function existingEmailResponse(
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
    try {
      ok = await verifyPassword(password, existing.password_hash, req.signal);
    } catch (e) {
      if (e instanceof ScryptBusyError) return rateLimited(1);
      throw e;
    }
    if (ok) {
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
  }
  // Wrong password (or, defensively, no row survived the race):
  // same 201 and same body shape as a fresh registration, fresh
  // values, no session.
  const anon = ensureAnonCsrf(req);
  const headers = new Headers();
  if (anon.setCookie) headers.append('Set-Cookie', anon.setCookie);
  if (kind === 'form') {
    headers.append('Location', next);
    return new Response(null, { status: 303, headers });
  }
  return json(
    { human_id: newId('human_'), email, created_at: Date.now(), csrf_token: anon.token },
    201,
    headers,
  );
}
