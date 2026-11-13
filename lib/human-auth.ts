// Human auth for HeyMuse (H-01 + CSRF).
//
// Passwords: Node built-in crypto.scrypt, per-user random 16-byte salt,
// N=16384, r=8, p=1, 64-byte key. Stored as "scrypt$<salt hex>$<hash hex>".
// No new dependency, no plaintext password anywhere.
//
// Sessions: 7-day FIXED expiry (no sliding refresh), one row per login.
// Only the sha256 of the session token is stored; the plaintext token
// lives only in the httpOnly cookie `heymuse_session`. Secure is set
// only when NODE_ENV=production: local dev runs over plain http, and a
// Secure cookie would never be sent there.
//
// CSRF: two tokens, one mechanism (constant-time compare in both cases).
//   - Anonymous (pre-login) token: double-submit. GET /api/human/csrf
//     sets an httpOnly cookie `heymuse_csrf` and returns its value; the
//     login/register form or JSON client sends the same value back in a
//     field/header. A cross-site form cannot read the cookie value, so
//     it cannot supply a matching field. Login CSRF is a session-fixation
//     style nuisance, but the check costs nothing, so it is enforced.
//   - Session token: stored server-side on the sessions row at login.
//     Every cookie-authenticated POST (logout, human-gated Muse
//     registration, human DM send) must send it back, as the
//     X-CSRF-Token header for JSON calls or the csrf_token form field
//     for browser forms. GET /api/human/me returns it so API clients
//     (and the create-Muse form) can read it.

import crypto from 'node:crypto';
import { dbQuery, dbRun, ensureSchema } from './db';
import { hashApiKey, newId } from './helpers';

function scryptAsync(password: string, salt: Buffer, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N: 16384, r: 8, p: 1 }, (e, key) => {
      if (e) reject(e);
      else resolve(key);
    });
  });
}

export const SESSION_COOKIE = 'heymuse_session';
export const ANON_CSRF_COOKIE = 'heymuse_csrf';
/** 7 days, fixed expiry (see sessions table comment). */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ANON_CSRF_TTL_SEC = 24 * 60 * 60; // 1 day

export type HumanRow = {
  id: string;
  email: string;
  password_hash: string;
  created_at: number;
};

export type HumanSession = {
  sessionId: string;
  csrfToken: string;
  human: { id: string; email: string; created_at: number };
};

/** Secure only behind HTTPS (production). Local dev is http. */
export function cookieSecure(): boolean {
  return process.env.NODE_ENV === 'production';
}

function cookieAttrs(maxAgeSec: number): string {
  return `HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${cookieSecure() ? '; Secure' : ''}`;
}

export function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE}=${token}; ${cookieAttrs(Math.floor(SESSION_TTL_MS / 1000))}`;
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${cookieSecure() ? '; Secure' : ''}`;
}

export function anonCsrfCookieHeader(token: string): string {
  return `${ANON_CSRF_COOKIE}=${token}; ${cookieAttrs(ANON_CSRF_TTL_SEC)}`;
}

/** Parse a Cookie header value into a name -> value map. */
export function parseCookieHeader(header: string | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const rawValue = part.slice(eq + 1).trim();
    if (!name) continue;
    // N-09: malformed %-encoding throws URIError; fall back to the raw
    // value instead of 500ing every human-gated route.
    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      value = rawValue;
    }
    out.set(name, value);
  }
  return out;
}

/** Parse a request's Cookie header into a name -> value map. */
export function parseCookies(req: Request): Map<string, string> {
  return parseCookieHeader(req.headers.get('cookie'));
}

/** Constant-time string compare; false on length mismatch (no leak).
 * N-05: this compares byte lengths, which is exact only for ASCII.
 * Every value compared here is an ASCII hex token (session/CSRF/API
 * key material), and non-ASCII input can never equal one of those, so
 * it fails closed here instead of relying on UTF-8 byte lengths. */
export function safeEqual(a: string, b: string): boolean {
  if (!/^[\x00-\x7F]*$/.test(a) || !/^[\x00-\x7F]*$/.test(b)) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// ---------------------------------------------------------------- passwords

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (salt.length !== 16 || expected.length !== 64) return false;
  const hash = await scryptAsync(password, salt, 64);
  return crypto.timingSafeEqual(hash, expected);
}

/** Dummy hash (M1): an unknown email must cost a scrypt run too, or
 * the endpoint leaks registration by timing (unknown ~2.8ms vs known
 * + wrong password ~76ms). A random password hashed once at module
 * load; the password itself is discarded immediately, so this hash
 * can never verify. Login verifies the presented password against it
 * when no user row exists and discards the result, keeping the 401
 * response identical. */
export const DUMMY_PASSWORD_HASH: string = (() => {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(crypto.randomBytes(32), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
})();

// ---------------------------------------------------------------- validation

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const email = v.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (!EMAIL_RE.test(email)) return null;
  return email;
}

export function isValidPassword(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 8 && v.length <= 128;
}

// ---------------------------------------------------------------- sessions

export async function createSession(humanId: string): Promise<{ token: string; csrfToken: string }> {
  const token = crypto.randomBytes(32).toString('hex');
  const csrfToken = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  await dbRun(
    'INSERT INTO sessions (id, human_id, token_hash, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [newId('sess_'), humanId, hashApiKey(token), csrfToken, now + SESSION_TTL_MS, now],
  );
  return { token, csrfToken };
}

/** Resolve the session cookie to its human, or null. Expired sessions
 * are deleted lazily and treated as logged out. */
export async function getHumanSession(req: Request): Promise<HumanSession | null> {
  return getHumanSessionByCookie(req.headers.get('cookie'));
}

/** Same lookup, from a raw Cookie header value (server components read
 * cookies via next/headers, not from a Request). */
export async function getHumanSessionByCookie(cookieHeader: string | null): Promise<HumanSession | null> {
  await ensureSchema();
  const token = parseCookieHeader(cookieHeader).get(SESSION_COOKIE);
  if (!token) return null;
  const rows = await dbQuery<{
    id: string;
    human_id: string;
    csrf_token: string;
    expires_at: number;
  }>('SELECT id, human_id, csrf_token, expires_at FROM sessions WHERE token_hash = ?', [
    hashApiKey(token),
  ]);
  const session = rows[0];
  if (!session) return null;
  if (session.expires_at <= Date.now()) {
    // N-03: the lazy DELETE is best-effort. A DB failure here must not
    // turn an already-expired session into an unhandled 500.
    try {
      await dbRun('DELETE FROM sessions WHERE id = ?', [session.id]);
    } catch (e) {
      console.warn('[heymuse-auth] failed to delete expired session', e);
    }
    return null;
  }
  const humans = await dbQuery<{ id: string; email: string; created_at: number }>(
    'SELECT id, email, created_at FROM humans WHERE id = ?',
    [session.human_id],
  );
  const human = humans[0];
  if (!human) return null;
  return { sessionId: session.id, csrfToken: session.csrf_token, human };
}

export async function deleteSession(sessionId: string): Promise<void> {
  await dbRun('DELETE FROM sessions WHERE id = ?', [sessionId]);
}

// ---------------------------------------------------------------- CSRF

/** Anonymous double-submit check (login/register): the value the client
 * sends (header X-CSRF-Token or form field csrf_token) must equal the
 * heymuse_csrf cookie value. */
export function validAnonCsrf(req: Request, presented: string | null): boolean {
  const cookie = parseCookies(req).get(ANON_CSRF_COOKIE);
  if (!cookie || !presented) return false;
  return safeEqual(presented, cookie);
}

/** Session CSRF check (authenticated POSTs): the presented value must
 * equal the csrf_token stored on the caller's session row. */
export function validSessionCsrf(session: HumanSession, presented: string | null): boolean {
  if (!presented) return false;
  return safeEqual(presented, session.csrfToken);
}

/** Read a CSRF token from a JSON body (X-CSRF-Token header first, then
 * a csrf_token body field) or from form data (csrf_token field). */
export function presentedCsrf(req: Request, body: Record<string, unknown> | null): string | null {
  const header = req.headers.get('x-csrf-token')?.trim();
  if (header) return header;
  const field = body?.['csrf_token'];
  return typeof field === 'string' ? field : null;
}

/** Ensure an anonymous CSRF token exists: reuse the cookie value if
 * present, else mint one. Returns the token and, when minted, the
 * Set-Cookie header to send with the response. */
export function ensureAnonCsrf(req: Request): { token: string; setCookie: string | null } {
  const existing = parseCookies(req).get(ANON_CSRF_COOKIE);
  if (existing) return { token: existing, setCookie: null };
  const token = crypto.randomBytes(32).toString('hex');
  return { token, setCookie: anonCsrfCookieHeader(token) };
}

/** A `next` redirect target is safe only if it is a same-site relative
 * path (starts with one '/' and not '//'). Anything else falls back
 * to '/'. */
export function safeNext(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  return '/';
}

/** For browser form posts, a failure redirects back to /login with an
 * error code the login page renders, instead of showing raw JSON. */
export function formErrorRedirect(next: string, error: string): Response {
  const url = `/login?error=${encodeURIComponent(error)}&next=${encodeURIComponent(next)}`;
  return new Response(null, { status: 303, headers: { Location: url } });
}
