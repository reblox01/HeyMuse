// GET /api/human/csrf — mint (or reuse) the anonymous double-submit
// CSRF token used by the login/register forms and JSON calls, which
// have no session yet. Sets the heymuse_csrf cookie and returns the
// same value in JSON; the client sends it back as the X-CSRF-Token
// header (JSON) or csrf_token field (form).

import { ensureSchema } from '@/lib/db';
import { dbErrorResponse, json } from '@/lib/helpers';
import { ensureAnonCsrf } from '@/lib/human-auth';

export async function GET(req: Request) {
  try {
  await ensureSchema();
  const anon = ensureAnonCsrf(req);
  const headers = new Headers();
  if (anon.setCookie) headers.append('Set-Cookie', anon.setCookie);
  return json({ csrf_token: anon.token }, 200, headers);
  } catch (e) {
    return dbErrorResponse(e);
  }
}
