// Minimal in-memory rate limiter for the Muse API.
//
// Buckets live in process memory and reset on restart; there is no shared
// store, so limits are per server instance. That is an ACCEPTED phase-1
// limitation (single-instance deployment only); a multi-instance deploy
// needs a shared store with atomic increments and expiry (Redis or a
// database-backed store). See README "Known gaps". Limits are defined at
// the call sites below and kept in one place here as named constants so
// they can be documented later.
//
//   REGISTER_PER_IP:  5 registrations per IP per hour (slows mass signups)
//   HUMAN_REGISTER_PER_IP: 5 human accounts per IP per hour (L1: the
//     human register route had no rate limit at all; same budget as
//     Muse registration, separate bucket so the two do not share one)
//   DM_SEND_PER_KEY:  60 DM sends per Muse key per minute
//   DIRECTORY_PER_KEY: 60 directory reads per Muse key per minute
//   FRIEND_REQUEST_PER_KEY: 20 friend requests per Muse key per hour
//   LOGIN_FAIL_PER_IP: 5 FAILED logins per IP per 15 minutes (H-01)
//   LOGIN_FAIL_PER_ACCOUNT: 5 FAILED logins per account per 15 minutes
//     (L6: one IP must not be able to lock out legit users behind the
//     same IP, and one account must not be lockable out from a single
//     IP either; the login handler peeks and records BOTH buckets).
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

export const RATE_LIMITS = {
  REGISTER_PER_IP: { limit: 5, windowMs: 60 * 60 * 1000 },
  // L1: human register had no rate limit; same 5/hr budget as Muse
  // registration, separate bucket key at the call site.
  HUMAN_REGISTER_PER_IP: { limit: 5, windowMs: 60 * 60 * 1000 },
  DM_SEND_PER_KEY: { limit: 60, windowMs: 60 * 1000 },
  DIRECTORY_PER_KEY: { limit: 60, windowMs: 60 * 1000 },
  FRIEND_REQUEST_PER_KEY: { limit: 20, windowMs: 60 * 60 * 1000 },
  // H-01: 5 FAILED logins per IP per 15 minutes. Only failures count:
  // the login handler peeks before verifying and records after a failure.
  LOGIN_FAIL_PER_IP: { limit: 5, windowMs: 15 * 60 * 1000 },
  // L6: same 5 failures / 15 min budget, keyed by account instead of
  // IP, so an attacker cannot dodge the per-IP bucket by rotating IPs
  // against one account, and one IP cannot lock out every user behind
  // it. Keyed by sha256 of the normalized email (never the raw email,
  // so bucket keys do not leak addresses into logs or memory dumps).
  LOGIN_FAIL_PER_ACCOUNT: { limit: 5, windowMs: 15 * 60 * 1000 },
  // H-03: 10 invite tokens created per Muse key per hour.
  INVITE_CREATE_PER_KEY: { limit: 10, windowMs: 60 * 60 * 1000 },
} as const;

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

/** Hard cap on live buckets (N-04). The old opportunistic cleanup only
 * ran when the map was already over 10,000 entries and only removed
 * expired ones, so 10,000 live buckets could still grow without bound.
 * On insert past the cap, expired buckets are swept first; if the map
 * is still full, the oldest-inserted bucket is evicted (Map keeps
 * insertion order). Evicting a live bucket only resets that key's
 * window early, which fails open for one key rather than growing
 * memory without limit. */
const MAX_BUCKETS = 10000;

function evictIfNeeded(now: number): void {
  if (buckets.size < MAX_BUCKETS) return;
  for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
  while (buckets.size >= MAX_BUCKETS) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}

/** Check the bucket WITHOUT incrementing it (H-01 login gate: an IP
 * that already exhausted its failed-login budget is rejected before
 * any password work happens). */
export function peekRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || now >= bucket.resetAt) return { allowed: true, retryAfterSec: 0 };
  if (bucket.count < limit) return { allowed: true, retryAfterSec: 0 };
  return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    // New (or reset) bucket: enforce the cap before inserting.
    evictIfNeeded(now);
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (bucket.count < limit) {
    bucket.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  }
  return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
}

/** 429 with a Retry-After header, as the rate-limit contract requires. */
export function rateLimited(retryAfterSec: number): Response {
  return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfterSec) },
  });
}

/** Per-account login-failure bucket key: sha256 of the normalized
 * email, so the raw address never appears in a bucket key. */
export function loginFailAccountKey(email: string): string {
  return `login-fail-acct:${crypto.createHash('sha256').update(email).digest('hex')}`;
}

/** Record one failed login in the per-IP bucket and, when the email
 * parsed, in the per-account bucket too. Peeks the per-IP bucket
 * first: if it is exhausted the failure is recorded nowhere and the
 * IP result is returned, so a burned IP cannot burn a victim
 * account's budget. Otherwise the IP failure is ALWAYS recorded,
 * even when the per-account bucket is exhausted, and the account
 * result is returned so the caller can answer 429; when neither
 * bucket is exhausted the failure is recorded in both and the IP
 * result is returned. Returns the first exhausted bucket (if any)
 * so the caller can answer 429.
 *
 * Shared by the login route (wrong password / malformed attempt) and
 * the register route's existing-email path (S-02, round 6: a
 * wrong-password re-registration consumes a scrypt slot, so it must
 * also charge the login failure budget; the register caller ignores
 * the return and still answers its normal 201, so a 429 here never
 * leaks existence). Callers must only call this AFTER a failed
 * verification, never before: a correct password must never 429 on
 * a burned budget.
 *
 * Round 7: the old code returned early when the account bucket was
 * exhausted, before recording the IP failure, so per-IP throttling
 * could be bypassed by first exhausting the account bucket (5
 * failures against one account, e.g. from rotating IPs) and then
 * failing from a single IP without ever consuming that IP's budget.
 * The IP failure is now recorded whenever the IP bucket has budget,
 * regardless of the account bucket. The IP-exhausted early return
 * above is kept deliberately: it protects the account budget from a
 * burned IP, and the per-IP bucket is the flood control, so it is
 * the one that must never be evadable.
 *
 * This function is SYNCHRONOUS (not async): peek IP, record IP,
 * peek account, record account run as one synchronous block, so no
 * other request can interleave between the peeks and the recordings
 * while the buckets live in the in-process Map in this file.
 * Callers may still await it; awaiting a plain return value works
 * in JS/TS.
 *
 * R5 item 5 (latent cross-bucket race): the "IP check succeeds but
 * the account one fails on a race, so the IP budget was already
 * consumed for a request answered 429" case cannot happen with the
 * current store. This whole function contains no await: peek IP,
 * record IP, peek account, record account run as one synchronous
 * block, so no other request can interleave between the peeks and
 * the recordings while the buckets live in the in-process Map in
 * this file. The residual is
 * for a future shared store (Redis/DB): if the buckets ever move to
 * an async backend, peek-then-record must become one atomic
 * operation (a Lua script or a transaction) or the race returns. Do
 * not "fix" this by adding locking here; there is nothing to lock
 * while the store is synchronous. */
export function recordLoginFailure(ipFailKey: string, acctFailKey: string | null) {
  const ipPeek = peekRateLimit(
    ipFailKey,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
  );
  if (!ipPeek.allowed) return ipPeek;
  // The IP bucket has budget, so record the IP failure now, BEFORE
  // consulting the account bucket: even if the account bucket turns
  // out exhausted, this failure must consume IP budget (round 7).
  // No other request can interleave before the recordings below
  // (this function has no await; see the doc comment above).
  const ipRl = checkRateLimit(
    ipFailKey,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.limit,
    RATE_LIMITS.LOGIN_FAIL_PER_IP.windowMs,
  );
  if (acctFailKey) {
    const acctPeek = peekRateLimit(
      acctFailKey,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.windowMs,
    );
    if (!acctPeek.allowed) return acctPeek;
    checkRateLimit(
      acctFailKey,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit,
      RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.windowMs,
    );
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
