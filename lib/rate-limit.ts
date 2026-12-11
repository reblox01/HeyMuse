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
//
// Client IP (H1): X-Forwarded-For is only as trustworthy as the hop
// that appended the last entry. By default (HEYMUSE_TRUSTED_PROXY
// unset) clientIp() returns the LAST XFF entry, the peer address the
// server's own fronting hop appended; client-supplied earlier entries
// are ignored, so a spoofed first entry cannot dodge the per-IP
// limits. Set HEYMUSE_TRUSTED_PROXY=1 only when the deployment
// guarantees the proxy strips/forges XFF, in which case the FIRST
// entry (the original client) is used. With no XFF header at all the
// result is 'unknown'.

import crypto from 'node:crypto';
import { cleanupExpiredRows, dbQuery, dbRun } from './db';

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
 * Params, in order. DM_SEND_MESSAGE_SQL (7): id, conversation_key,
 * from_muse_id, body, created_at, bucket_key, limit.
 * DM_SEND_KEY_SQL (8): key, muse_id, message_id, conversation_key,
 * body_hash, created_at, bucket_key, limit.
 * DM_SEND_MESSAGE_BY_KEY_SQL (7): id, conversation_key,
 * from_muse_id, body, created_at, key, muse_id.
 */
export const DM_SEND_MESSAGE_SQL = `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
SELECT ?, ?, ?, 0, NULL, ?, ? FROM rate_limit_buckets WHERE bucket_key = ? AND count <= ?`;

export const DM_SEND_KEY_SQL = `INSERT INTO idempotency_keys (key, muse_id, message_id, conversation_key, body_hash, created_at)
SELECT ?, ?, ?, ?, ?, ? FROM rate_limit_buckets WHERE bucket_key = ? AND count <= ?`;

export const DM_SEND_MESSAGE_BY_KEY_SQL = `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
SELECT ?, ?, ?, 0, NULL, ?, ? FROM idempotency_keys WHERE key = ? AND muse_id = ?`;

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
 * decision. The login route reserves BOTH budgets before any
 * password work: at most `limit` attempts per window ever reach
 * verification, concurrently or not, across instances (the buckets
 * are shared rows). A failed verification keeps the reservation
 * (it IS the recorded failure; recordLoginFailure is no longer
 * called on the login path). A successful verification refunds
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

/** Record one failed login in the per-IP bucket and, when the email
 * parsed, in the per-account bucket too. Returns the first exhausted
 * bucket (if any) so the caller can answer 429.
 *
 * R15 cycle 2 (Claude N5): the login route no longer calls this. It
 * reserves both budgets atomically before verifying
 * (reserveLoginAttempt) and refunds on success, because recording
 * after the fact let concurrent guesses all verify before any
 * failure landed. The remaining caller is the register route's
 * existing-email path (S-02, round 6: a wrong-password
 * re-registration consumes a scrypt slot, so it must also charge
 * the login failure budget; the register caller ignores the return
 * and still answers its normal 201, so a 429 here never leaks
 * existence). Callers must only call this AFTER a failed
 * verification, never before.
 *
 * Round 7: the old code returned early when the account bucket was
 * exhausted, before recording the IP failure, so per-IP throttling
 * could be bypassed by first exhausting the account bucket (5
 * failures against one account, e.g. from rotating IPs) and then
 * failing from a single IP without ever consuming that IP's budget.
 * The IP failure is now recorded whenever the IP bucket has budget,
 * regardless of the account bucket. The IP-exhausted early return
 * is kept deliberately: it protects the account budget from a
 * burned IP, and the per-IP bucket is the flood control, so it is
 * the one that must never be evadable.
 *
 * Shared-store note (round 15): the old peek-then-record was one
 * synchronous block because the buckets were an in-process Map, and
 * the old comment warned that moving to an async backend would
 * bring back the R5-item-5 race (peek succeeds, then a concurrent
 * request fills the bucket before the record). The race is gone by
 * construction now: the peek and the record collapsed into the
 * single atomic upsert in checkRateLimit, which returns the
 * post-increment count, so the allow/deny decision is made by the
 * statement itself. So "peek IP, record IP" is one statement, and
 * "peek account, record account" is one statement, and the
 * observable behavior is identical to the old sequence in every
 * starting state: IP full returns the IP result without consulting
 * the account bucket; IP with budget records the IP failure even
 * when the account bucket is exhausted, and returns the account
 * result; both with budget records both and returns the IP result.
 * (One deliberate deviation, documented in the header comment: the
 * upsert increments unconditionally, so a denied attempt still
 * bumps the IP counter; the Map version did not. The counter is
 * internal and resets at window end, and the property that matters
 * — a burned IP cannot burn a victim account's budget — holds,
 * because recordLoginFailure returns before touching the account
 * bucket.) The only remaining interleave is between the two
 * statements (another request can fill the account bucket after
 * the IP record, which is the round-7 rule itself, not a race),
 * and a concurrent request can fill the IP bucket between two
 * calls, in which case the second call's upsert returns
 * not-allowed exactly as a peek after the fill would have.
 */
export async function recordLoginFailure(
  ipFailKey: string,
  acctFailKey: string | null,
): Promise<RateLimitResult> {
  const ipRl = await checkRateLimit(
    ipFailKey,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
  );
  if (!ipRl.allowed) return ipRl;
  // The IP failure is already recorded at this point, BEFORE the
  // account bucket is consulted: even if the account bucket turns
  // out exhausted, this failure consumes IP budget (round 7).
  if (acctFailKey) {
    const acctRl = await checkRateLimit(
      acctFailKey,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.windowMs,
    );
    if (!acctRl.allowed) return acctRl;
  }
  return ipRl;
}

/** True only when the deployment guarantees the fronting proxy
 * strips or overwrites X-Forwarded-For before the app sees it
 * (HEYMUSE_TRUSTED_PROXY=1). Never set this behind an untrusted or
 * absent proxy: a client could then forge any first entry. */
export function trustedProxy(): boolean {
  return process.env.HEYMUSE_TRUSTED_PROXY === '1';
}

/** Best-effort client IP (H1). With a trusted proxy, the FIRST
 * X-Forwarded-For entry is the original client. Otherwise the LAST
 * entry is used: it is the peer address the server's own fronting hop
 * appended, and client-supplied earlier entries are ignored, so
 * spoofing the first entry cannot dodge the per-IP limits. With no
 * XFF header at all the result is 'unknown'. */
export function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const entries = forwarded
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (entries.length > 0) {
      return trustedProxy() ? entries[0]! : entries[entries.length - 1]!;
    }
  }
  return 'unknown';
}
