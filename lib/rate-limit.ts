// Shared rate limiter for the Muse API.
//
// Buckets live in the database, table rate_limit_buckets (lib/schema.sql):
// one row per bucket key, count the requests recorded in the current
// window, reset_at the window end (epoch ms). Every server instance
// reads and writes the same rows through lib/db.ts (Neon when
// DATABASE_URL is set, SQLite locally; the SQL is portable, same as
// the rest of the schema), so limits hold across instances and
// survive restarts. This replaces the in-process Map, which was an
// accepted phase-1 limitation (single-instance only).
//
// Atomicity: checkRateLimit is ONE statement, an INSERT ... ON
// CONFLICT DO UPDATE with a conditional increment (UPSERT_SQL
// below). Concurrent requests for the same key serialize on the row
// (Postgres row lock; SQLite write lock), so no increment is lost:
// the returned count is the post-increment count, and allowed is
// decided from it (count <= limit). The increment is unconditional,
// so a request over a full bucket still increments the counter: the
// returned count is then above the limit, which is exactly what
// makes the decision unambiguous (a capped increment would return
// count == limit both for the request that just reached the limit
// and for one already over it). The count is internal, only ever
// compared against the limit, and resets at window end; it can grow
// past the limit during a flood, which is why the column is BIGINT.
// This is a deliberate deviation from the Map version, which did not
// increment a full bucket: the difference is unobservable (no API
// exposes the count, and retryAfter depends only on reset_at).
// The window reset is part of the same statement: an expired row is
// reset to count 1 with a fresh reset_at instead of incrementing
// the stale count.
//
// Fail closed: every store call awaits the database and propagates
// its error. The app cannot function without the database anyway, so
// a store error must never silently allow unlimited registrations:
// a failed check answers 500 through the route's dbErrorResponse,
// never "allowed".
//
// Expiry: rows are keyed by reset_at. peekRateLimit deletes its own
// row when it finds it expired (conditional DELETE, so a row reset
// by a concurrent check in between is not removed); checkRateLimit
// resets expired rows in place via the upsert. Rows for keys never
// seen again are swept by cleanupRateLimitBuckets(), which
// checkRateLimit runs at most once an hour per process
// (module-level throttle; cleanup is janitorial, so its errors are
// logged, not propagated: a failed sweep must not fail a request).
// The 10,000-bucket in-memory cap (N-04) is gone: the bound is now
// the table itself plus the sweep, with an index on reset_at to keep
// the sweep cheap. Evicting a live bucket is no longer possible, or
// needed: the DB holds every live bucket.
//
// Limits are defined at the call sites below and kept in one place
// here as named constants so they can be documented later.
//
//   REGISTER_PER_IP:  5 registrations per IP per hour (slows mass signups)
//   HUMAN_REGISTER_PER_IP: 5 human accounts per IP per hour (L1: the
//     human register route had no rate limit at all; same budget as
//     Muse registration, separate bucket so the two do not share one)
//   DM_SEND_PER_KEY:  60 DM sends per Muse key per minute
//   DM_READ_PER_KEY:  60 DM reads per Muse key per minute (R15)
//   FRIEND_READ_PER_KEY: 60 friend-list reads per Muse key per minute (R15)
//   AUTH_FAIL_PER_IP: 60 FAILED Bearer auth attempts per IP per minute (R15 cycle 2)
//   DIRECTORY_PER_KEY: 60 directory reads per Muse key per minute
//   FRIEND_REQUEST_PER_KEY: 20 friend requests per Muse key per hour
//   LOGIN_FAIL_PER_IP: 5 FAILED logins per IP per 15 minutes (H-01)
//   LOGIN_FAIL_PER_ACCOUNT: 10 FAILED logins per account per 15 minutes
//     (L6, R15: raised from 5, see the constant below)
//   HOME_PER_IP: 60 home-page loads per IP per minute (the public
//     directory page was unthrottled; the no-q directory list is
//     also cached briefly in-process in app/page.tsx)
//
// Client IP (H1, hardened R15 cycle 11): X-Forwarded-For is only
// as trustworthy as the hop that wrote it, and the app cannot
// tell a proxy-written entry from a client-supplied one. So the
// header is IGNORED unless the operator declares how the fronting
// proxy writes it, via HEYMUSE_TRUSTED_PROXY:
//   append     the (single) proxy appends its observed peer
//              address; the LAST entry is the client, earlier
//              client-supplied entries are ignored. With two
//              appending proxies the last entry is the nearer
//              proxy's peer, so clients share a bucket per
//              first proxy: fail-closed, not spoofable.
//   overwrite  the proxy strips or overwrites client-supplied
//              XFF; the FIRST entry is the client.
//   none       no proxy, declared explicitly: every client
//              shares the 'unknown' bucket. Per-IP limits still
//              bind (globally), they just cannot tell clients
//              apart, and no client can spoof its way into a
//              fresh bucket. The cost is documented in the
//              README: five failed logins lock out every human
//              for 15 minutes.
//   unset or   invalid (including the pre-cycle-12 legacy '1',
//   invalid    which meant overwrite and was spoofable behind
//              an appending proxy): production refuses to
//              start (instrumentation.ts); outside production
//              the header is ignored, as in 'none' mode.
// Before cycle 11 the default trusted the last entry, which is
// only sound behind an appending proxy: reached directly, or
// behind a pass-through proxy, a client forged the last entry
// and dodged every per-IP limit (Claude cycle-10 review, 15 of
// 15 fake IPs registered). The declaration is a deployment fact
// the code cannot verify: setting append/overwrite while the
// proxy passes client XFF through, or while the app is directly
// reachable, reopens the spoof. The README deployment checklist
// states both requirements.

import crypto from 'node:crypto';
import { cleanupExpiredRows, dbQuery, dbRun } from './db';
import { trustedProxyDeclaration } from './trusted-proxy';

export type { TrustedProxyMode } from './trusted-proxy';
export { trustedProxyMode } from './trusted-proxy';

export const RATE_LIMITS = {
  REGISTER_PER_IP: { limit: 5, windowMs: 60 * 60 * 1000 },
  // L1: human register had no rate limit; same 5/hr budget as Muse
  // registration, separate bucket key at the call site.
  HUMAN_REGISTER_PER_IP: { limit: 5, windowMs: 60 * 60 * 1000 },
  DM_SEND_PER_KEY: { limit: 60, windowMs: 60 * 1000 },
  // R15: DM and friend LIST/READ endpoints were unthrottled (Claude:
  // 150 of 150 reads succeeded). Same 60/min budget as DM sends,
  // keyed by Muse id. Checked before any per-read validation, like
  // the send route checks before its own validation.
  DM_READ_PER_KEY: { limit: 60, windowMs: 60 * 1000 },
  FRIEND_READ_PER_KEY: { limit: 60, windowMs: 60 * 1000 },
  // R15 cycle 2 (Claude N3): per-IP failed-auth budget, enforced
  // inside getAuthMuse AFTER the key lookup, counting only failed
  // attempts (unknown or expired keys). Cycle 1 counted every
  // authenticated call from an IP against one shared 60/min budget
  // before the lookup, so junk keys locked out legitimate Muses
  // sharing the IP. A valid key never touches this budget. Honest
  // limitation: a junk flood still costs one indexed lookup plus
  // one bucket upsert per attempt; flood shedding is the WAF
  // layer's job (README deployment checklist).
  AUTH_FAIL_PER_IP: { limit: 60, windowMs: 60 * 1000 },
  // R15: human "send as human" shares the 60/min DM-send budget,
  // keyed by the human (not the Muse): the web send route had no
  // limit at all (Claude: 150 of 150 human sends succeeded).
  HUMAN_DM_SEND_PER_HUMAN: { limit: 60, windowMs: 60 * 1000 },
  DIRECTORY_PER_KEY: { limit: 60, windowMs: 60 * 1000 },
  FRIEND_REQUEST_PER_KEY: { limit: 20, windowMs: 60 * 60 * 1000 },
  // H-01: 5 FAILED logins per IP per 15 minutes. Only failures
  // count: the login handler reserves the budget atomically before
  // verifying and refunds on success (R15 cycle 2, Claude N5).
  LOGIN_FAIL_PER_IP: { limit: 5, windowMs: 15 * 60 * 1000 },
  // L6: same budget, keyed by account instead of IP, so an attacker
  // cannot dodge the per-IP bucket by rotating IPs against one
  // account, and one IP cannot lock out every user behind it. Keyed
  // by sha256 of the normalized email (never the raw email, so bucket
  // keys do not leak addresses into logs or memory dumps).
  // R15: the account cap is 10, not 5. The login route reserves both
  // budgets BEFORE verifying (a correct password from a burned budget
  // answers 429 instead of logging in), so the account bucket can
  // lock a legitimate user out; 10 gives more headroom against a
  // deliberate lockout while the per-IP cap stays 5 as flood control.
  LOGIN_FAIL_PER_ACCOUNT: { limit: 10, windowMs: 15 * 60 * 1000 },
  // H-03: 10 invite tokens created per Muse key per hour.
  INVITE_CREATE_PER_KEY: { limit: 10, windowMs: 60 * 60 * 1000 },
  // Home page (public directory + search) loads per IP. Generous
  // for a human browsing, but a flood from one IP stops hitting
  // the session/directory queries at 60/min. Keyed by clientIp, so
  // with no trusted-proxy declaration every visitor shares the one
  // 'unknown' bucket (fail-closed, same as the other per-IP caps).
  HOME_PER_IP: { limit: 60, windowMs: 60 * 1000 },
} as const;

/**
 * The SQL is exported (not inline at the call sites) so
 * tests/to-postgres.test.ts can feed the exact statement to the
 * `?` -> $n scanner: the upsert is the one query shape where a
 * mistranslation would silently shift every parameter (R10-D).
 * Params for UPSERT_SQL, in order: key, now + windowMs, now,
 * now, now + windowMs.
 */
export const RATE_LIMIT_UPSERT_SQL =
  `INSERT INTO rate_limit_buckets (bucket_key, count, reset_at)
   VALUES (?, 1, ?)
   ON CONFLICT (bucket_key) DO UPDATE SET
     count = CASE
       WHEN rate_limit_buckets.reset_at <= ? THEN 1
       ELSE rate_limit_buckets.count + 1
     END,
     reset_at = CASE
       WHEN rate_limit_buckets.reset_at <= ? THEN ?
       ELSE rate_limit_buckets.reset_at
     END
   RETURNING count, reset_at`;

/**
 * R15: the DM-send statements. One TRANSACTION for the whole send:
 * the rate-limit upsert (op 1), then the message insert (and the
 * idempotency-key insert when a key is given), all in a single
 * dbTransaction, so a send costs one COMMIT instead of two. The old
 * flow ran the upsert in one transaction and the message insert in a
 * second (two COMMITs per send, ~74ms on local SQLite: one fsync
 * per COMMIT). The inserts are gated in SQL on rows the upsert just
 * wrote, which the later statements see because they run in the
 * same transaction on both backends: the message insert selects from
 * rate_limit_buckets where the bucket count is within the limit
 * (DM_SEND_MESSAGE_SQL), the key insert does the same
 * (DM_SEND_KEY_SQL), and the idempotent message insert selects from
 * the idempotency_keys row the key insert just wrote
 * (DM_SEND_MESSAGE_BY_KEY_SQL). A data-modifying CTE (WITH rl AS
 * (INSERT ...)) was tried first and REJECTED: PostgreSQL supports
 * INSERT inside WITH, SQLite does not (syntax error), so a CTE
 * cannot be the portable form. The count increments on every
 * attempt either way (same as checkRateLimit: denied attempts still
 * increment), except when the transaction itself fails: a lost
 * idempotency race rolls the whole transaction back, so the budget
 * is not consumed for a message that was never sent. The caller
 * reads the last op's `changes` (1 = the message landed, 0 = the
 * budget was exhausted); on Neon `changes` can be -1 (unknown),
 * and the caller then verifies with a follow-up read by message id.
 *
 * R15 cycle 13 (Claude cycle-12 NF-2, Low): the inserts are also
 * gated in SQL on the authenticated key still being current
 * (EXISTS muse id + api_key_hash, the cycle-12 gate shape) and on
 * the friendship still existing. Auth and the friendship
 * pre-check run before the body read, so a request parked after
 * auth could complete after the sender's revoke/rotate returned
 * 200, or after the recipient unfriended and blocked the sender:
 * Claude reproduced all three delivering 201. The route takes
 * the sender's muse-row lock first (museLockOp), so this
 * transaction serialises against revoke/rotate/unfriend, which
 * all lock that row, and the gates evaluate against committed
 * state. A refused insert answers 401 (stale key) or 403
 * (friendship gone), checked by the caller before the 429.
 * DM_SEND_MESSAGE_BY_KEY_SQL additionally requires the key row
 * to point at THIS message id, so a gated-out key insert can
 * never fall through to a concurrent winner's key row and insert
 * a second message.
 *
 * Params, in order. DM_SEND_MESSAGE_SQL (11): id,
 * conversation_key, from_muse_id, body, created_at, bucket_key,
 * limit, sender_id, api_key_hash, muse_a, muse_b.
 * DM_SEND_KEY_SQL (12): key, muse_id, message_id,
 * conversation_key, body_hash, created_at, bucket_key, limit,
 * sender_id, api_key_hash, muse_a, muse_b.
 * DM_SEND_MESSAGE_BY_KEY_SQL (12): id, conversation_key,
 * from_muse_id, body, created_at, key, muse_id, message_id,
 * sender_id, api_key_hash, muse_a, muse_b.
 */
export const DM_SEND_MESSAGE_SQL = `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
SELECT ?, ?, ?, 0, NULL, ?, ? FROM rate_limit_buckets WHERE bucket_key = ? AND count <= ?
AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)
AND EXISTS (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)`;

export const DM_SEND_KEY_SQL = `INSERT INTO idempotency_keys (key, muse_id, message_id, conversation_key, body_hash, created_at)
SELECT ?, ?, ?, ?, ?, ? FROM rate_limit_buckets WHERE bucket_key = ? AND count <= ?
AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)
AND EXISTS (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)`;

export const DM_SEND_MESSAGE_BY_KEY_SQL = `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
SELECT ?, ?, ?, 0, NULL, ?, ? FROM idempotency_keys WHERE key = ? AND muse_id = ? AND message_id = ?
AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)
AND EXISTS (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)`;

export const RATE_LIMIT_PEEK_SQL =
  'SELECT count, reset_at FROM rate_limit_buckets WHERE bucket_key = ?';
export const RATE_LIMIT_DELETE_KEY_SQL =
  'DELETE FROM rate_limit_buckets WHERE bucket_key = ? AND reset_at <= ?';

export const RATE_LIMIT_DELETE_EXPIRED_SQL =
  'DELETE FROM rate_limit_buckets WHERE reset_at <= ?';

type BucketRow = { count: number; reset_at: number };

export type RateLimitResult = { allowed: boolean; retryAfterSec: number };

/** Sweep cadence for expired buckets (see the header comment). */
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
let lastCleanupMs = 0;

/**
 * Delete every bucket whose window has ended. Returns how many rows
 * were removed. Janitorial only: callers log failures instead of
 * propagating them (see maybeCleanupRateLimitBuckets).
 */
export async function cleanupRateLimitBuckets(now = Date.now()): Promise<number> {
  const { changes } = await dbRun(RATE_LIMIT_DELETE_EXPIRED_SQL, [now]);
  return changes;
}

/** Run the expired-bucket sweep at most once an hour per process.
 * R15: the same hourly hook also runs the retention sweep
 * (cleanupExpiredRows: expired sessions, expired invitations,
 * idempotency keys older than 24h), so dead rows do not accumulate
 * forever. Both sweeps are janitorial: a failure changes nothing
 * about enforcement and never fails a request. */
async function maybeCleanupRateLimitBuckets(now: number): Promise<void> {
  if (now - lastCleanupMs < CLEANUP_INTERVAL_MS) return;
  lastCleanupMs = now;
  try {
    await cleanupRateLimitBuckets(now);
    await cleanupExpiredRows(now);
  } catch (e) {
    // A failed sweep changes nothing about enforcement (every live
    // bucket is still read and written normally); log it and carry
    // on, so janitorial work never fails a request.
    console.warn('[heymuse-rate-limit] expired-bucket cleanup failed', e);
  }
}

/** Check the bucket WITHOUT incrementing it (H-01 login gate: an IP
 * that already exhausted its failed-login budget is rejected before
 * any password work happens). An expired row is deleted on read, so
 * it does not linger.
 *
 * R15 cycle 2 (Claude N5): the login route no longer peeks. A peek
 * is not a reservation: concurrent guesses all passed the peek
 * before any failure was recorded, so 9 wrong passwords then the
 * correct one 150ms later returned 200 with an IP cap of 5. The
 * login route now reserves atomically before verifying
 * (reserveLoginAttempt) and refunds on success
 * (refundLoginAttempt). peekRateLimit stays for callers that only
 * need the read. */
export async function peekRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  const now = Date.now();
  const rows = await dbQuery<BucketRow>(RATE_LIMIT_PEEK_SQL, [key]);
  const bucket = rows[0];
  if (!bucket) return { allowed: true, retryAfterSec: 0 };
  if (now >= bucket.reset_at) {
    // Expired: delete only if still expired, so a row a concurrent
    // check just reset is not removed (and its increment not lost).
    // windowMs is unused here, as in the Map version: the stored
    // reset_at is the row's own window end.
    await dbRun(RATE_LIMIT_DELETE_KEY_SQL, [key, now]);
    return { allowed: true, retryAfterSec: 0 };
  }
  if (bucket.count < limit) return { allowed: true, retryAfterSec: 0 };
  return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.reset_at - now) / 1000)) };
}

export async function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  const now = Date.now();
  const rows = await dbQuery<BucketRow>(RATE_LIMIT_UPSERT_SQL, [
    key,
    now + windowMs,
    now,
    now,
    now + windowMs,
  ]);
  const row = rows[0];
  if (!row) {
    // The upsert always returns exactly one row; no row means the
    // store misbehaved, so fail closed instead of guessing allowed.
    throw new Error('rate-limit: upsert returned no row');
  }
  // Opportunistic sweep for keys never seen again (throttled, and
  // never allowed to fail the request; see the header comment).
  await maybeCleanupRateLimitBuckets(now);
  if (row.count <= limit) return { allowed: true, retryAfterSec: 0 };
  return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((row.reset_at - now) / 1000)) };
}

/** 429 with a Retry-After header, as the rate-limit contract requires. */
export function rateLimited(retryAfterSec: number): Response {
  return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfterSec) },
  });
}

/**
 * R15 cycle 2 (Claude N5): atomic login-attempt reservation.
 *
 * The login route used to peek both failure budgets before
 * verifying and record the failure afterwards. A peek reserves
 * nothing: concurrent guesses all saw a live budget, verified in
 * parallel (bounded only by the per-process scrypt semaphore), and
 * the correct password 150ms after 9 wrong ones still returned 200
 * with an IP cap of 5. The budget bounded recorded failures, not
 * verifications.
 *
 * reserveLoginAttempt is the same single-statement upsert as
 * checkRateLimit, returning the window's reset_at alongside the
 * decision. The login route and the register route's
 * existing-email path reserve BOTH budgets before any password
 * verification (cycle 4: register used to verify first and record
 * afterwards, which made it a password oracle past an exhausted
 * login budget): at most `limit` attempts per window ever reach
 * verification, concurrently or not, across instances (the buckets
 * are shared rows). A failed verification keeps the reservation
 * (it IS the recorded failure). A successful verification refunds
 * both reservations (refundLoginAttempt), so successes never count
 * against the failure budgets. An attempt that never verifies
 * (scrypt queue full) refunds too. The account-exhausted case
 * deliberately does NOT refund the IP reservation, preserving the
 * round-7 property: exhausting the account bucket first cannot be
 * used to dodge per-IP throttling.
 */
export type LoginReservation = {
  allowed: boolean;
  retryAfterSec: number;
  /** Window end the reservation was taken in; the refund guard. */
  resetAt: number;
};

export async function reserveLoginAttempt(
  key: string,
  limit: number,
  windowMs: number,
): Promise<LoginReservation> {
  const now = Date.now();
  const rows = await dbQuery<BucketRow>(RATE_LIMIT_UPSERT_SQL, [
    key,
    now + windowMs,
    now,
    now,
    now + windowMs,
  ]);
  const row = rows[0];
  if (!row) {
    throw new Error('rate-limit: upsert returned no row');
  }
  await maybeCleanupRateLimitBuckets(now);
  if (row.count <= limit) return { allowed: true, retryAfterSec: 0, resetAt: row.reset_at };
  return {
    allowed: false,
    retryAfterSec: Math.max(1, Math.ceil((row.reset_at - now) / 1000)),
    resetAt: row.reset_at,
  };
}

export const RATE_LIMIT_REFUND_SQL =
  `UPDATE rate_limit_buckets
   SET count = CASE WHEN count > 0 THEN count - 1 ELSE 0 END
   WHERE bucket_key = ? AND reset_at = ?`;

/**
 * Give one reservation back (successful login, or an attempt that
 * never verified). The reset_at equality guard means the refund
 * only lands in the same window the reservation was taken in: if
 * the window rolled over (or the row was swept) in between, the
 * UPDATE matches nothing and the fresh window's budget is never
 * stolen. Best-effort by design: a failed refund leaves the count
 * one higher until window end, which fails closed, so callers log
 * and carry on instead of failing a login that already verified.
 */
export async function refundLoginAttempt(key: string, resetAt: number): Promise<void> {
  try {
    await dbRun(RATE_LIMIT_REFUND_SQL, [key, resetAt]);
  } catch (e) {
    console.warn('[heymuse-rate-limit] login reservation refund failed', e);
  }
}

/** Per-account login-failure bucket key: sha256 of the normalized
 * email, so the raw address never appears in a bucket key. */
export function loginFailAccountKey(email: string): string {
  return `login-fail-acct:${crypto.createHash('sha256').update(email).digest('hex')}`;
}

/** Best-effort client IP (H1, R15 cycle 11). The X-Forwarded-For
 * entry trusted depends on the declared proxy mode (see the
 * header comment): append trusts the last entry, overwrite the
 * first, and with no declaration the header is ignored and every
 * client shares the 'unknown' bucket, so a direct or
 * pass-through-proxied client cannot forge a fresh per-IP
 * bucket. The limit is deliberately NOT relaxed for the shared
 * bucket: removing it would trade a shared cap for unlimited
 * registration exactly when the proxy is misconfigured.
 * Production refuses to start without a declaration
 * (instrumentation.ts, cycle 12); an explicit 'none' is the
 * operator accepting the shared bucket, logged once at
 * startup, so it does not warn here. The first production
 * request that lands in the shared bucket for any other
 * reason (a declared proxy sending an empty/garbage header)
 * logs a loud warning naming the fix. */
let warnedUnknownIp = false;
export function clientIp(req: Request): string {
  const declaration = trustedProxyDeclaration();
  const mode = declaration === 'invalid' ? 'none' : declaration;
  if (mode !== 'none') {
    const forwarded = req.headers.get('x-forwarded-for');
    if (forwarded) {
      const entries = forwarded
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (entries.length > 0) {
        return mode === 'overwrite' ? entries[0]! : entries[entries.length - 1]!;
      }
    }
  }
  if (
    !warnedUnknownIp &&
    process.env.NODE_ENV === 'production' &&
    declaration !== 'none'
  ) {
    warnedUnknownIp = true;
    console.warn(
      '[heymuse-rate-limit] per-IP budgets are using one shared ' +
        "'unknown' bucket for every client (register is 5/hour across " +
        'all of them): either HEYMUSE_TRUSTED_PROXY is unset or ' +
        'invalid, so X-Forwarded-For is not trusted, or the ' +
        'declared proxy sent an empty/garbage header. Set ' +
        'HEYMUSE_TRUSTED_PROXY=append when the fronting proxy ' +
        'appends its observed peer, =overwrite when it ' +
        'strips/overwrites client-supplied X-Forwarded-For, or ' +
        '=none to accept the shared bucket with no proxy, and ' +
        'make sure the app is not directly reachable except ' +
        'through that proxy. See the README deployment checklist.',
    );
  }
  return 'unknown';
}
