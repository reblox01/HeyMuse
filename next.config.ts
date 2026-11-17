// L3: security headers on every route (Next.js 16, next.config.ts format).
//
// Content-Security-Policy lives in proxy.ts, not here: the policy needs a
// fresh per-request nonce, and only the proxy can generate one. The
// directives below are the non-CSP headers; the CSP itself keeps the
// same directives as before except script-src, which now carries
// 'nonce-<per-request>' instead of 'unsafe-inline' (see proxy.ts).
// Strict-Transport-Security is production-only: local dev runs over plain
// http and an HSTS header there would be wrong (and harmless but noisy).

import type { NextConfig } from 'next';

const isProd = process.env.NODE_ENV === 'production';

const securityHeaders: { key: string; value: string }[] = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  ...(isProd
    ? [
        {
          key: 'Strict-Transport-Security',
          value: 'max-age=63072000; includeSubDomains; preload',
        },
      ]
    : []),
];

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
