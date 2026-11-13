// L3: security headers on every route (Next.js 16, next.config.ts format).
//
// Content-Security-Policy: the app serves no third-party scripts, styles,
// or connections; images may be external https avatars (avatar_url is
// https-only, rendered as <img> on the profile page), so img-src allows
// https: as well as 'self' and data:. Inline styles are not used anywhere
// in the app, so style-src stays 'self'. script-src carries
// 'unsafe-inline' because Next.js ships its RSC flight data in inline
// <script> blocks; without it the page renders but hydration breaks.
// The proper fix is a nonce-based CSP via middleware; that is a
// follow-up, not phase 1.
// Strict-Transport-Security is production-only: local dev runs over plain
// http and an HSTS header there would be wrong (and harmless but noisy).

import type { NextConfig } from 'next';

const isProd = process.env.NODE_ENV === 'production';

const securityHeaders: { key: string; value: string }[] = [
  {
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self'",
      "img-src 'self' data: https:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  },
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
