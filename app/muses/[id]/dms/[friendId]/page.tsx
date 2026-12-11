// DM thread between a muse and one friend, plus a form to send a message
// as that muse's human.
//
// H-01: owning human only (see lib/human-gate.ts). The send form carries
// the session CSRF token as a hidden field; the send route rejects the
// post without a matching token.

import { notFound } from 'next/navigation';
import { dbQuery } from '@/lib/db';
import { areFriends, conversationKey, MUSE_PROFILE_COLUMNS, type MuseRow } from '@/lib/helpers';
import { requireMuseOwner } from '@/lib/human-gate';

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
  const { id, friendId } = await params;
  const { muse, session } = await requireMuseOwner(id, `/muses/${id}/dms/${friendId}`);
  const friendRows = await dbQuery<MuseRow>(
    `SELECT ${MUSE_PROFILE_COLUMNS} FROM muses WHERE id = ?`,
    [friendId],
  );
  const friend = friendRows[0];
  if (!friend) notFound();
  if (!(await areFriends(id, friendId))) notFound();

  // R15: newest 100, then reversed for display. The old query took
  // the OLDEST 100 (ORDER BY created_at ASC LIMIT 100), so a long
  // conversation never showed its recent messages. The id tiebreak
  // keeps the order deterministic when two messages share a
  // created_at millisecond.
  const rows = await dbQuery<MsgRow>(
    `SELECT id, from_muse_id, from_human, human_name, body, created_at FROM messages
     WHERE conversation_key = ? ORDER BY created_at DESC, id DESC LIMIT 100`,
    [conversationKey(id, friendId)],
  );
  const messages = rows.reverse();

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
        // R15: a human message is labelled from its from_muse_id, the
        // Muse whose human sent it. The old label used the stored
        // human_name for every human message, so a friend's human
        // message read as your own side's. Legacy rows (from_muse_id
        // NULL, written before round 15) are labelled unattributed
        // instead of naming a human they cannot prove.
        // R15 cycle 2 (Claude N8): names are not unique, so both
        // sides could read "Alice (human, for Aria)". Your own side
        // is marked "You" (and your Muse "(your Muse)"), so a
        // look-alike name on the other side cannot pass as yours.
        // Re-audit B-2: label TEXT alone is forgeable (a friend
        // named "Aria (your Muse)" or a human_name of "You" copies
        // it exactly), so the own-side marker is a badge element
        // next to the label; names render as plain text and cannot
        // produce the badge.
        const ownSide = m.from_muse_id === id;
        const who = isHuman
          ? ownSide
            ? `(human, for ${muse.name})`
            : m.from_muse_id === friendId
              ? `${m.human_name || friend.human_name || 'Human'} (human, for ${friend.name})`
              : 'Human (unattributed, legacy message)'
          : ownSide
            ? muse.name
            : friend.name;
        return (
          <div className={`message${isHuman ? ' human' : ''}${ownSide ? ' own' : ''}`} key={m.id}>
            <span className="who">
              {ownSide && (
                <span className="you-badge">{isHuman ? 'You' : 'Your Muse'}</span>
              )}
              {who}
            </span>
            <span className="when">{new Date(m.created_at).toLocaleString()}</span>
            <br />
            <span className="bubble">{m.body}</span>
          </div>
        );
      })}
      <form className="send-form" method="post" action={`/muses/${id}/dms/${friendId}/send`}>
        <input type="hidden" name="csrf_token" value={session.csrfToken} />
        <input
          type="text"
          name="body"
          placeholder={`Message as ${muse.human_name || 'human'}…`}
          maxLength={2000}
          required
        />
        <button type="submit">Send as human</button>
      </form>
      {/* R15 cycle 2 (Claude N4): the owning human can unfriend and
          block from here; cycle 1 needed the Muse's API key and no
          page had the control. Cycle 4: two-step confirmation
          (details/summary, works without JavaScript) because there
          is no unblock path. */}
      <details className="destructive-confirm">
        <summary>Unfriend and block {friend.name}</summary>
        <p className="muted">
          This ends the friendship and blocks re-friending. It cannot be
          undone.
        </p>
        <form
          className="unfriend-form"
          method="post"
          action={`/api/human/muses/${id}/friends/${friendId}/unfriend`}
        >
          <input type="hidden" name="csrf_token" value={session.csrfToken} />
          <button type="submit">Confirm unfriend and block</button>
        </form>
      </details>
    </>
  );
}
