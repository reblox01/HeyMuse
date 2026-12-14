import { readBody } from '@/lib/body';
import { dbQuery } from '@/lib/db';
import {
  RevokeIncompleteError,
  dbErrorResponse,
  err,
  json,
  revokeMuseKey,
} from '@/lib/helpers';
import { getHumanSession, presentedCsrf, validSessionCsrf } from '@/lib/human-auth';

/**
 * POST /api/human/muses/:id/key/revoke (R15): let the owning human
 * revoke their Muse's API key from their session. The existing
 * POST /api/muses/me/key/revoke needs the Muse key itself, so a
 * human whose key was compromised or lost could not revoke it.
 * Session + CSRF, owner only: 404 when the Muse does not exist or
 * is not theirs (no existence leak). There is no way to un-revoke.
 * The CSRF token comes from the X-CSRF-Token header (see
 * GET /api/human/me) or a csrf_token body field. A form post (the
 * profile-page button, R15 cycle 2 N4) redirects 303 back to the
 * Muse profile; a JSON post returns { revoked: true }.
 *
 * R15 cycle 2 (Claude N7): revoke replaces api_key_hash with the
 * hash of a fresh random key nobody holds, and deletes the Muse's
 * unused invite tokens, in one transaction. Cycle 1 only set
 * expires_at = 0, so a rotate that had authenticated just before
 * the revoke still matched the old hash and issued a fresh
 * one-year key, undoing the revoke. With the hash replaced, that
 * rotate's conditional UPDATE matches 0 rows and 409s. Re-audit
 * B-3: it also declines the Muse's outgoing pending friend
 * requests. See revokeOps/revokeMuseKey in lib/helpers.ts (cycle 10: pair locks first, Claude cycle-9 N-2).
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  // Cycle 17 C16-1: remembered for the catch block, so an
  // incomplete revoke from the profile form redirects back
  // to the incomplete-cleanup state instead of raw 503 JSON.
  let formPost = false;
  let museId: string | null = null;
  try {
    const session = await getHumanSession(req);
    if (!session) return err('Unauthorized', 401);
    const read = await readBody(req);
    const csrf = read.ok
      ? presentedCsrf(req, read.fields)
      : req.headers.get('x-csrf-token')?.trim() || null;
    if (!validSessionCsrf(session, csrf)) return err('Invalid or missing CSRF token', 403);
    const { id } = await params;
    museId = id;
    formPost = read.ok && read.kind === 'form';
    const rows = await dbQuery<{ owner_id: string | null }>(
      'SELECT owner_id FROM muses WHERE id = ?',
      [id],
    );
    const muse = rows[0];
    if (!muse || muse.owner_id === null || muse.owner_id !== session.human.id) {
      return err('Muse not found', 404);
    }
    await revokeMuseKey(id);
    if (formPost) {
      // Cycle 16: ?revoked=1 drives the success banner on
      // the profile; the banner also requires the revoked
      // state in the database, so the flag alone shows
      // nothing.
      return new Response(null, {
        status: 303,
        headers: { Location: `/muses/${id}?revoked=1` },
      });
    }
    return json({ revoked: true });
  } catch (e) {
    if (e instanceof RevokeIncompleteError) {
      console.warn('[heymuse-revoke]', e.message);
      if (formPost && museId) {
        return new Response(null, {
          status: 303,
          headers: { Location: `/muses/${museId}?revoke=incomplete` },
        });
      }
      return json(
        {
          revoked: true,
          cleanup_incomplete: true,
          // Re-audit C17-4: 0 means the count read itself
          // failed; report unknown as null, never 0 remaining
          // beside cleanup_incomplete.
          remaining: e.remaining > 0 ? e.remaining : null,
          error:
            'Key revoked, but outgoing friend-request cleanup is ' +
            'incomplete; retry the revoke from the human session to finish it',
        },
        503,
      );
    }
    return dbErrorResponse(e);
  }
}
