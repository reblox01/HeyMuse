// Human auth for HeyMuse (H-01 + CSRF).
//
// Passwords: Node built-in crypto.scrypt, per-user random 16-byte salt,
// N=2^17, r=8, p=1, 64-byte key, maxmem 256 MiB (N=2^17 needs about
// 128 MiB working memory). Stored as "scrypt$<N>$<r>$<p>$<salt hex>$<hash hex>".
// Hashes created before round 3 used the legacy N=16384 format
// "scrypt$<salt hex>$<hash hex>"; verifyPassword parses the params
// from the stored string and defaults to the legacy params for the
// old 3-part format, so existing passwords keep verifying. No new
// dependency, no plaintext password anywhere.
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
import { containsNul, hashApiKey, newId } from './helpers';

/** Current scrypt cost (L7): N=2^17, r=8, p=1. The old N=16384 was
 * about 5x below the OWASP floor. */
export const SCRYPT_N = 1 << 17;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
/** 256 MiB: N=2^17 needs about 128 MiB working memory, so the cap
 * must sit above that or scrypt fails. */
export const SCRYPT_MAXMEM = 256 * 1024 * 1024;
/** Cost of hashes stored before round 3 (legacy 3-part format). */
const LEGACY_N = 16384;
const LEGACY_R = 8;
const LEGACY_P = 1;

type ScryptParams = { N: number; r: number; p: number };

function scryptAsync(password: string, salt: Buffer, keylen: number, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      keylen,
      { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM },
      (e, key) => {
        if (e) reject(e);
        else resolve(key);
      },
    );
  });
}

export const SESSION_COOKIE = 'heymuse_session';
export const ANON_CSRF_COOKIE = 'heymuse_csrf';
/** 7 days, fixed expiry (see sessions table comment). */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Anonymous CSRF token lifetime: 1 hour (I3, was 24h). Residual
 * risk: this is a double-submit token with no server-side binding
 * pre-login, so a leaked token is usable until it expires; 1h bounds
 * that window instead of leaving it open for a full day. */
const ANON_CSRF_TTL_SEC = 3600; // 1 hour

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
  const hash = await scryptAsync(password, salt, 64, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/** Parse the scrypt params out of a stored hash. New hashes carry
 * them ("scrypt$<N>$<r>$<p>$<salt>$<hash>"); legacy hashes
 * ("scrypt$<salt>$<hash>") default to N=16384/r=8/p=1 so existing
 * passwords keep verifying. Returns null for a malformed string. */
function parseStoredHash(stored: string): { params: ScryptParams; salt: Buffer; expected: Buffer } | null {
  const parts = stored.split('$');
  if (parts[0] !== 'scrypt') return null;
  let params: ScryptParams;
  let saltHex: string;
  let hashHex: string;
  if (parts.length === 6) {
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    // N must be a power of two > 1; r and p positive ints. Bounds keep
    // a hostile stored string from demanding absurd work or memory.
    if (
      !Number.isInteger(N) || N <= 1 || (N & (N - 1)) !== 0 || N > 1 << 20 ||
      !Number.isInteger(r) || r < 1 || r > 32 ||
      !Number.isInteger(p) || p < 1 || p > 32
    ) {
      return null;
    }
    params = { N, r, p };
    saltHex = parts[4]!;
    hashHex = parts[5]!;
  } else if (parts.length === 3) {
    params = { N: LEGACY_N, r: LEGACY_R, p: LEGACY_P };
    saltHex = parts[1]!;
    hashHex = parts[2]!;
  } else {
    return null;
  }
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (salt.length !== 16 || expected.length !== 64) return null;
  return { params, salt, expected };
}

/** True when the stored hash is the legacy 3-part format
 * ("scrypt$<salt>$<hash>", N=16384 params). Used for opportunistic
 * re-hash on login (M1 follow-up): without it, legacy users verify
 * in ~0.14s while unknown emails cost a ~0.68s dummy scrypt, leaving
 * a timing signal that separates legacy accounts from unknown emails. */
export function isLegacyPasswordHash(stored: string): boolean {
  const parts = stored.split('$');
  return parts[0] === 'scrypt' && parts.length === 3;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  const hash = await scryptAsync(password, parsed.salt, 64, parsed.params);
  return crypto.timingSafeEqual(hash, parsed.expected);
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
  const hash = crypto.scryptSync(crypto.randomBytes(32), salt, 64, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${hash.toString('hex')}`;
})();

// ---------------------------------------------------------------- validation

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // I5: Postgres TEXT rejects NUL bytes while SQLite accepts them, so
  // a NUL in an email would work locally and 500 on Neon. Reject here
  // (containsNul lives in lib/helpers.ts, group B's I5 helper).
  if (containsNul(v)) return null;
  const email = v.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (!EMAIL_RE.test(email)) return null;
  return email;
}

export function isValidPassword(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 8 && v.length <= 128;
}

/** Common passwords that must never be accepted at registration.
 * Checked by isCommonPassword() below, which normalizes before the
 * lookup: case-insensitive, leet-folded (@->a, 0->o, 1->l/i, 3->e,
 * $->s, ...) and with trailing digits stripped, so digit-suffixed
 * and leet variants of a listed password ('letmein1', 'P@ssw0rd',
 * 'p@ssw0rd1', 'letmein123') are rejected too. The list itself stays
 * deliberately small and obvious, not a full breach corpus. */
const COMMON_PASSWORDS = new Set([
  'password',
  'password1',
  '123456',
  '1234567',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty',
  'qwerty123',
  'letmein',
  'admin',
  'administrator',
  'welcome',
  'changeme',
  'heymuse',
  '11111111',
  'abc12345',
  'monkey',
  'dragon',
  'football',
  'sunshine',
  'master',
  'shadow',
  'superman',
  'michael',
]);

/** Leet-speak substitutions for the common-password check. '1' is
 * handled separately (it folds to both 'l' and 'i') because both
 * readings occur in the wild. */
const LEET_FOLD: Record<string, string> = {
  '@': 'a',
  '0': 'o',
  '3': 'e',
  $: 's',
  '!': 'i',
  '4': 'a',
  '5': 's',
  '7': 't',
};

function leetFold(v: string, oneFold: 'l' | 'i'): string {
  let out = '';
  for (const ch of v) {
    if (ch === '1') out += oneFold;
    else out += LEET_FOLD[ch] ?? ch;
  }
  return out;
}

function stripTrailingDigits(v: string): string {
  return v.replace(/\d+$/, '');
}

/** True when the lowercased password is a listed common password
 * under normalization. Checks the password as typed, with trailing
 * digits stripped ('letmein123' -> 'letmein'), and each of those
 * leet-folded ('P@ssw0rd' -> 'password', 'p@ssw0rd1' -> 'password'),
 * '1' tried as both 'l' and 'i'. Only EXACT matches count, so a
 * strong password that merely contains a common word
 * ('M0nkeyBusiness!') still passes; the fold can only reject a
 * password that normalizes to a listed word in full. */
function isCommonPassword(lower: string): boolean {
  const bases = [lower, stripTrailingDigits(lower)];
  for (const base of bases) {
    if (COMMON_PASSWORDS.has(base)) return true;
    for (const one of ['l', 'i'] as const) {
      const folded = leetFold(base, one);
      if (COMMON_PASSWORDS.has(folded)) return true;
      if (COMMON_PASSWORDS.has(stripTrailingDigits(folded))) return true;
    }
  }
  return false;
}

/** True when the password contains a strictly sequential run of 6+
 * digits or letters, ascending or descending (12345678, abcdefgh,
 * 87654321, AbCdEf). Case-insensitive for letters. */
function hasSequentialRun(v: string): boolean {
  const lower = v.toLowerCase();
  let run = 1;
  let dir = 0; // +1 ascending, -1 descending, 0 no run yet
  for (let i = 1; i < lower.length; i++) {
    const prev = lower.charCodeAt(i - 1);
    const cur = lower.charCodeAt(i);
    const bothDigits = prev >= 48 && prev <= 57 && cur >= 48 && cur <= 57;
    const bothLetters = prev >= 97 && prev <= 122 && cur >= 97 && cur <= 122;
    if (!bothDigits && !bothLetters) {
      run = 1;
      dir = 0;
      continue;
    }
    const step = cur - prev;
    if ((step === 1 || step === -1) && (dir === 0 || dir === step)) {
      dir = step;
      run += 1;
      if (run >= 6) return true;
    } else {
      // A new step direction can start a fresh run at this pair.
      dir = step === 1 || step === -1 ? step : 0;
      run = dir === 0 ? 1 : 2;
    }
  }
  return false;
}

/** Registration-only strength check (L2). Deliberately separate from
 * isValidPassword(), which the login route still uses as-is: existing
 * users with weak passwords must not be locked out of login, only new
 * registrations are held to this bar. Rejects the 8-128 length bounds
 * plus common passwords, all-same-character passwords, strictly
 * sequential runs, and a password equal to the email local part. */
export function isStrongPassword(v: unknown, email?: string | null): boolean {
  if (typeof v !== 'string') return false;
  if (v.length < 8 || v.length > 128) return false;
  const lower = v.toLowerCase();
  if (isCommonPassword(lower)) return false;
  if (/^(.)\1+$/.test(v)) return false;
  if (email) {
    const local = email.split('@')[0]?.toLowerCase();
    if (local && lower === local) return false;
  }
  if (hasSequentialRun(v)) return false;
  return true;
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
