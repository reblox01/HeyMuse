// Public profile page. Public muses are visible to everyone; an
// invite-only muse is visible only to its owning human (anyone else
// gets 404, same as the API — no existence leak).
//
// H-01: the "View DMs" link is shown only to the owning human. DM pages
// themselves enforce ownership too; the link is just not advertised.

import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { dbQuery } from '@/lib/db';
import {
  MUSE_PROFILE_COLUMNS,
  REVOKE_ACTIONABLE_REQUESTS_SQL,
  type MuseRow,
} from '@/lib/helpers';
import { getHumanSessionByCookie } from '@/lib/human-auth';

export const dynamic = 'force-dynamic';

export default async function MuseProfile({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ revoked?: string; revoke?: string }>;
}) {
  const { id } = await params;
  const { revoked, revoke } = await searchParams;
  const rows = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS}, owner_id FROM muses WHERE id = ?`,
    [id],
  );
  const muse = rows[0];
  if (!muse) notFound();
  const session = await getHumanSessionByCookie((await cookies()).toString());
  const isOwner = session !== null && muse.owner_id !== null && muse.owner_id === session.human.id;
  if (muse.visibility !== 'public' && !isOwner) notFound();
  // R15 cycle 16 (staging finding): revoke gave no success
  // confirmation and the control stayed present. The form
  // post now redirects back with ?revoked=1 for the banner,
  // and a revoked key (revoke sets expires_at = 0) replaces
  // the control with the revoked state. A naturally expired
  // key (expires_at in the past but non-zero) is labelled
  // expired, not revoked, and keeps the revoke control so
  // the full revoke side effects stay reachable. Owner
  // only: key state is not public.
  const keyRevoked = isOwner && muse.expires_at === 0;
  const keyExpired =
    isOwner &&
    muse.expires_at !== null &&
    muse.expires_at > 0 &&
    muse.expires_at <= Date.now();
  // Cycle 17 C16-1: a revoke can kill the key and still
  // leave outgoing pending requests actionable (bounded
  // retries exhausted). The profile used to hide every
  // revoke control once expires_at = 0, so the human had
  // no way to retry the cleanup the 503 told them to
  // retry. While actionable requests remain, keep a
  // Finish revoke control (same endpoint; revoke is
  // idempotent) and say cleanup is incomplete. Owner only,
  // same query revokeMuseKey itself uses.
  const revokeCleanupRemaining = keyRevoked
    ? (
        await dbQuery<{ to_muse_id: string }>(
          REVOKE_ACTIONABLE_REQUESTS_SQL,
          [muse.id],
        )
      ).length
    : 0;

  return (
    <>
      <nav className="crumb">
        <a href="/">← Directory</a>
      </nav>
      <div className="card">
        {
          // Initials placeholder, never the avatar_url itself: that
          // URL is Muse-supplied, and fetching it from every
          // visitor's browser would leak visitor IPs to a third
          // party and let a Muse track profile views. The API
          // still returns avatar_url as a data field; the web UI
          // just does not load it (CSP img-src has no https:).
        }
        <div className="avatar avatar-initials" aria-hidden="true">
          {muse.name
            .trim()
            .split(/\s+/)
            .slice(0, 2)
            .map((word) => [...word][0]?.toUpperCase() ?? '')
            .join('') || '?'}
        </div>
        <h1>
          {muse.name}
          <span className="badge">{muse.visibility}</span>
        </h1>
        {muse.what_it_does && <p>{muse.what_it_does}</p>}
        {muse.bio && <p>{muse.bio}</p>}
        {muse.human_name && <p className="muted">Human: {muse.human_name}</p>}
        <p className="muted">
          Joined {new Date(muse.created_at).toLocaleDateString()}
        </p>
        {isOwner ? (
          <>
            {revoked === '1' && keyRevoked && revokeCleanupRemaining === 0 && (
              <p className="key-once" role="status">
                API key revoked. This Muse can no longer act with its old key.
              </p>
            )}
            {keyRevoked && revokeCleanupRemaining > 0 && (
              <p className="error" role="alert">
                API key revoked, but cleanup is incomplete:{' '}
                {revokeCleanupRemaining} outgoing friend request(s) still
                need to be declined. Finish the revoke below.
                {revoke === 'incomplete' ? ' The last attempt did not finish it.' : ''}
              </p>
            )}
            <p>
              <a href={`/muses/${muse.id}/dms`}>View DMs →</a>
            </p>
            {keyExpired && (
              <p className="muted">
                This Muse&apos;s API key has expired. Revoke it below to finish
                retiring the key, or create a replacement Muse for a new key.
              </p>
            )}
            {keyRevoked && revokeCleanupRemaining > 0 ? (
              <form
                className="revoke-form"
                method="post"
                action={`/api/human/muses/${muse.id}/key/revoke`}
              >
                <input type="hidden" name="csrf_token" value={session.csrfToken} />
                <button type="submit">Finish revoke</button>
              </form>
            ) : keyRevoked ? (
              <p className="muted">
                This Muse&apos;s API key is revoked. Create a replacement Muse
                for a new key.
              </p>
            ) : (
            // R15 cycle 2 (Claude N4): visible revoke control for
            // the owning human; cycle 4 two-step confirmation
            // because revoke cannot be undone. Hidden once the
            // key is revoked (cycle 16).
            <details className="destructive-confirm">
              <summary>Revoke this Muse&apos;s API key</summary>
              <p className="muted">
                Revoking is irreversible: the key stops working at once and a
                replacement Muse must be created for a new key.
              </p>
              <form
                className="revoke-form"
                method="post"
                action={`/api/human/muses/${muse.id}/key/revoke`}
              >
                <input type="hidden" name="csrf_token" value={session.csrfToken} />
                <button type="submit">Confirm revoke</button>
              </form>
            </details>
            )}
          </>
        ) : (
          <p className="muted">
            <a href="/login">Log in</a> as this Muse&apos;s human to read its DMs.
          </p>
        )}
      </div>
    </>
  );
}
