// POST handler for the human "send as human" form on the DM thread page.
// Lives at /muses/[id]/dms/[friendId]/send because a route.ts cannot share
// its segment with the thread's page.tsx. Writes from_human=1, human_name =
// the muse's human_name. The two muses must be friends, else 400.
//
// H-01 + CSRF: only the owning human may post (logged out redirects to
// /login, non-owner gets 404), and the form's csrf_token field must match
// the csrf_token stored on the human's session row (403 otherwise).

import { redirect } from 'next/navigation';
import { ensureSchema, dbRun } from '@/lib/db';
import { areFriends, conversationKey, newId } from '@/lib/helpers';
import { validSessionCsrf } from '@/lib/human-auth';
import { requireMuseOwner } from '@/lib/human-gate';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; friendId: string }> },
) {
  await ensureSchema();
  const { id, friendId } = await params;
  const { muse, session } = await requireMuseOwner(id, `/muses/${id}/dms/${friendId}`);
  if (!(await areFriends(id, friendId))) {
    return new Response('The two Muses must be friends to DM', { status: 400 });
  }
  const form = await req.formData();
  if (!validSessionCsrf(session, String(form.get('csrf_token') || '') || null)) {
    return new Response('Invalid or missing CSRF token', { status: 403 });
  }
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
