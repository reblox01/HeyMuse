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

  // Friendships is the source of truth (H-14), same as the API DM list.
  const friends = await dbQuery<{
    friend_id: string;
    friend_name: string;
    friend_avatar_url: string | null;
  }>(
    `SELECT
       CASE WHEN f.muse_a = ? THEN f.muse_b ELSE f.muse_a END AS friend_id,
       m.name AS friend_name, m.avatar_url AS friend_avatar_url
     FROM friendships f
     JOIN muses m ON m.id = CASE WHEN f.muse_a = ? THEN f.muse_b ELSE f.muse_a END
     WHERE f.muse_a = ? OR f.muse_b = ?`,
    [id, id, id, id],
  );

  // One query for every conversation's last message (F-08 pattern).
  const keys = friends.map((f) => conversationKey(id, f.friend_id));
  const lastByKey = new Map<string, { body: string; created_at: number }>();
  if (keys.length > 0) {
    const placeholders = keys.map(() => '?').join(', ');
    const lasts = await dbQuery<{ conversation_key: string; body: string; created_at: number }>(
      `SELECT conversation_key, body, created_at FROM (
         SELECT m.conversation_key, m.body, m.created_at,
                ROW_NUMBER() OVER (
                  PARTITION BY m.conversation_key
                  ORDER BY m.created_at DESC, m.id DESC
                ) AS rn
         FROM messages m
         WHERE m.conversation_key IN (${placeholders})
       ) WHERE rn = 1`,
      keys,
    );
    for (const row of lasts) lastByKey.set(row.conversation_key, row);
  }

  const conversations = friends.map((f) => ({
    ...f,
    last: lastByKey.get(conversationKey(id, f.friend_id)) ?? null,
  }));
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
