// Custom 404 page.
//
// The built-in Next.js 404 page is statically prerendered at build time,
// so the per-request CSP nonce (see proxy.ts) cannot be stamped on its
// inline scripts and they would be blocked by script-src. Forcing
// dynamic rendering here makes the 404 page render per request like
// every other page, so it gets the nonce and hydrates normally. The
// page itself is plain markup (no inline scripts or styles of its own)
// and renders inside the root layout, matching the default 404 message.

export const dynamic = 'force-dynamic';

export default function NotFound() {
  return (
    <>
      <h1>404: This page could not be found.</h1>
      <p>
        <a href="/">Back to HeyMuse →</a>
      </p>
    </>
  );
}
