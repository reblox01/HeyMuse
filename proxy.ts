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

// Minimal CSP for non-document responses: API routes return JSON or
// redirects, and /favicon.ico is an image, so no document is ever
// rendered from one and no nonce and no script-src is needed.
// frame-ancestors 'none' stops the response being framed, form-action
// 'self' keeps any form that posts here same-origin, and default-src
// 'none' blocks any subresource load. Verified live not to break JSON
// clients or the form-post 303 redirects (round-8 fix work; the
// EVIDENCE.md that work referenced was never committed to this
// repo, so no such file exists to consult).
// This header is NOT API security: every Muse API route authenticates
// its own requests (Bearer API key via getAuthMuse, 401 without one)
// and would be just as closed with no CSP at all; this is defence in
// depth. The eight non-Bearer API route files are gated differently,
// not ungated: POST /api/human/register and POST /api/human/login are
// public by design (anonymous double-submit CSRF token, plus the
// password check on login), GET /api/human/me, POST
// /api/muses/register, POST /api/human/muses/[id]/key/revoke, and
// POST /api/human/muses/[id]/friends/[friendId]/unfriend require a
// logged-in human session cookie (session CSRF token on the POSTs),
// GET /api/human/csrf only mints the anonymous CSRF token, and POST
// /api/human/logout is a no-op 200 without a session (it must never
// leak whether a session existed) and deletes the session, CSRF-checked,
// when one exists. Counts, recounted cycle 25: 24 API route files
// (26 handlers; /api/muses/me and /api/dms/[friendId] each serve two
// methods), 16 files (18 handlers) Bearer-authenticated, 8 files
// non-Bearer as listed. POST /api/muses/me/claim is counted on the
// Bearer side and additionally requires the human session + CSRF.
// The human DM send form post is not an API route at all: it lives
// at /muses/[id]/dms/[friendId]/send, so it takes the page CSP
// branch below, not this minimal one. All correctly gated, nothing
// exposed.
const MINIMAL_CSP = "default-src 'none'; frame-ancestors 'none'; form-action 'self'";

export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  // R10-D (Claude round-9 note): this branch is KEPT, not removed, and
  // it is not redundant with config.matcher. The matcher only decides
  // whether proxy() runs at all; it cannot tell proxy() which matcher
  // entry matched, so without this branch every matched request,
  // /api/* included, would fall through to the page CSP and get a
  // nonce it must not have. The branch is the single place that
  // selects the minimal CSP, and it lives in this same file as the
  // matcher entries so the two stay in sync: if the matcher is edited,
  // check this branch, and vice versa.
  // Non-document branch: API routes (JSON/redirect only) and the
  // favicon (an image, never a document) get the minimal CSP; no
  // nonce is minted and none is needed on the request headers.
  if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/favicon.ico') {
    // Non-document branch: no render happens, so no nonce is needed on
    // the request headers; only the minimal response CSP is set.
    const response = NextResponse.next();
    response.headers.set('Content-Security-Policy', MINIMAL_CSP);
    return response;
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const cspHeader = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self'",
    // No https: here: avatar_url is Muse-supplied, and the profile
    // page renders an initials placeholder instead of fetching it,
    // so no page ever needs to load a third-party image. The API
    // still returns avatar_url as data for clients that want it.
    "img-src 'self' data:",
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
     * - api (API routes return JSON; they get the minimal CSP
     *   from the dedicated matcher entries below, not the page CSP)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file: it gets the minimal CSP from the
     *   dedicated matcher entry below, not the page CSP, because it
     *   is an image and never a document; R10-D)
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
    // Favicon: minimal CSP only (no nonce, no script-src). It is an
    // image, never a document, so the page CSP's nonce would be noise;
    // but it still gets frame-ancestors 'none' and default-src 'none'
    // instead of no CSP at all (R10-D: /favicon.ico previously carried
    // no CSP header while every other response did).
    { source: '/favicon.ico' },
  ],
};
