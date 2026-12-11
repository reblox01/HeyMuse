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
import { dbQuery, dbRun } from './db';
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

/** NEW-A2 (round 5): an exhausted failure budget no longer rejects
 * before verification (R4-1), so a flood of wrong-password logins
 * could queue unbounded scrypt work: each N=2^17 run costs ~0.45s
 * of CPU and ~128 MiB, and libuv would happily run 4 at once with
 * the rest queued behind them. This semaphore bounds the scrypt
 * work to SCRYPT_MAX_CONCURRENT runs at once with a short FIFO
 * queue; past that the attempt gets a cheap 429 (ScryptBusyError)
 * without burning a scrypt. The queue DELAYS rather than rejects:
 * a correct password from a live budget still returns 200 (it waits
 * at most ~2s behind a full queue), and the failure buckets are
 * untouched by the semaphore, so the R4-1 invariant used to be that
 * a correct password never 429s on a burned budget. R15 reversed
 * that invariant at the login route: an exhausted failure budget
 * now answers 429 BEFORE verification (Claude round-15), so a
 * correct password from a burned budget can 429 at the budget gate,
 * not at the semaphore. The semaphore itself still only delays;
 * its 429s are only for bursts past 2 running + 8 queued
 * concurrent attempts, which is a flood, not a login. Residual: under
 * a sustained flood the guard still runs 2 scrypts continuously; that
 * is the price of the budget gate, and deployment-level throttling
 * (WAF / reverse-proxy rate limiting) is the outer layer.
 * scryptSlotStats() exposes the bound for live verification.
 * NEW-R6-07 (round 6): the queue is now bounded in TIME as well as
 * length, and it honours disconnects. A waiter that sits queued
 * longer than SCRYPT_QUEUE_WAIT_MS (10s) leaves the queue with a
 * cheap 429 instead of waiting forever, and a waiter whose caller
 * disconnected (AbortSignal, threaded through scryptAsync from
 * verifyPassword/hashPassword) is removed from the queue so it never
 * burns a scrypt for a response that goes nowhere. A disconnect
 * mid-run cannot cancel the underlying crypto.scrypt, so the caller
 * is rejected promptly while the orphaned run finishes and the slot
 * is released when the work actually settles. Waiters are objects
 * with a settled flag (not bare resolve functions) so the releaser
 * can skip a waiter that already left. S-01 audit (round 6): no
 * other state bug was found; maxActiveObserved/rejected are
 * observability-only (nothing reads them but scryptSlotStats), the
 * release path hands each slot to exactly one waiter, and the
 * counters cannot drift on any exception path (every acquire path
 * releases exactly once). Known limitation: the counters live in
 * module state, so a module reload (dev HMR) resets them while
 * scrypts from the old instance may still run, and the bound is per
 * server process, not global across instances. */
export class ScryptBusyError extends Error {
  constructor(message = 'Authentication is busy, retry shortly') {
    super(message);
    this.name = 'ScryptBusyError';
  }
}

const SCRYPT_MAX_CONCURRENT = 2;
const SCRYPT_MAX_QUEUED = 8;
/** NEW-R6-07: max time a waiter may sit in the queue before it is
 * dropped with a cheap 429. 10s is generous on purpose: under
 * normal conditions a waiter clears in ~2s (8 queued x ~0.45s per
 * scrypt / 2 slots), so only a real flood or a stuck slot trips it.
 * This bounds the queue in time, not just length; it does not bound
 * a RUNNING scrypt, which crypto.scrypt cannot cancel. */
const SCRYPT_QUEUE_WAIT_MS = 10_000;
let scryptActive = 0;
let scryptQueued = 0;
let scryptMaxActiveObserved = 0;
let scryptRejected = 0;

/** One queued waiter. An object, not a bare resolve function, so a
 * waiter that left the queue (timeout or disconnect) can be removed
 * and marked settled, and the releaser can skip it instead of
 * handing a slot to a dead request. */
type ScryptWaiter = {
  /** True once the releaser has handed this waiter a slot, or the
   * waiter has left the queue. The releaser skips settled waiters. */
  settled: boolean;
  resolve: () => void;
};
const scryptWaiters: ScryptWaiter[] = [];

/** Live observability for the NEW-A2 bound: maxActiveObserved must
 * never exceed SCRYPT_MAX_CONCURRENT, and rejected counts the cheap
 * 429s handed out instead of burning a scrypt. */
export function scryptSlotStats(): {
  active: number;
  queued: number;
  maxActiveObserved: number;
  rejected: number;
} {
  return {
    active: scryptActive,
    queued: scryptQueued,
    maxActiveObserved: scryptMaxActiveObserved,
    rejected: scryptRejected,
  };
}

/** Hand the just-freed slot to the next waiter that is still
 * queued, or give it back if the queue is empty. Waiters that
 * already left (timed out or aborted) are skipped, never resolved:
 * a slot is never handed to a dead request and never double-counted.
 * Each acquisition releases exactly once through here, so the
 * active count cannot drift. */
function releaseSlot(): void {
  for (;;) {
    const next = scryptWaiters.shift();
    if (!next) {
      scryptActive -= 1;
      return;
    }
    if (!next.settled) {
      next.settled = true;
      next.resolve();
      return;
    }
    // Settled waiter (left the queue a moment before this release
    // ran): skip it without touching the counts.
  }
}

/** Queue behind the running scrypts until a slot frees, the 10s wait
 * expires, or the caller's signal aborts. Any exit without a slot
 * removes this waiter from the queue, so the releaser can never hand
 * it a slot later. */
async function acquireQueued(signal?: AbortSignal): Promise<void> {
  scryptQueued += 1;
  const waiter: ScryptWaiter = { settled: false, resolve: () => {} };
  const released = new Promise<void>((resolve) => {
    waiter.resolve = resolve;
  });
  scryptWaiters.push(waiter);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = new ScryptBusyError('Authentication queue timed out, retry shortly');
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(timeoutError), SCRYPT_QUEUE_WAIT_MS);
  });
  const abortError = new ScryptBusyError('Authentication aborted, retry shortly');
  let onAbort: (() => void) | null = null;
  const aborted: Promise<never> | null = signal
    ? new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
          reject(abortError);
          return;
        }
        onAbort = () => reject(abortError);
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  try {
    await Promise.race(aborted ? [released, timeout, aborted] : [released, timeout]);
  } catch (e) {
    // Left the queue without a slot (timeout or disconnect): remove
    // ourselves so the releaser never hands a slot to this dead
    // waiter, and count the cheap 429.
    waiter.settled = true;
    const idx = scryptWaiters.indexOf(waiter);
    if (idx !== -1) scryptWaiters.splice(idx, 1);
    scryptRejected += 1;
    throw e instanceof ScryptBusyError ? e : new ScryptBusyError();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    scryptQueued -= 1;
  }
  // Released by the releaser: this waiter inherits the slot, so the
  // active count is unchanged here (no oversubscription from a
  // waiter that was released but has not resumed yet).
}

/** NEW-R8-01 (round 8, GPT NEW-R7-01): a scrypt that outlives its
 * caller CANNOT be cancelled, and this code does not pretend it
 * can. crypto.scrypt has no cancel handle: when the caller
 * disconnects mid-run, Promise.race in withScryptSlot below
 * rejects the caller promptly, but the underlying scrypt keeps
 * running in libuv until it settles, and the slot stays held
 * until then (work.then(releaseSlot, releaseSlot) is attached
 * before the race, so the release follows the WORK, not the
 * caller). Resource implications, measured in
 * tests/human-auth-password.test.ts (R8 disconnect + flood
 * proofs): one orphaned scrypt holds 1 of the 2 concurrent slots
 * for the rest of its run (~0.5s of CPU, ~128 MiB working memory
 * at N=2^17; measured 611ms for a full scrypt in the test run)
 * and never holds more than one slot. maxActiveObserved never
 * exceeds 2 even under a 12-way concurrent flood (2 run, 8 queue,
 * the rest get a cheap 429 without burning a scrypt). A flood of
 * disconnects therefore cannot pile up unbounded scrypts: at most
 * 2 run at once, the queue is 8 deep and 10s long, and past that
 * every attempt is a cheap 429. The residual cost is real but
 * bounded: under a sustained disconnect flood the server still
 * runs 2 scrypts continuously (~256 MiB, ~2 CPU cores worth of
 * work) until the flood stops, which is the price of never
 * rejecting a correct password cheaply; deployment-level
 * throttling (WAF / reverse-proxy rate limiting) is the outer
 * layer, as for the NEW-A2 bound above. */
async function withScryptSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    scryptRejected += 1;
    throw new ScryptBusyError();
  }
  if (scryptActive < SCRYPT_MAX_CONCURRENT) {
    scryptActive += 1;
    scryptMaxActiveObserved = Math.max(scryptMaxActiveObserved, scryptActive);
  } else if (scryptQueued < SCRYPT_MAX_QUEUED) {
    await acquireQueued(signal);
  } else {
    scryptRejected += 1;
    throw new ScryptBusyError();
  }
  // The client may have gone away while we were queued: hand the
  // slot straight back instead of burning a scrypt for a response
  // that goes nowhere.
  if (signal?.aborted) {
    releaseSlot();
    scryptRejected += 1;
    throw new ScryptBusyError();
  }
  let work: Promise<T>;
  try {
    work = fn();
  } catch (e) {
    // fn() threw synchronously: the slot was never used, give it back.
    releaseSlot();
    throw e;
  }
  // Release the slot when the work actually settles, not when the
  // caller's await settles: an abort mid-run rejects the caller
  // promptly, but the orphaned scrypt still occupies CPU and memory
  // until it finishes, so the slot must stay held until then or the
  // semaphore would hand it to a waiter while 3 scrypts run.
  // Attached before the await below, so the release runs before the
  // caller's continuation resumes.
  work.then(releaseSlot, releaseSlot);
  if (!signal) return await work;
  const abortError = new ScryptBusyError('Authentication aborted, retry shortly');
  // R7-L: the abort listener is named and removed once the race
  // settles. The old code added an anonymous listener with no
  // removal path: when the work won the race the listener stayed
  // attached to the caller's signal, one per scrypt, until the
  // signal itself was collected (12 sequential hashPassword calls
  // sharing one signal left 12 'abort' listeners behind, silently:
  // Node emits no MaxListenersExceededWarning for an EventTarget
  // signal). acquireQueued already removes its listener in a
  // finally; this matches that pattern. When the abort wins the
  // race the listener already fired (once: true auto-removes it)
  // and the remove below is a no-op. A removed listener can never
  // reject the `aborted` promise afterwards, so it simply never
  // settles, which is safe to collect.
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(abortError);
    else {
      onAbort = () => reject(abortError);
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([work, aborted]);
  } catch (e) {
    if (e === abortError) scryptRejected += 1;
    throw e;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function scryptAsync(password: string, salt: Buffer, keylen: number, params: ScryptParams, signal?: AbortSignal): Promise<Buffer> {
  return withScryptSlot(
    () =>
      new Promise((resolve, reject) => {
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
      }),
    signal,
  );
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

export async function hashPassword(password: string, signal?: AbortSignal): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(password, salt, 64, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, signal);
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

export async function verifyPassword(password: string, stored: string, signal?: AbortSignal): Promise<boolean> {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  const hash = await scryptAsync(password, parsed.salt, 64, parsed.params, signal);
  const ok = crypto.timingSafeEqual(hash, parsed.expected);
  if (parsed.params.N < SCRYPT_N) {
    // NEW-A1 (round 5): a legacy (N=16384) hash verified in ~63ms
    // while an unknown email cost a ~487ms dummy scrypt at current
    // params, leaking registration and legacy status by timing, and
    // the opportunistic re-hash only ran on successful logins, so the
    // gap persisted for dormant legacy accounts. Run a dummy scrypt
    // at the CURRENT params on every legacy verification (success or
    // failure) and discard it, so a legacy attempt costs legacy +
    // current. The current params are not weakened; the extra run is
    // the price of the timing cover.
    await scryptAsync(password, parsed.salt, 64, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, signal);
  } else if (!ok) {
    // NEW-A1 (round 5, second half): the mirror image. A current-hash
    // wrong password costs one current scrypt, while a legacy wrong
    // password costs legacy + current (above). Run a dummy LEGACY
    // scrypt here so every failed verification costs legacy + current
    // regardless of the account type: legacy, current, or unknown
    // email (which verifies against the current-params dummy hash).
    // Only on failure: success already answers 200, so its timing
    // leaks nothing the status does not.
    await scryptAsync(password, parsed.salt, 64, { N: LEGACY_N, r: LEGACY_R, p: LEGACY_P }, signal);
  }
  return ok;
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
 * lookup: case-insensitive, leet-folded (@->a, 0->o, 1->l/i, 2->z/s,
 * 3->e, $->s, 6->g, 8->b, ...) with leading/trailing digits and
 * symbols stripped, so suffixed, prefixed and leet variants of a
 * listed password ('letmein1', 'P@ssw0rd', 'p@ssw0rd1', 'letmein123',
 * '1letmein', 'password1!') are rejected too.
 * R14 (R13-NEW-11): the list is the parameter, and that is an
 * explicit product decision, not an oversight. The repetition,
 * coverage, and normalization rules close every shape ONLY for
 * words on this list: 'iloveyou1iloveyou1', 'princessprincess',
 * 'baseball1baseball1', 'trustno1trustno1' and
 * 'motdepasse1motdepasse1' all pass, by construction, because
 * none of those words is listed. The list stays deliberately
 * small (32 entries) and obvious, not a full breach corpus: the
 * alternative is vendoring a static top-N breach list with a
 * pinned hash, which needs a trustworthy offline source this
 * repo does not have (no breach corpus is bundled or fetched
 * here). If that source appears, expanding the list is a one-line
 * change per word and the rules apply to the new words with no
 * code change; until then the small list is the accepted scope. */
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
  'qwertyuiop',
  'letmein',
  'admin',
  'administrator',
  'welcome',
  'changeme',
  'heymuse',
  '11111111',
  'abc12345',
  // R13 (R12-NEW-3): 'abc123' itself was missing (only 'abc12345'
  // was listed), so 'abc123abc123' escaped: the unit 'abc123' is
  // not in the list, and hasSequentialRun does not catch it either
  // (the letter/digit boundary resets the run at 3). Standalone
  // 'abc123' is 6 chars so it can never register alone (min
  // length 8); only its repetitions can, and the R13 repetition
  // rule catches those now that the word is listed.
  'abc123',
  'monkey',
  'dragon',
  'football',
  'sunshine',
  'master',
  'shadow',
  'superman',
  'michael',
  // NEW-A4 (round 5): keyboard walks, checked exactly here and by
  // hasKeyboardWalk() below for longer runs of the same rows.
  'asdfghjkl',
  'zxcvbnm',
  '1qaz2wsx',
  'qazwsx',
  '1q2w3e4r',
]);

/** Leet-speak substitutions for the common-password check. '1' and
 * '2' are handled separately (they fold to two readings each) because
 * both readings occur in the wild. */
const LEET_FOLD: Record<string, string> = {
  '@': 'a',
  '0': 'o',
  '3': 'e',
  $: 's',
  '!': 'i',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '6': 'g',
};

/** Non-digit leet folds plus the 'vv' -> 'w' digraph, leaving digits
 * untouched so wildcardMatchesCommon() below can still read them. */
function foldNonDigits(v: string): string {
  let out = '';
  for (let i = 0; i < v.length; i++) {
    const ch = v[i]!;
    if (ch === 'v' && v[i + 1] === 'v') {
      out += 'w';
      i += 1;
    } else if (ch >= '0' && ch <= '9') {
      out += ch;
    } else {
      out += LEET_FOLD[ch] ?? ch;
    }
  }
  return out;
}

function leetFold(v: string, oneFold: 'l' | 'i', twoFold: 'z' | 's'): string {
  let out = '';
  for (let i = 0; i < v.length; i++) {
    const ch = v[i]!;
    if (ch === 'v' && v[i + 1] === 'v') {
      out += 'w';
      i += 1;
    } else if (ch === '1') out += oneFold;
    else if (ch === '2') out += twoFold;
    else out += LEET_FOLD[ch] ?? ch;
  }
  return out;
}

/** Strip leading and trailing digits/symbols (and combinations of
 * them): 'password1!' -> 'password', '1letmein' -> 'letmein',
 * '123letmein' -> 'letmein', 'letmein_' -> 'letmein'. Interior
 * characters are untouched. */
function stripEdges(v: string): string {
  return v.replace(/^[0-9!@#$%^&*_\-+=~.]+|[0-9!@#$%^&*_\-+=~.]+$/g, '');
}

/** Remove interior separator characters: 'let-mein' -> 'letmein'. */
function stripSeparators(v: string): string {
  return v.replace(/[-_.]+/g, '');
}

/** True when `v` matches `word` with every digit standing for any
 * single character ('passw8rd' and 'pa22w0rd' both read as
 * 'password': the digit is doing the work of a letter, so the exact
 * leet reading does not matter). R12: a separator ('.', '-', '_')
 * stands for a letter the same way ('p.ssword' reads as
 * 'password': the dot replaced the 'a', it was not inserted
 * between letters, so stripping separators would lose the letter
 * entirely). Same length required, non-digit non-separator
 * characters must match exactly. */
function wildcardMatchesWord(v: string, word: string): boolean {
  if (v.length !== word.length) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if ((c >= '0' && c <= '9') || c === '.' || c === '-' || c === '_') continue;
    if (c !== word[i]) return false;
  }
  return true;
}

/** True when v matches a listed password with every digit standing
 * for any single character, as wildcardMatchesWord above. */
function wildcardMatchesCommon(v: string): boolean {
  if (!/[\d.\-_]/.test(v)) return false;
  for (const common of COMMON_PASSWORDS) {
    if (wildcardMatchesWord(v, common)) return true;
  }
  return false;
}

/** True when the lowercased password normalizes to `word` exactly:
 * the password as typed, edge-stripped, separator-stripped, or
 * edge-then-separator-stripped, each leet-folded ('1' as both 'l'
 * and 'i', '2' as both 'z' and 's'), plus the digit-wildcard
 * reading. This is the same normalization isCommonPassword applies
 * to listed words, reused here for the email local part (R14,
 * R13-NEW-10): a password that IS the local part, modulo junk and
 * leet, is rejected the same way a password that IS a listed word
 * is. So 'sohailtest7!' is rejected with local 'sohailtest' while
 * 'sohailtest99Xy!' (a single local part plus unrelated junk that
 * does not normalize away) still passes. */
function normalizesToWord(lower: string, word: string): boolean {
  const w = word.toLowerCase();
  const bases = [lower, stripEdges(lower), stripSeparators(lower), stripEdges(stripSeparators(lower))];
  for (const base of bases) {
    if (base === w) return true;
    for (const one of ['l', 'i'] as const) {
      for (const two of ['z', 's'] as const) {
        const folded = leetFold(base, one, two);
        if (folded === w) return true;
        if (stripEdges(folded) === w) return true;
      }
    }
    if (wildcardMatchesWord(foldNonDigits(base), w)) return true;
  }
  return false;
}

/** Most times the email local part occurs in the password: the
 * local pattern itself (its non-letters are wildcards, so dotted
 * and digit locals count, R13-NEW-3) and, when it differs, its
 * letters-only form ('user99' -> 'user', 'john.smith' ->
 * 'johnsmith'), because the local with its separators or digits
 * deleted is still the local. */
function repeatedLocalCount(lower: string, local: string): number {
  let best = repeatedWordCount(lower, local);
  const lettersOnly = lettersOnlyForm(local);
  if (lettersOnly !== local && lettersOnly.length >= 4) {
    const c = repeatedWordCount(lower, lettersOnly);
    if (c > best) best = c;
  }
  return best;
}

/** Keyboard rows for the keyboard-walk check. A 6+ character run
 * along one row (either direction) is a walk, not a password.
 * QWERTY rows first, then the AZERTY rows (R7-C; Morocco uses
 * AZERTY, so 'azerty' is the AZERTY 'qwerty' and 'wxcvbn' its
 * bottom row: AZERTY rows are 'azertyuiop', 'qsdfghjklm',
 * 'wxcvbn', ISO/IEC 22121-2:2023). */
const KEYBOARD_ROWS = [
  'qwertyuiop', 'asdfghjkl', 'zxcvbnm',
  'azertyuiop', 'qsdfghjklm', 'wxcvbn',
];

/** QWERTY columns, top to bottom, for the keyboard-COLUMN walk check
 * (NEW-R6-04, round 6; the GPT round-6 Low is the same gap: rows
 * only, no columns). A column walk rolls down/up adjacent columns:
 * '1qazxsw2' (down column 1, up column 2), 'qazwsxedc' (down columns
 * 1, 2 and 3), 'zaq1xsw2' (up columns 1 and 2), '!qaz2wsx',
 * '3edcvfr4' (down column 3, up column 4). */
const KEYBOARD_COLUMNS = [
  '1qaz',
  '2wsx',
  '3edc',
  '4rfv',
  '5tgb',
  '6yhn',
  '7ujm',
  '8ik,',
  '9ol.',
  '0p;/',
];

/** AZERTY columns, top to bottom (R7-C; same shape as
 * KEYBOARD_COLUMNS, from the AZERTY rows above). The digit row is
 * the shifted layer on AZERTY, so the digits sit above the same
 * columns as on QWERTY ('1' above a/q/w, '2' above z/s/x, ...).
 * The bottom row ends ', ; : !' where QWERTY has 'm , . /', so the
 * last four columns differ ('7uj,', '8ik;', '9ol:', '0pm!'). */
const AZERTY_COLUMNS = [
  '1aqw',
  '2zsx',
  '3edc',
  '4rfv',
  '5tgb',
  '6yhn',
  '7uj,',
  '8ik;',
  '9ol:',
  '0pm!',
];

/** Key -> [column, row] for the column-walk check, built from
 * KEYBOARD_COLUMNS so the two cannot drift apart. Shifted digits fold
 * to their unshifted key ('!' is the '1' key, '@' the '2' key, ...),
 * so a walk typed with Shift held still reads as a walk. Keys outside
 * the ten columns (backtick, '-', '=', apostrophe, backslash) are not
 * mapped and break a walk window: they sit outside the column grid,
 * and a 6-key walk cannot run through them. */
const KEYBOARD_KEY_POS = new Map<string, [number, number]>();
for (let c = 0; c < KEYBOARD_COLUMNS.length; c++) {
  const col = KEYBOARD_COLUMNS[c]!;
  for (let r = 0; r < col.length; r++) KEYBOARD_KEY_POS.set(col[r]!, [c, r]);
}
for (let c = 0; c < 10; c++) KEYBOARD_KEY_POS.set('!@#$%^&*()'[c]!, [c, 0]);

/** AZERTY Key -> [column, row], built from AZERTY_COLUMNS the same
 * way. Kept as a SEPARATE map from KEYBOARD_KEY_POS: several keys
 * sit in different columns on the two layouts ('a' is column 0 row
 * 2 on QWERTY but column 0 row 1 on AZERTY, 'w' column 1 row 1 vs
 * column 0 row 3), so one merged map would give them two positions
 * and the walk checks would read nonsense. The unshifted number-row
 * keys ('&', 'é', '"', "'", '(', '-', 'è', '_', 'ç', 'à') are the
 * same physical keys as the digits 1-0, so they fold to the digit
 * columns exactly like the shifted digits do on QWERTY; '!' is the
 * last key of the AZERTY bottom row (column 9, row 3), not the
 * shifted '1'. Keys outside the ten columns ('²', ')', '=', 'ù',
 * '^', '$', '*', '<') are not mapped and break a walk window. */
const AZERTY_KEY_POS = new Map<string, [number, number]>();
for (let c = 0; c < AZERTY_COLUMNS.length; c++) {
  const col = AZERTY_COLUMNS[c]!;
  for (let r = 0; r < col.length; r++) AZERTY_KEY_POS.set(col[r]!, [c, r]);
}
for (let c = 0; c < 10; c++) AZERTY_KEY_POS.set('&é"\'(-è_çà'[c]!, [c, 0]);

/** True when the 6-character window is an exact repetition of a
 * short pattern: window[i] === window[i + period] for every i.
 * Period 2 is a two-key alternation ('1b1b1b', 'ababab', 'q1q1q1');
 * period 4 is the two-column oscillation period ('q1w2' repeated
 * as 'q1w2q1'). Period 3 ('qaz' repeated as 'qazqaz') is only
 * meaningful inside one keyboard column, so callers gate it. */
function isPeriodicWindow(window: string, period: number): boolean {
  for (let i = 0; i + period < window.length; i++) {
    if (window[i] !== window[i + period]) return false;
  }
  return true;
}

/** True when the rows inside each single-column run of `pos` move
 * monotonically up or down in steps of 0 or 1: a jump of 2+ rows
 * skips a key, so it is not a straight vertical run. Extracted
 * from isColumnWalk so the oscillation path can reuse it. */
function columnRowsMonotonic(pos: Array<[number, number]>): boolean {
  let i = 0;
  while (i < pos.length) {
    let j = i;
    while (j + 1 < pos.length && pos[j + 1]![0] === pos[i]![0]) j++;
    let rowDir = 0;
    for (let k = i + 1; k <= j; k++) {
      const dr = pos[k]![1] - pos[k - 1]![1];
      if (dr !== 0 && dr !== 1 && dr !== -1) return false;
      if (dr !== 0) {
        if (rowDir === 0) rowDir = dr;
        else if (rowDir !== dr) return false;
      }
    }
    i = j + 1;
  }
  return true;
}

/** True when a window that never leaves its single column is
 * mashing, not a password (R7-C, narrowed R8 item 3). A 6-key run
 * in one 4-key column needs repeats, but not every such run is
 * mashing: the ordinary word 'deeded' is spelled entirely from
 * QWERTY/AZERTY column 2 ({e, d, c}), so a letter-only,
 * non-repetitive single-column window is NOT a walk. It is a walk
 * when it touches the digit row ('1qaz1qaz', '1111qqqq': the digit
 * row is what makes it mashing rather than a word), when it is an
 * exact repetition ('qazqaz', 'ededed', 'qaqaqa'), or when one key
 * repeats 3+ times in a row ('zzzzqqqq'). */
function singleColumnIsWalk(window: string, pos: Array<[number, number]>): boolean {
  if (pos.some(([, r]) => r === 0)) return true;
  if (isPeriodicWindow(window, 2) || isPeriodicWindow(window, 3) || isPeriodicWindow(window, 4)) return true;
  let run = 1;
  for (let i = 1; i < window.length; i++) {
    run = window[i] === window[i - 1] ? run + 1 : 1;
    if (run >= 3) return true;
  }
  return false;
}

/** True when the 6-character window reads as a walk down/up adjacent
 * columns in the given layout map: the columns move monotonically
 * left-to-right (or right-to-left) in steps of 0 or 1, and inside
 * each column the rows move monotonically up or down (a repeated key
 * counts either way). The direction flips freely between columns
 * ('1qazxsw2' goes down column 1 then up column 2, 'qazwsxedc' goes
 * down columns 1, 2 and 3), so no single serpentine string can list
 * these walks: the check is structural, not a substring lookup. A
 * single serpentine traversal (columns left to right, alternating
 * top-down / bottom-up, plus its reverse) catches only '1qazxsw2'
 * and '3edcvfr4' of the five live cases and misses 'qazwsxedc',
 * 'zaq1xsw2' and '!qaz2wsx', which is why this matcher is used
 * instead. Deliberately NOT a fully general "any adjacent keys"
 * walk: ordinary words step between adjacent keys all the time
 * ('treasure' walks t-r-e-a-s-u-r-e across neighbouring keys) but
 * their columns jump back and forth, so they fail the monotonic
 * column test and still pass.
 * R7-C: a window that never leaves its column IS now a walk too:
 * a 6-key run in a single 4-key column needs repeats, so it is
 * mashing ('1qaz1qaz', '1111qqqq'), not a password. R8 narrowed
 * that case (see singleColumnIsWalk): a letter-only,
 * non-repetitive single-column window is an ordinary word
 * ('deeded' from column 2), not mashing.
 * R8 two-column oscillation: a walk that bounces between two
 * adjacent columns ('q1w2q1w2q1w2', '1q2w1q2w1q2w', 'qw12qw12qw12',
 * AZERTY 'a1z2a1z2a1z2', 'az12az12az12') flips column direction,
 * so the monotonic test above misses it, and the zigzag test
 * misses it too (its digit columns flip as well). It is caught
 * here when the window uses exactly two adjacent columns and is
 * either an exact repetition (period 2 or 4) or a single column
 * reversal (out-and-back once), with straight rows inside each
 * column. A blanket "any two-column window is a walk" would false
 * -positive on ordinary words ('seeded', 'deferred', 'excess'
 * all sit in two adjacent columns), so the repetition / single
 * -reversal condition is what separates a walk from a word. */
function isColumnWalk(window: string, keyPos: Map<string, [number, number]>): boolean {
  const pos: Array<[number, number]> = [];
  for (const ch of window) {
    const p = keyPos.get(ch);
    if (!p) return false;
    pos.push(p);
  }
  // Columns must move in one direction only, in steps of 0 or 1,
  // except for the R8 two-column oscillation below.
  const colDirs: number[] = [];
  for (let i = 1; i < pos.length; i++) {
    const dc = pos[i]![0] - pos[i - 1]![0];
    if (dc !== 0 && dc !== 1 && dc !== -1) return false;
    if (dc !== 0 && (colDirs.length === 0 || colDirs[colDirs.length - 1] !== dc)) colDirs.push(dc);
  }
  const colDir = colDirs[0] ?? 0;
  const colReversals = colDirs.length > 0 ? colDirs.length - 1 : 0;
  // Never left its column: mashing one column (R7-C, narrowed R8,
  // see singleColumnIsWalk above).
  if (colDir === 0) return singleColumnIsWalk(window, pos);
  // Monotonic columns: straight walk, rows must be straight too.
  if (colReversals === 0) return columnRowsMonotonic(pos);
  // R8 oscillation: the columns flip direction, so this is a walk
  // only when the window sits in exactly two adjacent columns and
  // is an exact repetition (period 2 or 4, e.g. 'q1w2q1', '1w2q1w')
  // or a single out-and-back reversal, with straight rows inside
  // each column. More reversals with no repetition is an ordinary
  // word stepping between two columns ('deferred', 'excess'), not
  // a walk, so it still passes.
  const cols = pos.map(([c]) => c);
  if (Math.max(...cols) - Math.min(...cols) !== 1) return false;
  if (!isPeriodicWindow(window, 2) && !isPeriodicWindow(window, 4) && colReversals !== 1) return false;
  // R10-B1: a periodic two-column oscillation is mashing even when
  // the rows jump two steps inside a column ('a1s2a1s2': home row
  // row 2 to digit row row 0, which columnRowsMonotonic rejects as
  // a 2-row jump). The exact repetition is the tell, so the
  // periodic case returns here; a non-periodic single out-and-back
  // still needs straight rows below. The period-2 check itself is
  // untouched (sibling worker owns F2/F4).
  if (isPeriodicWindow(window, 2) || isPeriodicWindow(window, 4)) return true;
  return columnRowsMonotonic(pos);
}

/** True when the window reads as a zigzag walk (R7-C): it strictly
 * alternates between the digit row (row 0) and the letter rows
 * ('q1w2a3z4', its reverse '4z3a2w1q', the right-side 'p0o9i8u7',
 * the AZERTY 'a1z2q3w4'), the digit keys step one column at a time
 * in a single direction (a repeated digit column counts either way,
 * but at least one step must move, except for the R8 two-key
 * alternation '1b1b1b', where neither the digit nor the letter key
 * moves at all; R10-F2: that case fires only when the window is the
 * whole password, see the digitDir === 0 branch below), the letter keys' rows move
 * monotonically (down the rows, up the rows, or flat, as in the
 * home-row 'a1s2d3'), and every letter sits within one column of
 * the digits' column span, so the whole walk stays in one area of
 * the keyboard. The column-span bound is what keeps ordinary
 * passwords out: 'q9a8z7' (letters far left, digits far right) and
 * 'a1b2c3' (the 'b' sits outside the 1-2-3 span) both pass, while a
 * genuine zigzag like 'e3r4t5' (each letter under its digit) is
 * caught. The digit steps are the tight guard: a password that
 * merely alternates letters and digits ('K7$mQ2!...') has digit
 * columns jumping by more than one, so it passes. Any 6-window of
 * a longer zigzag is itself a zigzag, so sliding 6-windows catches
 * zigzags of any length, exactly like the column walk. */
function isZigzagWalk(window: string, keyPos: Map<string, [number, number]>, wholeForm: boolean): boolean {
  const pos: Array<[number, number]> = [];
  for (const ch of window) {
    const p = keyPos.get(ch);
    if (!p) return false;
    pos.push(p);
  }
  // Strict alternation digit-row / letter-row, starting on either.
  for (let i = 1; i < pos.length; i++) {
    if ((pos[i]![1] === 0) === (pos[i - 1]![1] === 0)) return false;
  }
  const digits = pos.filter(([, r]) => r === 0);
  const letters = pos.filter(([, r]) => r !== 0);
  // Digit columns step 0 or 1 in one direction only, with at least
  // one real step (all-equal digit columns is the single-column
  // case, caught by isColumnWalk instead), except for the R8
  // two-key alternation below.
  let digitDir = 0; // +1 ascending, -1 descending
  for (let i = 1; i < digits.length; i++) {
    const dc = digits[i]![0] - digits[i - 1]![0];
    if (dc !== 0 && dc !== 1 && dc !== -1) return false;
    if (dc !== 0) {
      if (digitDir === 0) digitDir = dc;
      else if (digitDir !== dc) return false;
    }
  }
  if (digitDir === 0) {
    // R8 item 4: '1b1b1b'-style two-key alternation. The digit key
    // never moves (digitDir 0) and the letter key never moves
    // either (all letters in one column), so the window is just two
    // keys alternating; the column-span bound below would exempt
    // it (the letter column sits far from the digit column), so it
    // is a walk here. A fixed digit with letters spread over
    // several columns ('1a1s1d') is not this pattern and stays out
    // of scope. Note a constant digit + constant letter is also a
    // period-2 repetition, caught by the hasKeyboardWalk check.
    // R10-F2: like the period-2 check, this fires only when the
    // window IS the whole password: the same alternation embedded
    // in a longer mixed password ('K7$1b1b1b9!') is not mashing.
    if (!wholeForm) return false;
    const letterCols = new Set(letters.map(([c]) => c));
    return letterCols.size === 1;
  }
  // Letter rows move monotonically in one direction (repeats count
  // either way); the rows may jump more than one, the direction is
  // what matters.
  let rowDir = 0; // +1 down the rows, -1 up the rows
  for (let i = 1; i < letters.length; i++) {
    const dr = letters[i]![1] - letters[i - 1]![1];
    if (dr !== 0) {
      const step = dr > 0 ? 1 : -1;
      if (rowDir === 0) rowDir = step;
      else if (rowDir !== step) return false;
    }
  }
  // Every letter sits within one column of the digits' span.
  const digitCols = digits.map(([c]) => c);
  const lo = Math.min(...digitCols) - 1;
  const hi = Math.max(...digitCols) + 1;
  for (const [c] of letters) {
    if (c < lo || c > hi) return false;
  }
  return true;
}

/** R10-A: true when a 6-key run in one column moves exactly one row
 * per key, in one direction ('1qaz', 'zaq1'): the whole column in
 * order, which is a walk even though it is only 4 keys. A flat or
 * reversing step is not this pattern ('deed' steps 2,1,1,2). */
function isStrictColumnRun(pos: Array<[number, number]>, start: number, len: number): boolean {
  const col = pos[start]![0];
  let dir = 0;
  for (let k = start + 1; k < start + len; k++) {
    if (pos[k]![0] !== col) return false;
    const dr = pos[k]![1] - pos[k - 1]![1];
    if (dr !== 1 && dr !== -1) return false;
    if (dir === 0) dir = dr;
    else if (dir !== dr) return false;
  }
  return true;
}

/** True when window[start..start+len] is a contiguous run along one
 * keyboard row, either direction (QWERTY and AZERTY rows both). */
function isRowRun(window: string, start: number, len: number): boolean {
  const seg = window.slice(start, start + len);
  for (const row of KEYBOARD_ROWS) {
    if (row.includes(seg) || [...row].reverse().join('').includes(seg)) return true;
  }
  return false;
}

/** R10-A: a short (4-5 key) walk with a digit/symbol suffix or
 * prefix is still a walk ('1qaz99!!', 'poiuy99!'): the 6-window
 * holds the whole walk plus the first suffix keys, so the 6-key
 * row/column checks miss it. Tight on purpose: the walk part must
 * be a strict 4-key column run or a 4-5 key row run, and the rest
 * of the window must sit on the digit row. Ordinary words fail
 * both halves ('seeded' is neither a row run nor a strict column
 * run; 'deed' reverses rows). */
function isShortWalkWindow(window: string, keyPos: Map<string, [number, number]>): boolean {
  const pos: Array<[number, number]> = [];
  for (const ch of window) {
    const p = keyPos.get(ch);
    if (!p) return false;
    pos.push(p);
  }
  const tailDigitRow = (from: number): boolean => pos.slice(from).every(([, r]) => r === 0);
  const headDigitRow = (to: number): boolean => pos.slice(0, to).every(([, r]) => r === 0);
  if (isStrictColumnRun(pos, 0, 4) && tailDigitRow(4)) return true;
  if (isStrictColumnRun(pos, 2, 4) && headDigitRow(2)) return true;
  if ((isRowRun(window, 0, 5) && tailDigitRow(5)) || (isRowRun(window, 0, 4) && tailDigitRow(4))) return true;
  if ((isRowRun(window, 1, 5) && headDigitRow(1)) || (isRowRun(window, 2, 4) && headDigitRow(2))) return true;
  return false;
}

/** R10-F3: two single-column runs joined by a digit-row bridge
 * ('qaz123wsx': down column 0, across the digit row 1-2-3, down
 * column 1). Each column run is at least 3 keys with monotonic
 * rows, the bridge is at least 2 digit-row keys stepping exactly
 * one column at a time in one direction, and the two column runs
 * sit in adjacent columns. Unmapped keys break a segment, they do
 * not break the whole string, so a walk with a stray symbol next to
 * it is still caught.
 * R11: the bridge may sit anywhere on the digit row (shifted/long
 * bridges): 'qaz456wsx' (bridge 4-5-6 in columns 3-5, far from
 * columns 0/1), 'qaz1234wsx' (bridge ends in column 3, two from
 * column 1), 'zaq987xsw' (bridge 9-8-7 in columns 8-6). The old
 * bridge start/end proximity checks are gone: the tell is two
 * adjacent-column runs joined by a digit-row run stepping one
 * column at a time, not where the bridge sits, because the bridge
 * itself is a keyboard run. Guards still fail without the proximity
 * checks, because they fail the run/bridge shape instead:
 * 'seeded12' and 'deferred1' have no 3-key monotonic
 * single-column run where the digits begin, and 'excess99' /
 * 'murmur99' have a '99' bridge that does not step columns. The
 * bridge cap is raised 5 -> 8 keys so a long digit run
 * ('qaz123456wsx') is caught the same way.
 * R12: a 1-key bridge ('qaz1wsx9': a single digit key joining
 * the two column runs) is a walk too, so the bridge minimum drops
 * 2 -> 1 key and the total minimum drops 8 -> 7 keys. The shape
 * stays narrow (two 3+ key monotonic single-column runs in
 * adjacent columns, joined by digit-row keys), so the guards
 * still fail it: none of them has two such runs joined by a
 * digit key ('deeded12' / 'deeded99' sit in one column
 * throughout, with no digit key between two runs). */
function isBridgedColumnWalk(s: string, keyPos: Map<string, [number, number]>): boolean {
  const pos: Array<[number, number] | undefined> = [...s].map((ch) => keyPos.get(ch));
  const segColumn = (a: number, b: number): number => {
    let col = -1;
    for (let k = a; k < b; k++) {
      const p = pos[k];
      if (!p) return -1;
      if (col === -1) col = p[0];
      else if (p[0] !== col) return -1;
    }
    return col;
  };
  // R11 (defensive checks, not non-null assertions): segRowsMonotonic
  // used to read pos[k]! / pos[k-1]! on the strength of segColumn
  // having validated the same range first. That coupling is real
  // (every caller checks segColumn before segRowsMonotonic on the
  // same range) but implicit, so a future caller change could read
  // an unmapped key. The checks below cost nothing and make the
  // function safe on its own; the same applies to the bridge
  // endpoints pos[i] / pos[j-1] below, which the bridge loop has
  // already validated but are re-checked before use.
  const segRowsMonotonic = (a: number, b: number): boolean => {
    let dir = 0;
    for (let k = a + 1; k < b; k++) {
      const pk = pos[k];
      const pkPrev = pos[k - 1];
      if (!pk || !pkPrev) return false;
      const dr = pk[1] - pkPrev[1];
      if (dr !== 0 && dr !== 1 && dr !== -1) return false;
      if (dr !== 0) {
        if (dir === 0) dir = dr;
        else if (dir !== dr) return false;
      }
    }
    return true;
  };
  for (let a = 0; a + 7 <= s.length; a++) {
    for (let i = a + 3; i <= Math.min(a + 6, s.length - 4); i++) {
      const c1 = segColumn(a, i);
      if (c1 === -1 || !segRowsMonotonic(a, i)) continue;
      for (let j = i + 1; j <= Math.min(i + 8, s.length - 3); j++) {
        let dir = 0;
        let ok = true;
        for (let k = i; k < j; k++) {
          const p = pos[k];
          if (!p || p[1] !== 0) { ok = false; break; }
          if (k > i) {
            const prev = pos[k - 1];
            if (!prev) { ok = false; break; }
            const dc = p[0] - prev[0];
            if (dc !== 1 && dc !== -1) { ok = false; break; }
            if (dir === 0) dir = dc;
            else if (dir !== dc) { ok = false; break; }
          }
        }
        if (!ok) continue;
        const bridgeStart = pos[i];
        const bridgeEnd = pos[j - 1];
        if (!bridgeStart || !bridgeEnd) continue;
        for (let k = j + 3; k <= Math.min(j + 6, s.length); k++) {
          const c3 = segColumn(j, k);
          if (c3 === -1 || !segRowsMonotonic(j, k)) continue;
          if (Math.abs(c3 - c1) !== 1) continue;
          return true;
        }
      }
    }
  }
  return false;
}

/** R10-NEW-B2: a non-repetitive multi-column mash ('qw12er34'):
 * four 2-key blocks, each block two adjacent keys on one row,
 * consecutive blocks on different rows, at least one block on the
 * digit row. Ordinary words fail the first block ('seeded',
 * 'deeded', 'deferred', 'excess', 'murmur' all pair keys from
 * different rows), and a plain row run fails the alternation, so
 * this stays narrow to the mash shape.
 * R11: two round-10 narrowings are dropped. (a) 3-row mashes:
 * 'qw12as34' (rows 1,0,2,0), 'qw12zx34' (1,0,3,0) and 'er12df34'
 * (1,0,2,0) use three rows, not the two-row alternation
 * rows[0]===rows[2] && rows[1]===rows[3] the old code required.
 * (b) Direction-flip mashes: 'qw34er12' (block starts 0,2,2,0)
 * moves out and back, so the one-direction column drift is dropped
 * too. GPT NEW-2: block starts may stay put (d = 0) and may
 * reverse; this is documented, not forbidden, and no nonzero
 * -movement minimum is required: a fully stationary stack of
 * adjacent-pair blocks on alternating rows (e.g. 'qw12aszx') is
 * the same mash shape, and the block/row conditions already
 * exclude the guards, so the drift condition added no guard
 * protection. */
function isRowPairMash(window: string, keyPos: Map<string, [number, number]>): boolean {
  if (window.length !== 8) return false;
  const pos: Array<[number, number]> = [];
  for (const ch of window) {
    const p = keyPos.get(ch);
    if (!p) return false;
    pos.push(p);
  }
  const rows: number[] = [];
  let hasDigitRow = false;
  for (let b = 0; b < 4; b++) {
    const first = pos[2 * b];
    const second = pos[2 * b + 1];
    if (!first || !second) return false;
    const [c1, r1] = first;
    const [c2, r2] = second;
    if (r1 !== r2 || Math.abs(c2 - c1) !== 1) return false;
    rows.push(r1);
    if (r1 === 0) hasDigitRow = true;
  }
  if (!hasDigitRow) return false;
  for (let b = 1; b < 4; b++) {
    if (rows[b] === rows[b - 1]) return false;
  }
  return true;
}

/** R13: true when a window of 8+d chars (d = 1..4) is a row-pair
 * mash with d junk chars inserted anywhere inside it
 * ('qw12xer34', 'qw12xxer34', 'qw12xxxer34', 'qw12abcder34'):
 * removing the d junk chars leaves an 8-char mash. The junk may
 * sit between blocks or inside a block, at any positions. The
 * junk itself is unconstrained (any char, keyboard key or symbol):
 * only removing it yields a mash, so a symbol junk char is caught
 * the same way. This replaces the R12 one-junk-char rule (9-char
 * window, exactly one removal): that rule had a parameter an
 * attacker could step past by inserting a second junk char.
 * R14 (R13-NEW-5): the cap is 4, not 3: walk-neutral junk
 * ('abcd', 'aXbX', 'a1b2') stepped past 3, because unlike 'xxxx'
 * it forms no 6-window column walk of its own. The cap is 4, not
 * unbounded: beyond 4 deletions the mash is under 2/3 of the
 * window and the shape stops meaning "typed a mash with junk in
 * it". 5+ junk chars inside a mash is accepted residual risk,
 * documented in the round-14 report: the Monte Carlo below (see
 * the test file) shows the cap costs little on random passwords,
 * but each extra deletion also widens the net over ordinary
 * passwords that happen to contain a mash subsequence.
 * R14 (performance): the check is a left-to-right search, not an
 * enumeration of deletion combinations. The old code tried every
 * combination of d positions to remove (C(12,4) = 495 for d = 4)
 * and called isRowPairMash on each; that was 87% of the whole
 * strength check's time. The search below takes or skips each
 * character once, checking each block's adjacency and row
 * alternation as it completes, and prunes a branch the moment a
 * block cannot pair. It finds a mash exactly when removing d
 * chars yields one (taking 8 chars in order is the complement of
 * removing d), so the semantics are unchanged; a differential
 * test against the old enumerator (round-14 verification) covers
 * that. */
function isRowPairMashWithDeletions(window: string, keyPos: Map<string, [number, number]>): boolean {
  const d = window.length - 8;
  if (d < 1 || d > 4) return false;
  // i: next window index; taken: mash chars taken so far (8 to
  // complete); skipped: junk chars skipped so far (d at most);
  // prevRow: the previous completed block's row (-1 before the
  // first block); hasDigit: a completed block sat on the digit
  // row; blockFirst: the first key position of the block being
  // built, or null when starting a new block. i === taken +
  // skipped throughout, so when taken reaches 8 the remaining
  // window chars are all junk and the skip total is exactly d.
  const rec = (
    i: number,
    taken: number,
    skipped: number,
    prevRow: number,
    hasDigit: boolean,
    blockFirst: [number, number] | null,
  ): boolean => {
    if (taken === 8) return hasDigit;
    if (i >= window.length) return false;
    if (skipped > d) return false;
    if (taken + (window.length - i) < 8) return false;
    // Skip window[i] as junk, if budget remains.
    if (skipped < d && rec(i + 1, taken, skipped + 1, prevRow, hasDigit, blockFirst)) return true;
    // Take window[i] as the next mash char.
    const p = keyPos.get(window[i]!);
    if (!p) return false;
    if (blockFirst === null) {
      return rec(i + 1, taken + 1, skipped, prevRow, hasDigit, p);
    }
    const [c1, r1] = blockFirst;
    const [c2, r2] = p;
    if (r1 !== r2 || Math.abs(c2 - c1) !== 1) return false;
    if (prevRow !== -1 && r1 === prevRow) return false;
    return rec(i + 1, taken + 1, skipped, r1, hasDigit || r1 === 0, null);
  };
  return rec(0, 0, 0, -1, false, null);
}

/** R11-A: a two-key alternation with a digit/symbol affix is
 * still mashing ('1b1b1b9!', '1b1b1b12', '2b2b2b9!'). The whole-form
 * period-2 check misses these: stripEdges() eats the leading digit,
 * so the stripped form collapses to 5 chars ('b1b1b') and is exempt,
 * and the zigzag digitDir === 0 branch is whole-form-gated. Trimming
 * digit/symbol chars from each end and testing the >= 6-char core
 * for period 2 closes it. The trim is digits/symbols only, so a
 * strong password with an embedded alternation ('K7$1b1b1b9!',
 * 'K7$xyxyxy9!') cannot be trimmed to a period-2 core: the 'K7$'
 * prefix contains a letter and stops the trim, and the core itself
 * is not periodic. Guards fail the core test ('seeded', 'deferred',
 * 'excess', 'murmur', 'deeded' are not period-2).
 * R14 (R13-NEW-8): the trim has NO cap. R11 capped it at 3 chars
 * per end, and a 5-char affix ('1b1b1b9!!!!') stepped past it.
 * Any cap is steppable the same way, and no cap is needed: the
 * trim only strips digits/symbols, so the core is exactly the
 * password's letter content, and a 6+ char core that is a pure
 * two-key alternation is mashing however much digit/symbol
 * padding surrounds it. Every (start, end) pair is tried, not
 * just the maximal trim: a shorter trim can expose a periodic
 * core the maximal trim hides ('b1b1b11!' needs end 2, not 3). */
function isPeriodicWithShortAffix(s: string): boolean {
  const isEdgeChar = (c: string): boolean => /[0-9!@#$%^&*_\-+=~.]/.test(c);
  let maxStart = 0;
  while (maxStart < s.length && isEdgeChar(s[maxStart]!)) maxStart++;
  let maxEnd = 0;
  while (maxEnd < s.length && isEdgeChar(s[s.length - 1 - maxEnd]!)) maxEnd++;
  for (let start = 0; start <= maxStart; start++) {
    for (let end = 0; end <= maxEnd; end++) {
      if (start + end === 0) continue;
      const core = s.slice(start, s.length - end);
      if (core.length < 6) continue;
      if (isPeriodicWindow(core, 2)) return true;
    }
  }
  return false;
}

function hasKeyboardWalk(v: string): boolean {
  // Check both the password as typed and the edge/separator-stripped
  // form: stripEdges() can remove leading digits that are part of the
  // walk ('1qazxsw2' -> 'qazxsw'), so the raw form must be checked
  // too. Either form catching a walk rejects the password.
  const forms = [v.toLowerCase(), stripEdges(stripSeparators(v.toLowerCase()))];
  for (const s of forms) {
    // R10-F2: a two-key alternation ('1b1b1b', 'ababab') is mashing
    // only when it IS the password, not a 6-char run inside a longer
    // mixed password: 'K7$xyxyxy9!' contains the period-2 window
    // 'xyxyxy' but is strong, and the old any-window check flagged
    // it. The whole-form check still rejects '1b1b1b1b' and
    // '3k3k3k3k' (the form itself is the alternation) and
    // 'ababab12' (its stripped form is 'ababab'). Short stripped
    // forms (< 6) are exempt: no 6-window could flag them before,
    // so flagging them now would be a new rejection.
    if (s.length >= 6 && isPeriodicWindow(s, 2)) return true;
    // R11-A: digit-led alternation plus a short digit/symbol affix
    // ('1b1b1b9!', '1b1b1b12'); see isPeriodicWithShortAffix above.
    if (isPeriodicWithShortAffix(s)) return true;
    for (const row of KEYBOARD_ROWS) {
      const reversed = [...row].reverse().join('');
      for (const seq of [row, reversed]) {
        for (let len = 6; len <= seq.length; len++) {
          for (let i = 0; i + len <= seq.length; i++) {
            if (s.includes(seq.slice(i, i + len))) return true;
          }
        }
      }
    }
    // Any 6-character window of a longer column or zigzag walk is
    // itself a walk of the same kind (columns stay monotonic, row
    // runs only shrink, the zigzag alternation and digit steps
    // survive), so sliding 6-windows over the password catches
    // walks of any length. Both layouts are checked: a walk typed
    // on AZERTY reads as a walk only in the AZERTY map, and a
    // QWERTY walk only in the QWERTY map.
    for (let i = 0; i + 6 <= s.length; i++) {
      const window = s.slice(i, i + 6);
      // R10-F2: the old any-window period-2 check lived here and
      // flagged 'K7$xyxyxy9!' for its 'xyxyxy' window. Period 2 is
      // now checked whole-form above, without a keyboard condition:
      // period-3/4 repetitions stay gated on the keyboard columns
      // in isColumnWalk / singleColumnIsWalk ('murmur', 'tartar').
      for (const keyPos of [KEYBOARD_KEY_POS, AZERTY_KEY_POS]) {
        if (isColumnWalk(window, keyPos) || isZigzagWalk(window, keyPos, window.length === s.length)) return true;
        if (isShortWalkWindow(window, keyPos)) return true;
      }
    }
    // R10-NEW-B2: row-pair mash, checked on 8-windows (a 6-window
    // cannot hold four 2-key blocks).
    for (let i = 0; i + 8 <= s.length; i++) {
      const window8 = s.slice(i, i + 8);
      for (const keyPos of [KEYBOARD_KEY_POS, AZERTY_KEY_POS]) {
        if (isRowPairMash(window8, keyPos)) return true;
      }
    }
    // R13: row-pair mash with up to 4 junk chars inserted
    // ('qw12xer34', 'qw12xxer34', 'qw12xxxer34', 'qw12abcder34'):
    // a 9/10/11/12-window that becomes a mash when up to 4
    // interior chars are removed. Replaces the R12 single-junk-char
    // 9-window rule; R14 raises the cap 3 -> 4 (R13-NEW-5).
    for (let len = 9; len <= 12; len++) {
      for (let i = 0; i + len <= s.length; i++) {
        const window = s.slice(i, i + len);
        for (const keyPos of [KEYBOARD_KEY_POS, AZERTY_KEY_POS]) {
          if (isRowPairMashWithDeletions(window, keyPos)) return true;
        }
      }
    }
    // R10-F3: bridged column walk, checked on the whole form (it
    // spans 8+ keys and no 6-window holds both column runs).
    for (const keyPos of [KEYBOARD_KEY_POS, AZERTY_KEY_POS]) {
      if (isBridgedColumnWalk(s, keyPos)) return true;
    }
  }
  return false;
}

/** R14: per-character compatibility for the repetition matcher.
 *
 * A text character matches a word letter when it IS that letter,
 * when it is a leet character that folds to that letter ('1' ->
 * 'l'/'i', '2' -> 'z'/'s', '0' -> 'o', '3' -> 'e', '@' -> 'a',
 * '$' -> 's', '!' -> 'i', '4' -> 'a', '5' -> 's', '7' -> 't',
 * '8' -> 'b', '6' -> 'g'), or when it is any other non-letter
 * (separator, symbol, space, unmapped digit): a wildcard standing
 * for one letter. The word side is the same: each word character
 * becomes the set of letters it can stand for, or a wildcard when
 * it is a non-letter with no leet reading ('.' in an email local,
 * '9' in 'user99').
 *
 * This replaces the R13 global per-variant fold: '1' is 'l' or 'i'
 * PER POSITION, so '1etme1n' reads as 'letmein' ('1' as 'l' at
 * position 0, as 'i' at position 4) instead of matching neither
 * variant (R13-NEW-2, a regression against R12, where the exact
 * unit check folded each copy on its own).
 *
 * A match also needs CONSTRAINT: at least half its positions must
 * be constrained (a specific letter on both sides that agree). A
 * run of pure junk is not a word: 8 spaces do not count as a
 * second 'sunshine' (R13-NEW-7), and a single listed word padded
 * with spaces is still a single occurrence, not a repetition.
 *
 * One edit is allowed per occurrence for words of 5+ letters: one
 * substituted letter, one letter inserted into a copy
 * ('passxword'), or one letter dropped from a copy ('passwrd').
 * That closes inside-copy letter junk (R13-NEW-9) without opening
 * the rule to arbitrary typos: a 1-edit match is still >= 80% of
 * a 5-letter word. 4-letter words get no edit allowance: at 4
 * letters a 1-edit neighbourhood already holds common words
 * ('join' is 1 edit from 'john', 'like' from 'mike'), so the
 * allowance would reject passwords for resembling a neighbour,
 * not for repeating the word. */

/** One position of a word pattern: the letters it can stand for
 * (one or two characters: 'l' for a plain letter, 'li' for '1',
 * 'zs' for '2'), or null for a wildcard (any letter). A string,
 * not a Set: this matcher runs on every registration, and the
 * hot path must not allocate a Set per character. */
type WordSlot = string | null;

/** The letters a text character can stand for ('l' for a plain
 * letter, 'li' for '1', 'zs' for '2', 'o' for '0', ...), or null
 * for a wildcard (any non-letter with no leet reading). */
function textCharLetters(ch: string): string | null {
  if (ch >= 'a' && ch <= 'z') return ch;
  if (ch === '1') return 'li';
  if (ch === '2') return 'zs';
  return LEET_FOLD[ch] ?? null;
}

/** Fold the 'vv' -> 'w' digraph, leaving every other character
 * untouched. */
function foldVv(v: string): string {
  let out = '';
  for (let i = 0; i < v.length; i++) {
    if (v[i] === 'v' && v[i + 1] === 'v') {
      out += 'w';
      i++;
    } else {
      out += v[i]!;
    }
  }
  return out;
}

/** Build the match slots for a word (a listed common word or an
 * email local part). Returns null when the word is shorter than 4
 * letters or has no letters at all (digit-only words are covered
 * by hasSequentialRun / exact match instead, and a 1-3 letter word
 * occurring twice is meaningless noise, not a repeated password). */
function wordSlots(word: string): WordSlot[] | null {
  const w = foldVv(word.toLowerCase());
  if (w.length < 4 || !/[a-z]/.test(w)) return null;
  const slots: WordSlot[] = [];
  for (const ch of w) {
    if (ch >= 'a' && ch <= 'z') slots.push(ch);
    else if (ch === '1') slots.push('li');
    else if (ch === '2') slots.push('zs');
    else if (LEET_FOLD[ch]) slots.push(LEET_FOLD[ch]!);
    else slots.push(null);
  }
  return slots;
}

/** One attempted alignment of `slots` against `text` at `start`.
 * `skipText` is the slot index before which one text character is
 * skipped (a letter inserted into a copy); `skipSlot` is the slot
 * index skipped (a letter dropped from a copy). At most one of
 * them is set: the edit budget is 1. Returns the match (end
 * position, constrained count, substitutions used) or null when
 * the alignment needs more than `maxSubs` substitutions. A
 * substitution is a specific text letter against a specific slot
 * that does not contain it; wildcards on either side are free. */
function tryAlign(
  text: string,
  start: number,
  slots: WordSlot[],
  skipText: number | null,
  skipSlot: number | null,
  maxSubs: number,
): { end: number; constrained: number; subs: number } | null {
  const consumed = slots.length + (skipText !== null ? 1 : 0) - (skipSlot !== null ? 1 : 0);
  if (start + consumed > text.length) return null;
  let constrained = 0;
  let subs = 0;
  let ti = start;
  for (let k = 0; k < slots.length; k++) {
    if (k === skipSlot) continue;
    if (k === skipText) ti++;
    const letters = textCharLetters(text[ti]!);
    const slot = slots[k]!;
    if (letters === null || slot === null) {
      // Wildcard on either side: compatible, constrains nothing.
    } else {
      let hit = false;
      for (let q = 0; q < letters.length; q++) {
        if (slot.includes(letters[q]!)) {
          hit = true;
          break;
        }
      }
      if (hit) constrained++;
      else {
        subs++;
        if (subs > maxSubs) return null;
      }
    }
    ti++;
  }
  return { end: start + consumed, constrained, subs };
}

/** Best match of `slots` against `text` at `start`, or null.
 * Tries 0 edits first, then 1 edit (one substitution, one dropped
 * slot, one inserted text character), in that order: the cheapest
 * match is also the shortest, which leaves the most room for a
 * second occurrence. A match counts only when at least half its
 * positions are constrained (see the R14 header above); a
 * mostly-wildcard alignment is not a word. `maxEdits` is 1 for
 * words of 5+ letters, 0 otherwise. */
function matchPatternAt(
  text: string,
  start: number,
  slots: WordSlot[],
  maxEdits: number,
): { end: number; constrained: number; edits: number } | null {
  // Cheap gate: the first text character must be compatible with
  // slot 0 (plain, substitution, or insertion match) or slot 1 (a
  // match that drops the word's first letter). Anything else cannot
  // match here, whatever the edit budget, so most positions are
  // skipped after one set check instead of a full alignment.
  const first = textCharLetters(text[start]!);
  if (first !== null && slots[0] !== null && slots[1] !== null) {
    let ok = false;
    for (let q = 0; q < first.length; q++) {
      if (slots[0]!.includes(first[q]!) || slots[1]!.includes(first[q]!)) {
        ok = true;
        break;
      }
    }
    if (!ok) return null;
  }
  const minConstrained = Math.ceil(slots.length / 2);
  const accept = (
    m: { end: number; constrained: number; subs: number } | null,
    edits: number,
  ): { end: number; constrained: number; edits: number } | null => {
    if (!m || m.constrained < minConstrained) return null;
    return { end: m.end, constrained: m.constrained, edits };
  };
  // 0 edits.
  const exact = accept(tryAlign(text, start, slots, null, null, 0), 0);
  if (exact) return exact;
  if (maxEdits < 1) return null;
  // 1 substitution.
  const sub = accept(tryAlign(text, start, slots, null, null, 1), 1);
  if (sub) return sub;
  // 1 dropped slot (shortest first: leaves the most room).
  for (let k = 0; k < slots.length; k++) {
    const del = accept(tryAlign(text, start, slots, null, k, 0), 1);
    if (del) return del;
  }
  // 1 inserted text character (strictly inside the word: an
  // insertion at an edge is just leading/trailing junk, which the
  // scan finds on its own one position later).
  for (let k = 1; k < slots.length; k++) {
    const ins = accept(tryAlign(text, start, slots, k, null, 0), 1);
    if (ins) return ins;
  }
  return null;
}

/** Count non-overlapping occurrences of the word pattern in
 * `text`, allowing up to 1 edit per occurrence for words of 5+
 * letters (0 for 4-letter words). */
function countPatternOccurrences(text: string, slots: WordSlot[]): number {
  const maxEdits = slots.length >= 5 ? 1 : 0;
  let count = 0;
  let i = 0;
  while (i < text.length) {
    const m = matchPatternAt(text, i, slots, maxEdits);
    if (m) {
      count++;
      i = m.end;
    } else {
      i++;
    }
  }
  return count;
}

/** The three forms over which repetition and coverage are counted
 * (R14, R13-NEW-1): the password as typed (junk reads as a
 * wildcard standing for one letter), the separator-stripped form
 * ('pass-word' -> 'password': a separator INSIDE a copy is
 * inserted junk, not a letter, so the wildcard form alone shifts
 * the copy and misses it), and the letters-only form (every
 * non-letter that is not a leet character deleted, so a space or
 * symbol inside a copy cannot shift it either). 'vv' folds to 'w'
 * in all three forms. A word repeated on ANY form is repeated. */
function repetitionForms(lower: string): string[] {
  return [foldVv(lower), foldVv(stripSeparators(lower)), lettersOnlyForm(lower)];
}

/** The letters-only form of a lowercased password: every character
 * that is neither a letter nor a leet character is deleted. Leet
 * characters are kept as-is so the matcher still reads them
 * ('p@ssw0rd' keeps '@' and '0', which fold to 'a' and 'o'). */
function lettersOnlyForm(lower: string): string {
  const folded = foldVv(lower);
  let out = '';
  for (const ch of folded) {
    if ((ch >= 'a' && ch <= 'z') || ch === '1' || ch === '2' || LEET_FOLD[ch]) out += ch;
  }
  return out;
}

/** Most times `word` occurs in the password, over the three
 * repetition forms: the word is matched per character (leet
 * compatible, non-letters wildcarded), with up to 1 edit per
 * occurrence for words of 5+ letters. Returns 0 when the word is
 * shorter than 4 letters or has no letters at all (digit-only
 * words are covered by hasSequentialRun / exact match instead,
 * and a 1-3 letter word occurring twice is meaningless noise, not
 * a repeated password). Unlike R13, this does NOT skip words with
 * non-letters in them: a word character with no leet reading
 * ('.' in 'john.smith', '9' in 'user99') is a wildcard slot, so
 * dotted and digit email locals are counted too (R13-NEW-3). */
function repeatedWordCount(lower: string, word: string): number {
  const slots = wordSlots(word);
  if (!slots) return 0;
  let best = 0;
  for (const form of repetitionForms(lower)) {
    const count = countPatternOccurrences(form, slots);
    if (count > best) best = count;
  }
  return best;
}

/** R14 (R13-NEW-1, R13-NEW-2): true when a listed common word
 * appears 2+ times in the password, under per-character leet
 * compatibility with any junk (digits, symbols, separators, glue,
 * spaces, letter junk) between, around, or inside the copies.
 * This keeps the R13 general rule and closes the two regressions
 * it introduced against R12: the count now runs over the password
 * as typed, the separator-stripped form, and the letters-only
 * form, and '1'/'2' match per position instead of per variant.
 * Single occurrences are still allowed (a strong password that
 * merely contains a common word, 'M0nkeyBusiness!', still
 * passes): only repetition is weak. */
function hasRepeatedCommonWord(lower: string): boolean {
  for (const word of COMMON_PASSWORDS) {
    if (repeatedWordCount(lower, word) >= 2) return true;
  }
  return false;
}

/** The listed words as match slots, computed once: the coverage
 * scan below tries every word at every position, so rebuilding
 * the slots there would dominate its cost. Digit-only words are
 * excluded (wordSlots returns null for them): they are covered by
 * hasSequentialRun / exact match instead. */
const COMMON_WORD_SLOTS: Array<{ word: string; slots: WordSlot[] }> = [...COMMON_PASSWORDS]
  .map((word) => ({ word, slots: wordSlots(word) }))
  .filter((e): e is { word: string; slots: WordSlot[] } => e.slots !== null);

/** R14 (R13-NEW-4): true when distinct listed words cover at
 * least 80% of the password. The R13 brief claimed the repetition
 * rule rejected a word that "covers most of the string", but the
 * code only checked one word occurring 2+ times, so two DIFFERENT
 * listed words glued together passed ('passwordletmein',
 * 'welcomeadmin1', 'dragonmonkey1', 'sunshinesuperman'). This
 * clause implements the claim: a greedy match scan over the three
 * repetition forms, counting the characters covered by distinct
 * listed words with the same per-character matcher (so leet and
 * junk inside a word still read). At least 2 distinct words must
 * match and they must cover >= 80% of the form: a single listed
 * word with junk around it ('password99Xy!', 'M0nkeyBusiness!',
 * 'Sunshine!Rain42') is still a password by design, and ordinary
 * words that merely contain one listed word stay out. The 80%
 * threshold is the "most of the string" the brief meant:
 * 'welcomeadmin1' is 12/13 (92%), 'dragonmonkey1' 12/13,
 * 'passwordletmein' 15/15, 'sunshinesuperman' 16/16. The scan
 * runs twice, preferring the longest match at each position and
 * then the shortest: a longest match can swallow the first
 * letters of the next word ('passxwordletmein': 'password1' eats
 * the 'l' of 'letmein'), and a shortest match can stop short of
 * the word that matters ('adminadministrator': 'admin' alone is
 * not the whole word). Either pass reaching the threshold
 * rejects. Greedy is a heuristic, not an optimal cover: a form
 * whose best cover needs a middle-length choice at some position
 * can still slip through, and a cover just under 80%
 * ('adminXXXXXadministrator' at 78%) is accepted by design. */
function hasCommonWordCoverage(lower: string): boolean {
  for (const form of repetitionForms(lower)) {
    if (form.length === 0) continue;
    for (const preferLongest of [true, false]) {
      const seen = new Set<string>();
      let covered = 0;
      let i = 0;
      while (i < form.length) {
        let best: { end: number; word: string } | null = null;
        for (const { word, slots } of COMMON_WORD_SLOTS) {
          const maxEdits = slots.length >= 5 ? 1 : 0;
          const m = matchPatternAt(form, i, slots, maxEdits);
          if (!m) continue;
          const len = m.end - i;
          if (!best || (preferLongest ? len > best.end - i : len < best.end - i)) {
            best = { end: m.end, word };
          }
        }
        if (best) {
          seen.add(best.word);
          covered += best.end - i;
          i = best.end;
        } else {
          i++;
        }
      }
      if (seen.size >= 2 && covered / form.length >= 0.8) return true;
    }
  }
  return false;
}

/** True when the lowercased password is a listed common password
 * under normalization. Checks the password as typed, edge-stripped
 * ('letmein123' -> 'letmein', '1letmein' -> 'letmein'), and
 * separator-stripped ('let-mein' -> 'letmein'), each of those
 * leet-folded ('P@ssw0rd' -> 'password', 'p@ssw0rd1' -> 'password',
 * 'vv3lc0me' -> 'welcome'), '1' tried as both 'l' and 'i' and '2'
 * as both 'z' and 's', plus the digit-wildcard reading
 * ('passw8rd', 'pa22w0rd' -> 'password') and keyboard walks
 * ('qwertyuiop', 'asdfghjkl', '1qaz2wsx'). Only EXACT matches count
 * (after normalization), so a strong password that merely contains a
 * common word ('M0nkeyBusiness!') still passes; the fold can only
 * reject a password that normalizes to a listed word in full.
 * Repetition is the one exception to exact-match-only: a listed
 * word appearing 2+ times (hasRepeatedCommonWord, R13, per-character
 * in R14) is rejected no matter what junk sits between or around
 * the copies, and distinct listed words covering >= 80% of the
 * password are rejected too (hasCommonWordCoverage, R14).
 * Both exceptions still need the WORDS to be listed: repetition or
 * coverage of unlisted words ('HorseBattery99HorseBattery') passes. */
function isCommonPassword(lower: string): boolean {
  const bases = [lower, stripEdges(lower), stripSeparators(lower), stripEdges(stripSeparators(lower))];
  // R13 (replaces the R11-F4/R12 repeatedUnits rule): a listed
  // word repeated 2+ times, with any junk, is still that word.
  if (hasRepeatedCommonWord(lower)) return true;
  // R14 (R13-NEW-4): distinct listed words covering most of the
  // password are still those words, glued together.
  if (hasCommonWordCoverage(lower)) return true;
  const candidates = [...bases];
  for (const base of candidates) {
    if (COMMON_PASSWORDS.has(base)) return true;
    for (const one of ['l', 'i'] as const) {
      for (const two of ['z', 's'] as const) {
        const folded = leetFold(base, one, two);
        if (COMMON_PASSWORDS.has(folded)) return true;
        if (COMMON_PASSWORDS.has(stripEdges(folded))) return true;
      }
    }
    if (wildcardMatchesCommon(foldNonDigits(base))) return true;
  }
  if (hasKeyboardWalk(lower)) return true;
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
    // R14 (R13-NEW-3, R13-NEW-10): the email local part repeated
    // with any junk ('sohailtestsohailtest',
    // 'sohailtestsohailtestsohailtest', 'sohailtest1sohailtest1',
    // 'sohailtest-sohailtest', 'john.smith1john.smith1',
    // 'user99!user99!') is still the local part, repeated: the
    // local's non-letters are wildcards and its letters-only form
    // is counted too (repeatedLocalCount). And a single occurrence
    // is rejected when the password normalizes to the local part
    // ('sohailtest7!' with local 'sohailtest'), the same rule the
    // listed-word path applies ('Password1!' normalizes to
    // 'password1'): the exact whole-form check below is that
    // normalization, and it stays for short locals (< 4 letters),
    // which the count rule ignores. A single local part plus
    // unrelated junk ('sohailtest99Xy!') still passes.
    if (local && normalizesToWord(lower, local)) return false;
    if (local && repeatedLocalCount(lower, local) >= 2) return false;
  }
  if (hasSequentialRun(v)) return false;
  return true;
}

// ---------------------------------------------------------------- sessions

export async function createSession(humanId: string): Promise<{ id: string; token: string; csrfToken: string }> {
  const token = crypto.randomBytes(32).toString('hex');
  const csrfToken = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  // NEW-R10-F5 (round 10): return the session row id as well as the
  // token, so a caller that discovers the client disconnected just
  // after minting (register route abort guard) can delete the row
  // via deleteSession(). Additive only: existing callers use
  // .token/.csrfToken and are unaffected.
  const sessionId = newId('sess_');
  await dbRun(
    'INSERT INTO sessions (id, human_id, token_hash, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [sessionId, humanId, hashApiKey(token), csrfToken, now + SESSION_TTL_MS, now],
  );
  return { id: sessionId, token, csrfToken };
}

/** Resolve the session cookie to its human, or null. Expired sessions
 * are deleted lazily and treated as logged out. */
export async function getHumanSession(req: Request): Promise<HumanSession | null> {
  return getHumanSessionByCookie(req.headers.get('cookie'));
}

/** Same lookup, from a raw Cookie header value (server components read
 * cookies via next/headers, not from a Request). */
export async function getHumanSessionByCookie(cookieHeader: string | null): Promise<HumanSession | null> {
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

/** NEW-R11-B10 (round 11, Group B): return the deleted-row count so
 * abort-cleanup callers can log "session deleted" only when a row was
 * actually deleted (round 10 logged it unconditionally, even when the
 * delete threw). 1 = the row was deleted, 0 = no such row (already
 * gone, never throws), -1 = backend could not report a count (Neon
 * rowCount unknown, see dbRun). Deletes by id, never by token. */
export async function deleteSession(sessionId: string): Promise<number> {
  const { changes } = await dbRun('DELETE FROM sessions WHERE id = ?', [sessionId]);
  return changes;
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

/** A `next` redirect target is safe only if it is a same-origin
 * relative path. Anything else falls back to '/'.
 *
 * R15: the old check (starts with '/' and not '//') accepted
 * '/\evil.example': browsers normalize the backslash to a slash
 * when following a redirect, turning it into the protocol-relative
 * URL //evil.example (Claude and GPT round-15, live-confirmed).
 * The check rejects backslashes and control characters outright,
 * requires a single leading slash, and verifies the result by
 * parsing it against a fixed same-origin base: anything that does
 * not resolve to a path on this origin is rejected. The returned
 * value is the parsed pathname + search + hash, so '/a/./b' and
 * '/a/../b' come back normalized to their same-origin form.
 *
 * R15 cycle 2 (Claude N2): that was not enough. Dot-segment
 * normalization can still produce a protocol-relative pathname:
 * '/.//evil.example', '/..//evil.example', '/%2e//evil.example'
 * and '/a/..//evil.example' all parse same-origin but normalize to
 * pathname '//evil.example', which a browser follows to the
 * attacker host. Cycle 1 claimed safeNext was hardened and
 * live-proved; the claim covered only the backslash family. A
 * parsed pathname starting with '//' is now rejected outright. */
export function safeNext(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '/';
  if (/[\\\x00-\x1f\x7f]/.test(raw)) return '/';
  if (!/^\/(?![/\\])/.test(raw)) return '/';
  let url: URL;
  try {
    url = new URL(raw, 'https://heymuse.local');
  } catch {
    return '/';
  }
  if (url.origin !== 'https://heymuse.local') return '/';
  if (url.pathname.startsWith('//')) return '/';
  return url.pathname + url.search + url.hash;
}

/** For browser form posts, a failure redirects back to /login with an
 * error code the login page renders, instead of showing raw JSON. */
export function formErrorRedirect(next: string, error: string): Response {
  const url = `/login?error=${encodeURIComponent(error)}&next=${encodeURIComponent(next)}`;
  return new Response(null, { status: 303, headers: { Location: url } });
}
