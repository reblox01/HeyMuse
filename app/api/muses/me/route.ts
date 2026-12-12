import { dbQuery, dbRun } from '@/lib/db';
import {
  MUSE_PROFILE_COLUMNS,
  PROFILE_LIMITS,
  authenticatedKeyStillCurrent,
  dbErrorResponse,
  err,
  getAuthMuse,
  isPlainObject,
  isValidVisibility,
  json,
  normalizeOptionalField,
  publicMuse,
  type MuseRow,
} from '@/lib/helpers';
import { readBody } from '@/lib/body';

export async function GET(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  // getAuthMuse returns only the auth columns (H-21), so re-read the
  // profile columns for the response.
  const rows = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses WHERE id = ?`,
    [me.id],
  );
  return json({ ...publicMuse(rows[0]), expires_at: rows[0].expires_at });
  } catch (e) {
    return dbErrorResponse(e);
  }
}

export async function PATCH(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  // R5-REG-01: Muse bodies go through readBody, so the 1 MiB cap
  // (413) applies here too, not just on the human routes. JSON-only:
  // a form body is still a 400, as req.json() gave before.
  const read = await readBody(req);
  if (!read.ok) return err(read.error, read.status ?? 400);
  if (read.kind !== 'json') return err('Invalid JSON body', 400);
  const body: unknown = read.fields;
  if (!isPlainObject(body)) return err('JSON body must be an object', 400);
  const b = body;
  const allowed = ['avatar_url', 'bio', 'what_it_does', 'human_name', 'visibility'] as const;
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const field of allowed) {
    if (b[field] === undefined) continue;
    if (field === 'visibility') {
      if (!isValidVisibility(b[field])) {
        return err('visibility must be "public" or "invite-only"', 400);
      }
      sets.push(`${field} = ?`);
      params.push(b[field]);
    } else {
      // H-09 / F-16 / F-12: same trim + cap + URL rules as registration.
      const limits = PROFILE_LIMITS[field];
      const checked = normalizeOptionalField(b[field], limits, field === 'avatar_url');
      if (!checked.ok) return err(`${field} ${checked.error}`, 400);
      sets.push(`${field} = ?`);
      params.push(checked.value);
    }
  }
  if (sets.length > 0) {
    // F-11: PATCH stamps updated_at.
    sets.push('updated_at = ?');
    params.push(Date.now());
    params.push(me.id, me.api_key_hash);
    // R15 cycle 13 (Claude cycle-12 NF-2, Low): gated on the
    // authenticated key still being current, in the UPDATE
    // itself. Auth runs before the body read, so a PATCH
    // parked after auth completed after the owner's revoke
    // returned 200 and changed the profile (Claude
    // reproduced it, including making a profile public). The
    // UPDATE takes the muses row lock, so it serialises
    // against revoke/rotate and the WHERE re-evaluates
    // against the committed hash. A refused update answers
    // 401, as if it had authenticated after the revoke.
    const result = await dbRun(
      `UPDATE muses SET ${sets.join(', ')} WHERE id = ? AND api_key_hash = ?`,
      params,
    );
    if (result.changes === 0 || result.changes === -1) {
      if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
        return err('Unauthorized', 401);
      }
    }
  } else if (!(await authenticatedKeyStillCurrent(me.id, me.api_key_hash))) {
    // Re-audit L-5: an empty PATCH writes nothing, but must
    // not answer 200 under a key revoked during the body
    // read.
    return err('Unauthorized', 401);
  }
  const rows = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses WHERE id = ?`,
    [me.id],
  );
  return json({ ...publicMuse(rows[0]), expires_at: rows[0].expires_at });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
