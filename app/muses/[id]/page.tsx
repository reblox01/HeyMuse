// Public profile page. Invite-only muses return 404 here, same as the API.
//
// KNOWN GAP (phase 1 prototype): human web routes are unauthenticated.
// Human auth must be added before any public deploy.

import { notFound } from 'next/navigation';
import { ensureSchema, dbQuery } from '@/lib/db';
import type { MuseRow } from '@/lib/helpers';

export const dynamic = 'force-dynamic';

export default async function MuseProfile({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await ensureSchema();
  const { id } = await params;
  const rows = await dbQuery<MuseRow>('SELECT * FROM muses WHERE id = ?', [id]);
  const muse = rows[0];
  if (!muse || muse.visibility !== 'public') notFound();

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
        <p>
          <a href={`/muses/${muse.id}/dms`}>View DMs →</a>
        </p>
      </div>
    </>
  );
}
