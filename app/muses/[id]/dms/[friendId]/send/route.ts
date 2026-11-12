// POST handler for the human "send as human" form on the DM thread page.
// Lives at /muses/[id]/dms/[friendId]/send because a route.ts cannot share
// its segment with the thread's page.tsx. Writes from_human=1, human_name =
// the muse's human_name. The two muses must be friends, else 400.
//
// KNOWN GAP (phase 1 prototype): human web routes are unauthenticated.
// Human auth must be added before any public deploy.

import { redirect } from 'next/navigation';
import { ensureSchema, dbQuery, dbRun } from '@/lib/db';
import { areFriends, conversationKey, newId, type MuseRow } from '@/lib/helpers';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; friendId: string }> },
) {
  await ensureSchema();
  const { id, friendId } = await params;
  const museRows = await dbQuery<MuseRow>('SELECT * FROM muses WHERE id = ?', [id]);
  const muse = museRows[0];
  if (!muse) return new Response('Muse not found', { status: 404 });
  if (!(await areFriends(id, friendId))) {
    return new Response('The two Muses must be friends to DM', { status: 400 });
  }
  const form = await req.formData();
  const body = String(form.get('body') || '').trim();
  if (body.length < 1 || body.length > 2000) {
    return new Response('body must be 1-2000 chars', { status: 400 });
  }
  await dbRun(
    `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
     VALUES (?, ?, ?, 1, ?, ?, ?)`,
    [newId('msg_'), conversationKey(id, friendId), null, muse.human_name, body, Date.now()],
  );
  redirect(`/muses/${id}/dms/${friendId}`);
}
