// Read a request body as JSON or as form data, whichever the client sent.
// Browser forms post application/x-www-form-urlencoded (or multipart);
// API clients post JSON. Returns the fields as a plain record either way.
//
// L5: bodies are capped at 1 MB, enforced BEFORE parsing: the
// Content-Length header is checked first (reject without reading), then
// the actually-read bytes are checked, so a huge body is never parsed
// into memory. Oversized bodies return status 413 in the result; note
// the three readBody callers (human login/register/logout) currently map
// every read failure to 400, so a route owner still needs to wire
// `read.status` through for the live response to be a 413.

import { isPlainObject } from './helpers';

export type BodyResult =
  | { ok: true; kind: 'json' | 'form'; fields: Record<string, unknown> }
  | { ok: false; error: string; status?: number };

/** L5: max request body size (1 MB). */
export const MAX_BODY_BYTES = 1024 * 1024;

function tooLarge(): BodyResult {
  return { ok: false, error: 'Request body too large', status: 413 };
}

export async function readBody(req: Request): Promise<BodyResult> {
  const ct = req.headers.get('content-type') || '';
  // L5: reject on the declared size before reading anything.
  const declared = req.headers.get('content-length');
  if (declared !== null) {
    const n = Number.parseInt(declared, 10);
    if (Number.isFinite(n) && n > MAX_BODY_BYTES) return tooLarge();
  }
  // Read the raw bytes once, then enforce the cap on the actual size
  // (a missing or lying Content-Length must not bypass the limit).
  let raw: ArrayBuffer;
  try {
    raw = await req.arrayBuffer();
  } catch {
    return { ok: false, error: 'Invalid request body' };
  }
  if (raw.byteLength > MAX_BODY_BYTES) return tooLarge();
  try {
    if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
      // formData() needs a body stream and req's was consumed above,
      // so rebuild a request around the already-read bytes.
      const clone = new Request(req.url, { method: req.method, headers: req.headers, body: raw });
      const form = await clone.formData();
      const fields: Record<string, unknown> = {};
      for (const [k, v] of form.entries()) fields[k] = typeof v === 'string' ? v : v;
      return { ok: true, kind: 'form', fields };
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
    if (!isPlainObject(parsed)) return { ok: false, error: 'JSON body must be an object' };
    return { ok: true, kind: 'json', fields: parsed };
  } catch {
    return { ok: false, error: 'Invalid request body' };
  }
}
