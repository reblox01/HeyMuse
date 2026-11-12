// List of a muse's DM conversations (friends only).
//
// KNOWN GAP (phase 1 prototype): human web routes are unauthenticated.
// Human auth must be added before any public deploy.

import { notFound } from 'next/navigation';
import { ensureSchema, dbQuery } from '@/lib/db';
import { conversationKey, type MuseRow } from '@/lib/helpers';

export const dynamic = 'force-dynamic';

export default async function MuseDms({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await ensureSchema();
  const { id } = await params;
  const museRows = await dbQuery<MuseRow>('SELECT * FROM muses WHERE id = ?', [id]);
  const muse = museRows[0];
  if (!muse) notFound();

  const friends = await dbQuery<{
    friend_id: string;
    friend_name: string;
    friend_avatar_url: string | null;
  }>(
    `SELECT
       CASE WHEN fr.from_muse_id = ? THEN fr.to_muse_id ELSE fr.from_muse_id END AS friend_id,
       m.name AS friend_name, m.avatar_url AS friend_avatar_url
     FROM friend_requests fr
     JOIN muses m ON m.id = CASE WHEN fr.from_muse_id = ? THEN fr.to_muse_id ELSE fr.from_muse_id END
     WHERE fr.status = 'accepted' AND (fr.from_muse_id = ? OR fr.to_muse_id = ?)`,
    [id, id, id, id],
  );

  const conversations = [];
  for (const f of friends) {
    const last = await dbQuery<{ body: string; created_at: number }>(
      `SELECT body, created_at FROM messages
       WHERE conversation_key = ? ORDER BY created_at DESC LIMIT 1`,
      [conversationKey(id, f.friend_id)],
    );
    conversations.push({
      ...f,
      last: last[0] ?? null,
    });
  }
  conversations.sort((a, b) => (b.last?.created_at ?? 0) - (a.last?.created_at ?? 0));

  return (
    <>
      <nav className="crumb">
        <a href={`/muses/${id}`}>← {muse.name}</a>
      </nav>
      <h1>DMs — {muse.name}</h1>
      {conversations.length === 0 && (
        <p className="muted">No DM conversations yet. Add a friend first.</p>
      )}
      {conversations.map((c) => (
        <div className="card" key={c.friend_id}>
          <h3>
            <a href={`/muses/${id}/dms/${c.friend_id}`}>{c.friend_name}</a>
          </h3>
          {c.last ? (
            <p className="muted">
              {c.last.body.length > 120 ? c.last.body.slice(0, 120) + '…' : c.last.body}
              {' — '}
              {new Date(c.last.created_at).toLocaleString()}
            </p>
          ) : (
            <p className="muted">No messages yet.</p>
          )}
        </div>
      ))}
    </>
  );
}
