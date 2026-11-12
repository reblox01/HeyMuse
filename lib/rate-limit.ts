// Minimal in-memory rate limiter for the Muse API.
//
// Buckets live in process memory and reset on restart; there is no shared
// store, so limits are per server instance. That is fine for the phase 1
// prototype and keeps the limiter dependency-free. Limits are defined at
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
} as const;

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  // Opportunistic cleanup so distinct keys cannot grow the map forever.
  if (buckets.size > 10000) {
    for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
  }
  const bucket = buckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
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
