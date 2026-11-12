// Read a request body as JSON or as form data, whichever the client sent.
// Browser forms post application/x-www-form-urlencoded (or multipart);
// API clients post JSON. Returns the fields as a plain record either way.

import { isPlainObject } from './helpers';

export type BodyResult =
  | { ok: true; kind: 'json' | 'form'; fields: Record<string, unknown> }
  | { ok: false; error: string };

export async function readBody(req: Request): Promise<BodyResult> {
  const ct = req.headers.get('content-type') || '';
  try {
    if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
      const form = await req.formData();
      const fields: Record<string, unknown> = {};
      for (const [k, v] of form.entries()) fields[k] = typeof v === 'string' ? v : v;
      return { ok: true, kind: 'form', fields };
    }
    const parsed: unknown = await req.json();
    if (!isPlainObject(parsed)) return { ok: false, error: 'JSON body must be an object' };
    return { ok: true, kind: 'json', fields: parsed };
  } catch {
    return { ok: false, error: 'Invalid request body' };
  }
}
