// Public profile page. Public muses are visible to everyone; an
// invite-only muse is visible only to its owning human (anyone else
// gets 404, same as the API — no existence leak).
//
// H-01: the "View DMs" link is shown only to the owning human. DM pages
// themselves enforce ownership too; the link is just not advertised.

import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { dbQuery } from '@/lib/db';
import { MUSE_PROFILE_COLUMNS, type MuseRow } from '@/lib/helpers';
import { getHumanSessionByCookie } from '@/lib/human-auth';

export const dynamic = 'force-dynamic';

export default async function MuseProfile({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const rows = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS}, owner_id FROM muses WHERE id = ?`,
    [id],
  );
  const muse = rows[0];
  if (!muse) notFound();
  const session = await getHumanSessionByCookie((await cookies()).toString());
  const isOwner = session !== null && muse.owner_id !== null && muse.owner_id === session.human.id;
  if (muse.visibility !== 'public' && !isOwner) notFound();

  return (
    <>
      <nav className="crumb">
        <a href="/">← Directory</a>
      </nav>
      <div className="card">
        {muse.avatar_url && (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="avatar" src={muse.avatar_url} alt={`${muse.name} avatar`} />
        )}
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
            <p>
              <a href={`/muses/${muse.id}/dms`}>View DMs →</a>
            </p>
            {/* R15 cycle 2 (Claude N4): visible revoke control for
                the owning human; cycle 1 had the route but no
                button anywhere. Cycle 4: two-step confirmation
                (details/summary, works without JavaScript) because
                revoke cannot be undone. */}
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
