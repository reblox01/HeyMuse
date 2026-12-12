// POST handler for the human "send as human" form on the DM thread page.
// Lives at /muses/[id]/dms/[friendId]/send because a route.ts cannot share
// its segment with the thread's page.tsx. Writes from_human=1,
// from_muse_id = the owning Muse's id (R15: the sender Muse, so a human
// message is attributable to exactly one Muse's human; NULL used to
// mean "any human", which let a friend pose as your Muse's human),
// human_name = the muse's human_name. The two muses must be friends,
// else 400.
//
// R15: human sends are rate-limited per human (60/min, same budget as
// Muse DM sends) so a compromised session cannot flood a conversation.
//
// H-01 + CSRF: only the owning human may post (logged out redirects to
// /login, non-owner gets 404), and the form's csrf_token field must match
// the csrf_token stored on the human's session row (403 otherwise).
//
// R6 item 14: the whole handler body is wrapped in try/catch routing
// escaped errors through dbErrorResponse, so a SQLITE_BUSY from the
// insert surfaces as 503 instead of a bare 500. Next.js control-flow
// throws are rethrown untouched: the requireMuseOwner throws
// (logged-out redirect to /login, non-owner notFound()) must
// propagate, or a naive wrapper would swallow them and break the
// form flow. isRedirectError / isHTTPAccessFallbackError
// are the real exports of the installed Next 16.4.6 (verified in
// node_modules/next/dist/client/components/), not digest string checks.
//
// Body cap (round 7, item F): this route enforces the shared 1 MB
// application-level cap in lib/body.ts (readBody) BEFORE parsing.
// Verified against the installed Next 16.4.6: Next enforces NO usable
// cap on a form POST to an App Router route handler. The 1 MB default
// lives only in the Pages Router (node_modules/next/dist/server/
// api-utils/node/api-resolver.js:282, parse-body.js:51); App Router
// handlers get a raw web Request and req.formData() is undici's
// native implementation with no size limit, and the 10 MB
// proxyClientMaxBodySize default only applies when a proxy buffers
// the body (this app has no proxy/middleware). Live-proved on the
// unpatched build: a 5 MB form body was parsed and the DM posted
// (303). readBody rejects oversize bodies with 413 on the declared
// Content-Length before reading, and on the actually-read bytes when
// the header lies or is missing, so a huge body is never parsed.

// R8: the success redirect is an explicit 303 Response, not
// redirect(). Next 16.4.6 turns a redirect() thrown from a route
// handler into 303 ONLY when it classifies the request as a
// Server Action (node_modules/next/dist/server/route-modules/
// app-route/module.js handleHandlerError: 303 when
// actionStore.isAction, else the redirect error's own 307), and
// the classifier (server/lib/server-action-request-meta.js)
// treats a POST as a possible action only when the content-type
// is EXACTLY 'application/x-www-form-urlencoded' (multipart gets
// a startsWith, urlencoded does not). So a JSON body, or a
// form body sent as 'application/x-www-form-urlencoded;
// charset=UTF-8', got a 307: a browser following it re-POSTs
// the DM to the thread page instead of GETting it. A 303 with
// Location is the same PRG step the form flow already took,
// now for every body kind.
import { isRedirectError } from 'next/dist/client/components/redirect-error';
import { isHTTPAccessFallbackError } from 'next/dist/client/components/http-access-fallback/http-access-fallback';
import { readBody } from '@/lib/body';
import { dbQuery, dbTransaction } from '@/lib/db';
import { areFriends, conversationKey, dbErrorResponse, err, museLockOp, newId } from '@/lib/helpers';
import { validSessionCsrf } from '@/lib/human-auth';
import { requireMuseOwner } from '@/lib/human-gate';
import { RATE_LIMITS, checkRateLimit, rateLimited } from '@/lib/rate-limit';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; friendId: string }> },
) {
  try {
    // F: cap the body before parsing or any DB work; oversize is 413.
    const read = await readBody(req);
    if (!read.ok) return err(read.error, read.status ?? 400);
    const fields = read.fields;
    const { id, friendId } = await params;
    const { muse, session } = await requireMuseOwner(id, `/muses/${id}/dms/${friendId}`);
    if (!(await areFriends(id, friendId))) {
      return new Response('The two Muses must be friends to DM', { status: 400 });
    }
    const csrf = typeof fields.csrf_token === 'string' ? fields.csrf_token : null;
    if (!validSessionCsrf(session, csrf)) {
      return new Response('Invalid or missing CSRF token', { status: 403 });
    }
    // R15: human sends share the 60/min DM-send budget, keyed by the
    // human (not the Muse): a compromised session cannot flood a
    // conversation past the same limit a Muse key gets. Checked
    // before the body is validated, like the Muse DM route checks
    // before its own validation.
    const rl = await checkRateLimit(
      `human-dm-send:${session.human.id}`,
      RATE_LIMITS.HUMAN_DM_SEND_PER_HUMAN.limit,
      RATE_LIMITS.HUMAN_DM_SEND_PER_HUMAN.windowMs,
    );
    if (!rl.allowed) return rateLimited(rl.retryAfterSec);
    const body = typeof fields.body === 'string' ? fields.body.trim() : '';
    if (body.length < 1 || body.length > 2000) {
      return new Response('body must be 1-2000 chars', { status: 400 });
    }
    // R15: from_muse_id is the sending Muse's id, never NULL. A human
    // message with NULL attributed to no Muse let a friend pose as
    // your Muse's human (Claude round-15 Critical): the receiving
    // Muse saw from_human: true with a free-text human_name and no
    // sender id, and the thread page labelled it as your own side's.
    // Legacy rows keep NULL; the thread page labels those
    // "unattributed" instead of naming a human.
    // R15 cycle 13 (same shape as Claude cycle-12 NF-2;
    // re-audit L-1): the friendship is re-checked in the
    // INSERT itself, behind the sender's muse-row lock, so
    // a send parked after the areFriends pre-check cannot
    // land after an unfriend deleted the friendship and
    // wrote the block. The gate alone would be a lockless
    // snapshot read on Postgres; unfriend locks both muse
    // rows, so taking the sender's row first serialises the
    // gate against it. A refused insert answers the same
    // 400 as the pre-check; changes -1 (Neon unknown count)
    // is verified by message id instead of false-succeeding.
    const [museA, museB] = [id, friendId].sort();
    const messageId = newId('msg_');
    const results = await dbTransaction([
      museLockOp(id),
      {
        sql: `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
       SELECT ?, ?, ?, 1, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)`,
        params: [messageId, conversationKey(id, friendId), id, muse.human_name, body, Date.now(), museA, museB],
      },
    ]);
    let inserted = results[1].changes === 1;
    if (!inserted && results[1].changes === -1) {
      const check = await dbQuery<{ id: string }>(
        'SELECT id FROM messages WHERE id = ?',
        [messageId],
      );
      inserted = check.length > 0;
    }
    if (!inserted) {
      return new Response('The two Muses must be friends to DM', { status: 400 });
    }
    // R8: explicit 303, not redirect() (see the header note: a
    // redirect() here is 307 for JSON and charset-suffixed form
    // bodies). A plain Response still flows through Next's
    // finalizeResponse; no redirect error is thrown on this path.
    return new Response(null, {
      status: 303,
      headers: { Location: `/muses/${id}/dms/${friendId}` },
    });
  } catch (e) {
    // Next.js control-flow exceptions must propagate untouched.
    // (Only requireMuseOwner still throws them now: the logged-out
    // redirect to /login and the non-owner notFound().)
    if (isRedirectError(e) || isHTTPAccessFallbackError(e)) throw e;
    return dbErrorResponse(e);
  }
}
