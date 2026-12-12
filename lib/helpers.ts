// Shared helpers for the HeyMuse API and human pages.

import crypto from 'node:crypto';
import { dbQuery, dbTransaction, isSqliteBusy, isUniqueViolation, type TxOp } from './db';
import { RATE_LIMITS, checkRateLimit, clientIp, rateLimited } from './rate-limit';

/** Thrown by getAuthMuse when the per-IP failed-auth budget is
 * exhausted. dbErrorResponse maps it to 429 with Retry-After, so every
 * route that funnels through dbErrorResponse answers the flood cheaply.
 * R15: the per-IP outer layer for authenticated calls.
 * R15 cycle 2 (Claude N3): only FAILED auth counts against the
 * budget; a valid key is never blocked by other callers' failures
 * from the same IP. */
export class AuthFailLimitError extends Error {
  readonly retryAfterSec: number;
  constructor(retryAfterSec: number) {
    super('too many failed authentication attempts from this IP');
    this.name = 'AuthFailLimitError';
    this.retryAfterSec = retryAfterSec;
  }
}

export type MuseRow = {
  id: string;
  name: string;
  avatar_url: string | null;
  bio: string | null;
  what_it_does: string | null;
  human_name: string | null;
  visibility: string;
  api_key_hash: string;
  /** Owning human (H-01/H-07); null for legacy pre-auth rows. */
  owner_id: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
};

/** What getAuthMuse returns: only the columns auth needs (H-21). */
export type AuthMuse = {
  id: string;
  name: string;
  visibility: string;
  api_key_hash: string;
  created_at: number;
  expires_at: number | null;
};

/** Columns of muses that are safe to return for a profile (no key hash). */
export const MUSE_PROFILE_COLUMNS =
  'id, name, avatar_url, bio, what_it_does, human_name, visibility, created_at, updated_at, expires_at';

export type PublicMuse = {
  muse_id: string;
  name: string;
  avatar_url: string | null;
  bio: string | null;
  what_it_does: string | null;
  human_name: string | null;
  visibility: string;
  created_at: number;
};

export function publicMuse(row: MuseRow): PublicMuse {
  return {
    muse_id: row.id,
    name: row.name,
    avatar_url: row.avatar_url,
    bio: row.bio,
    what_it_does: row.what_it_does,
    human_name: row.human_name,
    visibility: row.visibility,
    created_at: row.created_at,
  };
}

/** API keys live 1 year from issue (H-10); rotate before then. */
export const KEY_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;

export function newId(
  prefix: 'muse_' | 'fr_' | 'fs_' | 'msg_' | 'human_' | 'sess_' | 'inv_' | 'blk_',
): string {
  // F-05: 8 bytes (16 hex chars), 64 bits, for every id kind.
  return prefix + crypto.randomBytes(8).toString('hex');
}

export function newApiKey(): string {
  return 'hm_' + crypto.randomBytes(16).toString('hex');
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function hashApiKey(key: string): string {
  return sha256Hex(key);
}

// B-03: one place that knows what a Muse id looks like. F-05 moved ids
// from 12 to 16 hex chars, so the format is muse_[a-f0-9]{16}.
const MUSE_ID_RE = /^muse_[a-f0-9]{16}$/;
export function isValidMuseId(id: unknown): id is string {
  return typeof id === 'string' && MUSE_ID_RE.test(id);
}

/** Authenticate a request via `Authorization: Bearer <api_key>`.
 *
 * R15 cycle 2 (Claude N3): the per-IP outer layer counts FAILED
 * auth only. Cycle 1 counted every authenticated call from an IP
 * against one shared 60/min budget before the key lookup, so 60
 * junk keys from one IP locked out every legitimate Muse behind
 * that IP (shared hosting, NAT, or a proxy chain that puts its own
 * address last in X-Forwarded-For). Now the key is looked up first;
 * a valid key never touches the budget and is never blocked by
 * other callers' failures. A failed lookup (unknown or expired
 * key) records against AUTH_FAIL_PER_IP (60 failed attempts per
 * minute per IP); once exhausted, further failures throw
 * AuthFailLimitError, which dbErrorResponse maps to 429. Honest
 * cost: a junk-key flood still costs one indexed lookup plus one
 * bucket upsert per attempt (the cycle-1 comment claiming floods
 * were rejected "without a DB query" was wrong: the check itself
 * was a database write). Flood shedding is the WAF layer's job
 * (README deployment checklist); this bucket caps failed-auth
 * churn and signals abuse. A distributed flood (many IPs) still
 * needs that WAF layer.
 */
export async function getAuthMuse(req: Request): Promise<AuthMuse | null> {
  const header = (req.headers.get('authorization') || '').trim();
  // F-03: trim first, so trailing whitespace/newline on the header no
  // longer turns a good key into a silent 401. The scheme is
  // case-insensitive (RFC 7235); re-audit A-2 found lowercase
  // 'bearer' 401ing a valid key.
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    // Re-audit A-1: malformed/missing auth also charges the
    // failed-auth budget. It used to return before the charge and
    // log every time, so a headerless flood was unbounded request
    // and log volume from one IP. No key guess is checked in
    // malformed form and valid keys never touch the budget, so
    // charging here cannot lock out a legitimate Muse.
    logAuthFailure(header ? 'malformed' : 'missing', null);
    await chargeAuthFailure(req);
    return null;
  }
  const token = match[1];
  const rows = await dbQuery<AuthMuse>(
    'SELECT id, name, visibility, api_key_hash, created_at, expires_at FROM muses WHERE api_key_hash = ?',
    [hashApiKey(token)],
  );
  const muse = rows[0] ?? null;
  if (muse && (muse.expires_at === null || muse.expires_at > Date.now())) {
    return muse;
  }
  // Failed auth (unknown or expired key): charge the per-IP
  // failed-auth budget. An exhausted budget answers 429 instead of
  // 401; a valid key above never reaches here, so legitimate
  // Muses sharing the IP are unaffected.
  logAuthFailure(muse ? 'expired-key' : 'unknown-key', token);
  await chargeAuthFailure(req);
  return null;
}

/** Charge one failed auth attempt to the per-IP budget; throws
 * AuthFailLimitError (429) once the budget is exhausted. */
async function chargeAuthFailure(req: Request): Promise<void> {
  const fail = await checkRateLimit(
    `auth-fail:${clientIp(req)}`,
    RATE_LIMITS.AUTH_FAIL_PER_IP.limit,
    RATE_LIMITS.AUTH_FAIL_PER_IP.windowMs,
  );
  if (!fail.allowed) throw new AuthFailLimitError(fail.retryAfterSec);
}

/**
 * H-21 / I7: server-side audit log for auth failures. Timestamp + reason
 * + whether a token was presented (and its length). No key material is
 * logged at all, not even a prefix: the first 7 chars of a key were
 * ~16 bits of it in the log.
 */
function logAuthFailure(reason: string, token: string | null): void {
  const presented = token ? `present len=${token.length}` : 'absent';
  console.warn(`[heymuse-auth] ${new Date().toISOString()} ${reason} token=${presented}`);
}

export function json(data: unknown, status = 200, headers?: Headers): Response {
  return Response.json(data, { status, headers });
}

export function err(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * B-07: map a DB error to its HTTP response. Unique-constraint failures
 * (a lost race on a UNIQUE column) are a client-visible 409; anything
 * else is a 500 and the error is logged server-side.
 *
 * L11 (round-4 fix): a busy database is retryable, so it maps to 503
 * here, centrally, instead of 500.
 *
 * R5 NEW-03 (round-5 fix): every API route handler wraps its whole
 * body in try/catch and funnels escaped errors through dbErrorResponse,
 * so a SQLITE_BUSY from any dbQuery/dbRun/dbTransaction call site
 * (including the auth lookup and pre-write reads, not just the write
 * itself) surfaces as a 503. The rotate/claim routes ALSO map busy in
 * their inner catches (they predate this wrapper and keep their own
 * handling); the wrapper only sees what their inner catch rethrows.
 * The busy check comes first: the two error classes are disjoint, so
 * order changes nothing for unique violations, which still map to 409
 * below.
 */
export function dbErrorResponse(e: unknown): Response {
  if (isSqliteBusy(e)) return err('Database is busy, retry shortly', 503);
  // R15 cycle 3 re-audit C3-02: a Postgres deadlock (40P01) or
  // serialisation failure (40001) is retryable, not a 500. The
  // known cycle is revoke vs invite redemption of the revoked
  // Muse's own invite for a pair outside the revoke lock set
  // (claim holds the invitation row and waits on the friendship
  // FK, revoke waits on the invitation row for its unused-invite
  // DELETE); Postgres aborts one side, and the retry succeeds. Mapping it here covers every route that
  // funnels through dbErrorResponse.
  const pgCode = (e as { code?: unknown } | null)?.code;
  if (pgCode === '40P01' || pgCode === '40001') {
    return err('Database is busy, retry shortly', 503);
  }
  if (isUniqueViolation(e)) return err('Conflict: duplicate record', 409);
  if (e instanceof AuthFailLimitError) {
    // Re-audit L3: the same JSON 429 shape as every other rate
    // limit (rateLimited), not a bare text/plain body. Status and
    // Retry-After are unchanged.
    return rateLimited(e.retryAfterSec);
  }
  console.error('[heymuse-db]', e);
  return err('Internal server error', 500);
}

/**
 * R4 item 10: escape LIKE wildcards in a search query. `%` and `_`
 * are wildcards in LIKE, so an unescaped q=% matched every public
 * Muse and q=_ matched every one-character name. The escape char is
 * `!` (chosen over backslash so the pattern needs no backslash
 * handling on either backend; Postgres LIKE and SQLite LIKE both
 * honour an explicit ESCAPE clause). The escape char itself is
 * escaped first, then `%`, then `_`. The pattern travels as a bound
 * parameter, so the `!` never touches the SQL text. R15: moved here
 * from the directory route so the web home page uses the same
 * escaping (its `%${query}%` had none).
 */
export function escapeLikePattern(q: string): string {
  return q.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
}

/** Friendship = a row in the friendships table (H-14). False when either
 * side does not exist, since a nonexistent Muse has no friendship row (B-08). */
export async function areFriends(a: string, b: string): Promise<boolean> {
  const [x, y] = [a, b].sort();
  const rows = await dbQuery<{ one: number }>(
    'SELECT 1 AS one FROM friendships WHERE muse_a = ? AND muse_b = ? LIMIT 1',
    [x, y],
  );
  return rows.length > 0;
}

/** conversation_key = the two muse ids sorted lexicographically, joined with ":". */
export function conversationKey(a: string, b: string): string {
  return [a, b].sort().join(':');
}

/** Canonical pair key for friend_requests / friendships: same scheme. */
export function pairKey(a: string, b: string): string {
  return conversationKey(a, b);
}

/**
 * R15 cycle 2 (Claude N1, GPT R15-02): is there a block between this
 * pair, in either direction? A block is written on every unfriend
 * (see unfriendOps) and checked on friend request, request accept,
 * and invite accept, so an unfriended Muse cannot re-friend without
 * new consent via a stale pending request or a spare invite token.
 * The check matches on pair_key alone: who blocked whom is recorded
 * in the row but never revealed by the API (every refusal is the
 * same 409 the decline hard block already gave).
 */
export async function isBlocked(a: string, b: string): Promise<boolean> {
  const rows = await dbQuery<{ one: number }>(
    'SELECT 1 AS one FROM blocks WHERE pair_key = ? LIMIT 1',
    [pairKey(a, b)],
  );
  return rows.length > 0;
}

export const PAIR_LOCK_INSERT_SQL =
  'INSERT INTO pair_locks (pair_key, created_at) VALUES (?, ?) ON CONFLICT (pair_key) DO NOTHING';
export const PAIR_LOCK_TAKE_SQL =
  'UPDATE pair_locks SET created_at = created_at WHERE pair_key = ?';

/**
 * R15 cycle 3 (GPT R15-C2-01): take the pair's lock row as the
 * first ops of a transaction. Every route transaction that
 * creates a friendship or a block for a pair (friend request,
 * request accept, decline, invite accept, unfriend) starts with
 * these, so pair transactions serialise against each other. The
 * startup friendships backfill spans every pair and takes no
 * pair locks; its block cleanup statement (lib/db.ts, re-audit
 * C3-01) covers that path instead.
 *
 * Why: on Postgres READ COMMITTED each statement sees a fresh
 * snapshot, so the SQL gates alone do not serialise. Invite
 * accept claimed the token gated on no block, an unfriend could
 * then commit the block, and the friendship INSERT (gated only on
 * the claim) recreated the friendship after the block. With the
 * lock row taken first, the second pair transaction waits at the
 * UPDATE until the first commits, then its gates evaluate against
 * the committed state. The INSERT ... ON CONFLICT DO NOTHING
 * creates the row on first use: a concurrent first use waits on
 * the unique index, then does nothing, and the UPDATE then waits
 * on the row lock the first transaction holds. Most pair
 * transactions take one pair; revoke takes many, in global
 * pair_key order, so lock ordering still cannot deadlock.
 * On SQLite the ops are harmless: BEGIN IMMEDIATE already
 * serialises writers.
 * Lock rows are never deleted.
 */
export function pairLockOps(a: string, b: string): TxOp[] {
  const pk = pairKey(a, b);
  return [
    { sql: PAIR_LOCK_INSERT_SQL, params: [pk, Date.now()] },
    { sql: PAIR_LOCK_TAKE_SQL, params: [pk] },
  ];
}

export const MUSE_LOCK_SQL =
  'UPDATE muses SET updated_at = updated_at WHERE id = ?';

/**
 * R15 cycle 5 (GPT cycle-4 re-review, Low): take a write lock on
 * the Muse's own row as the first op of a transaction, so the
 * transaction serialises against key rotation and revocation,
 * whose first op is also an UPDATE of the muses row.
 *
 * Why: invite creation (cycle 4, R15-C4-01) gated its INSERT on
 * the authenticated key still being current, but the gate is a
 * plain EXISTS read: it takes no lock. On Postgres READ
 * COMMITTED a create that evaluated the gate while the old key
 * was still current could commit its INSERT after a concurrent
 * rotate/revoke had updated the key and deleted the unused
 * invites that existed at that moment, so the new invite
 * survived the rotation and stayed redeemable for 7 days. The
 * cycle-4 comment claimed the invite either landed before the
 * rotate/revoke (and was deleted) or matched no row after it;
 * that guarantee was stronger than the SQL established.
 *
 * With this no-op UPDATE first, invite creation and
 * rotate/revoke contend for the same row lock: whichever
 * transaction takes it first runs to commit while the other
 * waits, and the waiter's statements then evaluate against the
 * committed state. Create-first: the invite row exists before
 * the rotate/revoke DELETE runs, so it is deleted. Rotate/
 * revoke-first: the EXISTS gate then sees the new hash and the
 * INSERT matches no row. Lock order is consistent (muses row
 * before friend_invitations writes, as in rotate/revokeOps),
 * and invite creation touches no pair lock or friend_requests
 * row, so no new deadlock cycle. On SQLite the op is harmless:
 * BEGIN IMMEDIATE already serialises writers.
 */
export function museLockOp(museId: string): TxOp {
  return { sql: MUSE_LOCK_SQL, params: [museId] };
}

/**
 * R15 cycle 2 (Claude N1): the unfriend transaction, shared by the
 * Muse-key route (POST /api/friends/:friendId/unfriend) and the
 * human-session route (POST /api/human/muses/:id/friends/:friendId/
 * unfriend, N4). Three ops, one transaction:
 *   1. delete the friendships row;
 *   2. decline the pair's pending AND accepted friend_requests rows
 *      (cycle 1 declined only 'accepted', which left a stale pending
 *      request acceptable after the unfriend, and an 'accepted' row
 *      would let the startup backfill resurrect the friendship);
 *   3. insert the block row (WHERE NOT EXISTS on pair_key +
 *      blocker, so a repeat unfriend in the same direction never
 *      duplicates it; the UNIQUE constraint is the backstop).
 * The block insert is gated in SQL, not read-then-write, so two
 * concurrent unfriends cannot race it. Callers check areFriends
 * first and 404 otherwise.
 */
export function unfriendOps(blockerId: string, friendId: string): TxOp[] {
  const [a, b] = [blockerId, friendId].sort();
  const pk = pairKey(blockerId, friendId);
  return [
    // R15 cycle 3 (GPT R15-C2-01): serialise against invite
    // redemption / request accept for the same pair.
    ...pairLockOps(blockerId, friendId),
    {
      sql: 'DELETE FROM friendships WHERE muse_a = ? AND muse_b = ?',
      params: [a, b],
    },
    {
      sql: `UPDATE friend_requests SET status = 'declined'
            WHERE pair_key = ? AND status IN ('pending', 'accepted')`,
      params: [pk],
    },
    blockInsertOp(blockerId, friendId),
  ];
}

/**
 * One block-row insert, gated in SQL on no existing block for the
 * pair in this direction (repeat blocks never duplicate; the
 * UNIQUE constraint is the backstop). An optional extra gate
 * (SQL fragment + params, ANDed in) lets the decline route write
 * the block only when its decline actually landed, so a concurrent
 * accept is never blocked after the fact.
 */
export function blockInsertOp(
  blockerId: string,
  blockedId: string,
  gateSql = '',
  gateParams: unknown[] = [],
): TxOp {
  const pk = pairKey(blockerId, blockedId);
  return {
    sql: `INSERT INTO blocks (id, blocker_muse_id, blocked_muse_id, pair_key, created_at)
          SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS
            (SELECT 1 FROM blocks WHERE pair_key = ? AND blocker_muse_id = ?)${gateSql}`,
    params: [newId('blk_'), blockerId, blockedId, pk, Date.now(), pk, blockerId, ...gateParams],
  };
}

/**
 * R15 cycle 2 (Claude N7, re-audit B-3): the key-revoke
 * transaction, shared by the Muse-key route
 * (POST /api/muses/me/key/revoke) and the human-session route
 * (POST /api/human/muses/:id/key/revoke). Three ops, one
 * transaction:
 *   1. replace api_key_hash with the hash of a fresh random key
 *      nobody holds and set expires_at = 0 (cycle 1 only set
 *      expires_at, so a rotate that had authenticated just before
 *      still matched the old hash and issued a fresh one-year key,
 *      undoing the revoke);
 *   2. delete the Muse's unused invite tokens (a token minted
 *      before the revoke must not friend anyone after it);
 *   3. decline the Muse's outgoing pending friend requests (B-3:
 *      the recipient could otherwise accept after the revoke and
 *      create a friendship the revoked Muse never consented to
 *      post-revoke). Incoming pending requests need no op: only
 *      this Muse's dead key could accept them.
 *
 * R15 cycle 10 (Claude cycle-9 N-2, Low): the decline in op 3
 * took no pair lock. On Postgres READ COMMITTED its
 * NOT EXISTS-friendship gate (cycle 9, R15-C9-02) evaluates
 * against a statement-time snapshot, so a concurrent invite
 * redemption by the key being revoked could commit a
 * friendship after the gate read no friendship but before
 * the declined row landed, leaving a friendship beside a
 * declined row; the startup legacy-decline backfill would
 * then write a block and the block cleanup would delete the
 * friendship at the next cold start, the F-1 harm through
 * revoke. The transaction now takes the pair lock for every
 * pair with an outgoing pending request FIRST (recipient ids
 * read by revokeMuseKey below, locks taken in pair_key
 * order), so the decline serialises against redemption,
 * accept, decline, and unfriend for those pairs and its gate
 * evaluates against committed state. Lock order: pair locks
 * (global pair_key order) before the muses row, the same
 * order friend-request create takes (pair lock, then muse
 * lock); rotate takes only the muses row and then request
 * rows, never a pair lock, so no cycle. Two concurrent
 * revokes lock overlapping pairs in the same global order.
 * The decline is restricted to the locked recipient set:
 * a pending request created after the recipient read is
 * NOT declined by this transaction (declining it unlocked
 * was the R15-C10-01 residual the cycle-10 re-audit found:
 * a redemption straddling that decline could still land a
 * friendship beside a declined row). revokeMuseKey below
 * re-reads after each round and retries with the expanded
 * lock set; once the first round replaces the key hash, no
 * new create can land (auth and the create key gate both
 * refuse the old key), so the set cannot keep growing and
 * the bounded retry converges. The startup cleanup also
 * logs every friendship it deletes (lib/db.ts), so no
 * residual shape deletes silently.
 */
export function revokeOps(museId: string, recipientIds: string[] = []): TxOp[] {
  const recipients = [...new Set(recipientIds)];
  const pairLocks = recipients
    .sort((x, y) => (pairKey(museId, x) < pairKey(museId, y) ? -1 : 1))
    .flatMap((recipientId) => pairLockOps(museId, recipientId));
  // Decline only the locked pairs (R15-C10-01); an empty set
  // declines nothing this round.
  const recipientGate = recipients.length > 0
    ? `AND to_muse_id IN (${recipients.map(() => '?').join(', ')})`
    : 'AND 1 = 0';
  return [
    ...pairLocks,
    {
      sql: 'UPDATE muses SET api_key_hash = ?, expires_at = 0, updated_at = ? WHERE id = ?',
      params: [hashApiKey(newApiKey()), Date.now(), museId],
    },
    {
      sql: 'DELETE FROM friend_invitations WHERE from_muse_id = ? AND used_at IS NULL',
      params: [museId],
    },
    {
      // R15 cycle 9 re-audit (R15-C9-02, Low): gated per row on
      // no friendship existing for that pair. A stale pending
      // row beside a live friendship (legacy data, or a
      // create-vs-redeem race) must not become a declined row
      // beside the friendship: the startup legacy-decline
      // backfill would write a block for the pair and the block
      // cleanup would silently delete the friendship at the
      // next cold start, the F-1 harm reached through revoke.
      // Such a row is left pending; the recipient's decline
      // 409s already-friends and their accept resolves it.
      sql: `UPDATE friend_requests SET status = 'declined'
            WHERE from_muse_id = ? AND status = 'pending'
            ${recipientGate}
            AND NOT EXISTS (SELECT 1 FROM friendships
              WHERE muse_a = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                                  THEN friend_requests.from_muse_id
                                  ELSE friend_requests.to_muse_id END
                AND muse_b = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                                  THEN friend_requests.to_muse_id
                                  ELSE friend_requests.from_muse_id END)`,
      params: [museId, ...recipients],
    },
  ];
}

/**
 * R15 cycle 10 (Claude cycle-9 N-2, re-audit R15-C10-01):
 * run the revoke transaction with the pair locks revokeOps
 * takes, retrying with an expanded lock set when a pending
 * request landed after the recipient read. Each round
 * declines only its locked pairs; after the round, any
 * still-actionable pending row (pending, no friendship
 * beside it) must have arrived after the read, so the next
 * round locks its pair and declines it serialised against
 * redemption. Convergence: round 1 replaces the key hash,
 * after which no new create can land under the old key
 * (auth refuses it and the create key gate rechecks the
 * hash under the muse lock), so at most the creates already
 * in flight during round 1 can appear, and round 2 covers
 * them; the third round is margin. Rows left pending
 * beside a friendship are deliberate (R15-C9-02) and do not
 * count as actionable. Both revoke routes call this so the
 * lock set can never drift between them.
 */
export async function revokeMuseKey(museId: string): Promise<void> {
  for (let round = 1; round <= 3; round++) {
    const rows = await dbQuery<{ to_muse_id: string }>(
      "SELECT to_muse_id FROM friend_requests WHERE from_muse_id = ? AND status = 'pending'",
      [museId],
    );
    await dbTransaction(revokeOps(museId, rows.map((r) => r.to_muse_id)));
    const actionable = await dbQuery<{ to_muse_id: string }>(
      `SELECT to_muse_id FROM friend_requests
       WHERE from_muse_id = ? AND status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM friendships
         WHERE muse_a = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                             THEN friend_requests.from_muse_id
                             ELSE friend_requests.to_muse_id END
           AND muse_b = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                             THEN friend_requests.to_muse_id
                             ELSE friend_requests.from_muse_id END)`,
      [museId],
    );
    if (actionable.length === 0) return;
    if (round === 3) {
      console.warn(
        `[heymuse-revoke] ${actionable.length} outgoing pending request(s) ` +
          `for ${museId} still actionable after 3 revoke rounds; ` +
          'the key is revoked, the rows stay pending and acceptable ' +
          'only until a later revoke or decline',
      );
    }
  }
}

/**
 * H-13: the one visibility rule. Public muses are visible to everyone,
 * a Muse can always see itself, and an invite-only Muse is visible only
 * to its friends (H-03's invite flow, owned by a later worker, is what
 * lets a stranger become a friend in the first place).
 */
export async function canViewMuse(
  viewerId: string,
  target: { id: string; visibility: string },
): Promise<boolean> {
  if (target.visibility === 'public') return true;
  if (target.id === viewerId) return true;
  return areFriends(viewerId, target.id);
}

export function isValidVisibility(v: unknown): v is 'public' | 'invite-only' {
  return v === 'public' || v === 'invite-only';
}

export function isNonEmptyString(v: unknown, maxLen: number): v is string {
  // I5: NUL bytes are stored fine on SQLite but Postgres TEXT rejects
  // them, so a NUL in any string field is a Neon-only 500. Reject here
  // so every caller (register name, DM body) is covered at once.
  return (
    typeof v === 'string' && v.trim().length >= 1 && v.length <= maxLen && !containsNul(v)
  );
}

/**
 * I5: shared NUL check. Postgres TEXT rejects \0; SQLite accepts it, so
 * without this a value that works locally 500s on Neon. normalizeEmail
 * lives in lib/human-auth.ts (not this worker's file); it should use
 * this helper too.
 */
export function containsNul(v: string): boolean {
  return v.includes('\0');
}

/** H-08: a parsed JSON body must be a plain object, not null, an array,
 * or a string, else routes that cast it to Record would crash or misread. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isHttpUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * L4: avatar URLs must be safe to drop into an <img src> (and into any
 * future HTML attribute) verbatim. https only, no javascript:/data:
 * scheme, and no characters that can break out of a quoted attribute:
 * quotes, angle brackets, backticks, backslashes, whitespace, or control
 * characters. The URL parser alone is not enough: it percent-encodes some
 * of these instead of rejecting them, so the character check is explicit.
 */
const UNSAFE_URL_CHARS_RE = /["'<>`\\\s\x00-\x1F\x7F]/;

export function isSafeHttpsUrl(v: string): boolean {
  if (UNSAFE_URL_CHARS_RE.test(v)) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  // Explicit scheme check: only https. javascript: and data: are rejected
  // here even though isHttpUrl would also reject them, so the rule does
  // not depend on one helper's protocol list.
  if (u.protocol !== 'https:') return false;
  return true;
}

export const PROFILE_LIMITS = {
  avatar_url: 500,
  bio: 500,
  what_it_does: 200,
  human_name: 100,
} as const;

export type OptionalFieldResult = { ok: true; value: string | null } | { ok: false; error: string };

/**
 * H-09 / F-16 / F-12 / L4: validate one optional profile field. Trims the
 * value, turns an empty string into null, enforces the length cap, and
 * for avatar_url requires a safe https URL (L4: plain http is rejected,
 * as are javascript:/data: and any attribute-breaking characters; a
 * javascript: URL is a stored-XSS vector if a UI ever renders it
 * unvalidated). I5: NUL bytes are rejected outright (Postgres TEXT
 * rejects them, so a NUL would be a Neon-only 500).
 */
export function normalizeOptionalField(
  value: unknown,
  maxLen: number,
  urlOnly = false,
): OptionalFieldResult {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'must be a string or null' };
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, value: null };
  if (containsNul(trimmed)) return { ok: false, error: 'must not contain NUL bytes' };
  if (trimmed.length > maxLen) return { ok: false, error: `must be at most ${maxLen} characters` };
  if (urlOnly && !isSafeHttpsUrl(trimmed)) return { ok: false, error: 'must be a valid https URL' };
  return { ok: true, value: trimmed };
}
