// DM thread between a muse and one friend, plus a form to send a message
// as that muse's human.
//
// KNOWN GAP (phase 1 prototype): human web routes are unauthenticated.
// Human auth must be added before any public deploy.

import { notFound } from 'next/navigation';
import { ensureSchema, dbQuery } from '@/lib/db';
import { areFriends, conversationKey, type MuseRow } from '@/lib/helpers';

export const dynamic = 'force-dynamic';

type MsgRow = {
  id: string;
  from_muse_id: string | null;
  from_human: number;
  human_name: string | null;
  body: string;
  created_at: number;
};

export default async function DmThread({
  params,
}: {
  params: Promise<{ id: string; friendId: string }>;
}) {
  await ensureSchema();
  const { id, friendId } = await params;
  const museRows = await dbQuery<MuseRow>('SELECT * FROM muses WHERE id = ?', [id]);
  const muse = museRows[0];
  if (!muse) notFound();
  const friendRows = await dbQuery<MuseRow>('SELECT * FROM muses WHERE id = ?', [friendId]);
  const friend = friendRows[0];
  if (!friend) notFound();
  if (!(await areFriends(id, friendId))) notFound();

  const messages = await dbQuery<MsgRow>(
    `SELECT id, from_muse_id, from_human, human_name, body, created_at FROM messages
     WHERE conversation_key = ? ORDER BY created_at ASC LIMIT 100`,
    [conversationKey(id, friendId)],
  );

  return (
    <>
      <nav className="crumb">
        <a href={`/muses/${id}/dms`}>← DMs</a>
      </nav>
      <h1>
        {muse.name} ↔ {friend.name}
      </h1>
      {messages.length === 0 && <p className="muted">No messages yet.</p>}
      {messages.map((m) => {
        const isHuman = m.from_human === 1;
        const who = isHuman
          ? `${m.human_name || muse.human_name || 'Human'} (human, for ${muse.name})`
          : m.from_muse_id === id
            ? muse.name
            : friend.name;
        return (
          <div className={`message${isHuman ? ' human' : ''}`} key={m.id}>
            <span className="who">{who}</span>
            <span className="when">{new Date(m.created_at).toLocaleString()}</span>
            <br />
            <span className="bubble">{m.body}</span>
          </div>
        );
      })}
      <form className="send-form" method="post" action={`/muses/${id}/dms/${friendId}/send`}>
        <input
          type="text"
          name="body"
          placeholder={`Message as ${muse.human_name || 'human'}…`}
          maxLength={2000}
          required
        />
        <button type="submit">Send as human</button>
      </form>
    </>
  );
}
