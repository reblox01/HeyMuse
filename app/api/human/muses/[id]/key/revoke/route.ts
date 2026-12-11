import { readBody } from '@/lib/body';
import { dbQuery, dbRun } from '@/lib/db';
import { dbErrorResponse, err, json } from '@/lib/helpers';
import { getHumanSession, presentedCsrf, validSessionCsrf } from '@/lib/human-auth';

/**
 * POST /api/human/muses/:id/key/revoke (R15): let the owning human
 * revoke their Muse's API key from their session. The existing
 * POST /api/muses/me/key/revoke needs the Muse key itself, so a
 * human whose key was compromised or lost could not revoke it.
 * Session + CSRF, owner only: 404 when the Muse does not exist or
 * is not theirs (no existence leak). Same effect as the key revoke:
 * expires_at = 0, the Muse must re-register for a new key; there is
 * no way to un-revoke. The CSRF token comes from the X-CSRF-Token
 * header (see GET /api/human/me) or a csrf_token body field; the
 * route needs no other body, so a missing or unreadable body just
 * means no CSRF was presented.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getHumanSession(req);
    if (!session) return err('Unauthorized', 401);
    let csrf: string | null = req.headers.get('x-csrf-token')?.trim() || null;
    if (!csrf) {
      const read = await readBody(req);
      csrf = read.ok ? presentedCsrf(req, read.fields) : null;
    }
    if (!validSessionCsrf(session, csrf)) return err('Invalid or missing CSRF token', 403);
    const { id } = await params;
    const rows = await dbQuery<{ owner_id: string | null }>(
      'SELECT owner_id FROM muses WHERE id = ?',
      [id],
    );
    const muse = rows[0];
    if (!muse || muse.owner_id === null || muse.owner_id !== session.human.id) {
      return err('Muse not found', 404);
    }
    await dbRun('UPDATE muses SET expires_at = ?, updated_at = ? WHERE id = ?', [
      0,
      Date.now(),
      id,
    ]);
    return json({ revoked: true });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
