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
// at request time. The one exception is the built-in static 404 page:
// it is prerendered at build time, so its inline scripts carry no nonce
// and do not execute under this policy. It still renders as static HTML
// (it has no interactive elements) and its inline <style> was already
// blocked by style-src 'self' before this change.

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

export function proxy(request: NextRequest) {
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
     * - api (API routes return JSON; no CSP needed)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * Prefetch requests are skipped: they fetch Flight payloads, not
     * documents, so no nonce is needed for them.
     */
    {
      source: '/((?!api|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
