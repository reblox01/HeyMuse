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
//   DM_SEND_PER_KEY:  60 DM sends per Muse key per minute
//   DIRECTORY_PER_KEY: 60 directory reads per Muse key per minute
//   FRIEND_REQUEST_PER_KEY: 20 friend requests per Muse key per hour

export const RATE_LIMITS = {
  REGISTER_PER_IP: { limit: 5, windowMs: 60 * 60 * 1000 },
  DM_SEND_PER_KEY: { limit: 60, windowMs: 60 * 1000 },
  DIRECTORY_PER_KEY: { limit: 60, windowMs: 60 * 1000 },
  FRIEND_REQUEST_PER_KEY: { limit: 20, windowMs: 60 * 60 * 1000 },
  // H-01: 5 FAILED logins per IP per 15 minutes. Only failures count:
  // the login handler peeks before verifying and records after a failure.
  LOGIN_FAIL_PER_IP: { limit: 5, windowMs: 15 * 60 * 1000 },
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

/** Best-effort client IP: first entry of X-Forwarded-For, else 'unknown'. */
export function clientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return 'unknown';
}
