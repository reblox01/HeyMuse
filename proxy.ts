// CSP nonce proxy (Next.js 16 `proxy` file convention; the `middleware`
// file convention is deprecated and renamed in v16).
//
// One fresh nonce per request. The nonce goes in the
// Content-Security-Policy header on BOTH the request and the response:
// Next.js reads the CSP off the request headers at render time
// (getScriptNonceFromHeaders in node_modules/next/dist/server/
// app-render/get-script-nonce-from-header.js) and stamps the nonce on
// the inline scripts it emits: the Turbopack bootstrap block and the
// RSC flight-data blocks (self.__next_f.push(...)). The response header
// is what the browser enforces.
//
// script-src carries 'nonce-<per-request>' instead of 'unsafe-inline'.
// Every other directive is unchanged from the previous next.config.ts
// policy; style-src stays 'self' (the app emits no inline styles).
//
// All pages are dynamic (they read cookies()), so the nonce is applied
// at request time. The custom 404 page (app/not-found.tsx) is
// force-dynamic, so it renders per request like every other page and
// gets the nonce and hydrates normally; there is no static built-in
// 404 page left to worry about. The page itself is plain markup (no
// inline scripts or styles of its own) and renders inside the root
// layout, matching the default 404 message.
//
// API routes get a separate minimal CSP (see below): they return JSON
// or redirects, never documents, so they need no nonce and no
// script-src, but they still get frame-ancestors 'none' and
// form-action 'self' as defence in depth, plus default-src 'none'
// (no subresource can ever load from a JSON response).

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// Minimal CSP for API responses: JSON/redirect only, no document is
// ever rendered from one, so no nonce and no script-src. frame-ancestors
// 'none' stops the response being framed, form-action 'self' keeps any
// form that posts here same-origin, and default-src 'none' blocks any
// subresource load. Verified live not to break JSON clients or the
// form-post 303 redirects (see EVIDENCE.md in the round-8 fix work).
const API_CSP = "default-src 'none'; frame-ancestors 'none'; form-action 'self'";

export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    // API branch: no render happens, so no nonce is needed on the
    // request headers; only the minimal response CSP is set.
    const response = NextResponse.next();
    response.headers.set('Content-Security-Policy', API_CSP);
    return response;
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const cspHeader = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self'",
    "img-src 'self' data: https:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', cspHeader);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });
  response.headers.set('Content-Security-Policy', cspHeader);
  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api (API routes return JSON; they get the minimal API CSP
     *   from the dedicated matcher entries below, not the page CSP)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * Prefetch requests are skipped: they fetch Flight payloads, not
     * documents, so no nonce is needed for them.
     *
     * The api exclusion is `api(?:/|$)` (the /api route prefix only),
     * NOT a bare `api` prefix: a bare `api` would also exclude paths
     * that merely start with those letters, e.g. /apiary or
     * /api-docs, which are pages and must get the page CSP + nonce.
     */
    {
      source: '/((?!api(?:/|$)|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
    // API routes: minimal CSP only (no nonce, no script-src).
    { source: '/api' },
    { source: '/api/:path*' },
  ],
};
