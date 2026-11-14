// POST /api/human/logout — delete the caller's session, clear the cookie.
//
// CSRF: the session token is required (X-CSRF-Token header for JSON,
// csrf_token field for forms). A logged-out call is a no-op success:
// logout must never leak whether a session existed. A form post
// redirects to /; a JSON post returns { ok: true }.

import { ensureSchema } from '@/lib/db';
import { dbErrorResponse, json } from '@/lib/helpers';
import { readBody } from '@/lib/body';
import {
  clearSessionCookieHeader,
  deleteSession,
  getHumanSession,
  presentedCsrf,
  validSessionCsrf,
} from '@/lib/human-auth';
import { err } from '@/lib/helpers';

export async function POST(req: Request) {
  try {
  await ensureSchema();
  const session = await getHumanSession(req);
  const read = await readBody(req);
  // A missing/invalid body still lets logout proceed when a valid
  // session + CSRF token are present; without a session there is
  // nothing to do and the call succeeds silently.
  const fields = read.ok ? read.fields : {};
  if (session) {
    if (!validSessionCsrf(session, presentedCsrf(req, fields))) {
      return err('Invalid or missing CSRF token', 403);
    }
    await deleteSession(session.sessionId);
  }
  const headers = new Headers();
  headers.append('Set-Cookie', clearSessionCookieHeader());
  if (read.ok && read.kind === 'form') {
    headers.append('Location', '/');
    return new Response(null, { status: 303, headers });
  }
  return json({ ok: true }, 200, headers);
  } catch (e) {
    return dbErrorResponse(e);
  }
}
