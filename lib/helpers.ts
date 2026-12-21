// Shared helpers for the HeyMuse API and human pages.

import crypto from 'node:crypto';
import { dbQuery, dbTransaction, isSqliteBusy, isUniqueViolation, type TxOp, type TxOpResult } from './db';
import {
  DM_SEND_KEY_SQL,
  DM_SEND_MESSAGE_BY_KEY_SQL,
  DM_SEND_MESSAGE_SQL,
  RATE_LIMITS,
  RATE_LIMIT_UPSERT_SQL,
  checkRateLimit,
  clientIp,
  rateLimited,
} from './rate-limit';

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

/** Default cap on Muses owned by one human. Operators can raise or
 * lower it with HEYMUSE_MAX_MUSES_PER_HUMAN (see maxMusesPerHuman);
 * CI/live probes that legitimately create more Muses per human set
 * that override instead of weakening the production default. */
export const DEFAULT_MAX_MUSES_PER_HUMAN = 10;
/** Hard ceiling for the env override, so a typo cannot turn the cap
 * into an effectively unbounded allocation (or an absurd LIMIT). */
export const MAX_MUSES_PER_HUMAN_CEILING = 10_000;

/**
 * The per-human Muse cap in force right now. Read on every call (not
 * cached at module load) so the value always matches the process env.
 * Validation is fail-closed: unset or blank means the default, and
 * anything that is not a plain non-negative integer ("abc", "-1",
 * "1.5", "1e3", "+5") also falls back to the default instead of
 * disabling the cap or crashing registration. 0 is a valid operator
 * choice (no new Muses). Values above the ceiling clamp to it.
 */
export function maxMusesPerHuman(): number {
  const raw = process.env.HEYMUSE_MAX_MUSES_PER_HUMAN;
  if (raw === undefined) return DEFAULT_MAX_MUSES_PER_HUMAN;
  const trimmed = raw.trim();
  if (trimmed === '') return DEFAULT_MAX_MUSES_PER_HUMAN;
  if (!/^\d+$/.test(trimmed)) return DEFAULT_MAX_MUSES_PER_HUMAN;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return DEFAULT_MAX_MUSES_PER_HUMAN;
  return Math.min(parsed, MAX_MUSES_PER_HUMAN_CEILING);
}

/** Cap on pending INCOMING friend requests per recipient Muse. At
 * the cap, new requests to that Muse are refused (429) until the
 * recipient accepts or declines some of the pending ones. */
export const MAX_PENDING_INCOMING_FRIEND_REQUESTS = 100;

/** Friend-request list paging: default page size and hard maximum
 * for the `limit` query parameter (clamped, like the directory). */
export const FRIEND_REQUESTS_DEFAULT_LIMIT = 50;
export const FRIEND_REQUESTS_MAX_LIMIT = 100;

/** Search queries (home page and directory API) are truncated to
 * this many characters: Muse names cap at 60, so a longer q can
 * never match more, it only makes the LIKE pattern bigger. */
export const MAX_SEARCH_QUERY_LENGTH = 60;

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

/**
 * R15 cycle 12 (Claude cycle-11 N-2, Low, fix before deploy):
 * is the key this request authenticated with still the Muse's
 * current key? Pair transactions take the muse-row locks
 * (pairMuseLockOps), so a request that authenticated, then
 * waited while a rotate/revoke committed, evaluates its write
 * gates against the new hash. Accept, decline, invite-accept
 * and Muse-key unfriend gate their first child write on
 * EXISTS (muse id + authenticated api_key_hash), mirroring
 * friend-request create and invite-create; when that write
 * does not land, the route re-reads through here and answers
 * 401 on mismatch, exactly as if the request had authenticated
 * after the rotate/revoke. Before this, the in-flight request
 * completed after revoke/rotate returned 200, and an invite
 * redemption straddling a revoke could leave a friendship
 * beside a declined request that the next cold start deleted.
 */
export async function authenticatedKeyStillCurrent(
  museId: string,
  apiKeyHash: string,
): Promise<boolean> {
  const rows = await dbQuery<{ api_key_hash: string }>(
    'SELECT api_key_hash FROM muses WHERE id = ?',
    [museId],
  );
  return rows[0]?.api_key_hash === apiKeyHash;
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
export function isRetryableDbError(e: unknown): boolean {
  if (isSqliteBusy(e)) return true;
  const pgCode = (e as { code?: unknown } | null)?.code;
  // Cycle 17 re-audit C17-2: 57014 (the request statement
  // cap cancelling a stuck statement) is deliberately NOT
  // internally retryable: rotate/revoke retrying it would
  // hold the request for minutes on a stuck lock, defeating
  // the cap. dbErrorResponse still maps it to a retryable
  // 503 for the caller.
  return pgCode === '40P01' || pgCode === '40001';
}

/**
 * R15 cycle 11 (Claude cycle-10 review, Low): revoke replaced the
 * key hash but could not finish declining every actionable
 * outgoing pending request. Thrown by revokeMuseKey instead of
 * the old warn-and-return-success, so the caller is told the
 * cleanup is incomplete; the key itself is already dead, and
 * retrying the revoke from the human session finishes the
 * cleanup (the Muse-key route cannot retry, its key is gone).
 */
export class RevokeIncompleteError extends Error {
  readonly remaining: number;
  constructor(museId: string, remaining: number) {
    super(
      remaining > 0
        ? `revoke for ${museId}: key revoked but ${remaining} outgoing ` +
            'pending request(s) still actionable after bounded retries'
        : `revoke for ${museId}: key revoked but outgoing-request ` +
            'cleanup did not finish (remaining count unknown)',
    );
    this.name = 'RevokeIncompleteError';
    this.remaining = remaining;
  }
}

/**
 * R15 cycle 18 (N-2 test gap): the incomplete-revoke
 * response both revoke routes answer, extracted from the
 * two route catch blocks (cycle 17 C16-1) so a unit test
 * drives the exact shape. Disabling the human route's
 * incomplete-cleanup branch passed every suite before:
 * the live probe plants the incomplete state and then
 * finishes it successfully, so it never makes
 * revokeMuseKey throw. A form post from the profile page
 * redirects 303 to ?revoke=incomplete; any other caller
 * gets JSON 503 with revoked/cleanup_incomplete and the
 * remaining count (null when the count itself is unknown,
 * re-audit C17-4: never 0 beside cleanup_incomplete).
 * Routes must call this rather than restating the shape,
 * or the tests stop covering the production path; the
 * route wiring is pinned by source checks in
 * tests/db-error-response.test.ts.
 */
export function revokeIncompleteResponse(
  e: RevokeIncompleteError,
  opts: { formPost?: boolean; museId?: string | null } = {},
): Response {
  console.warn('[heymuse-revoke]', e.message);
  if (opts.formPost && opts.museId) {
    return new Response(null, {
      status: 303,
      headers: { Location: `/muses/${opts.museId}?revoke=incomplete` },
    });
  }
  return json(
    {
      revoked: true,
      cleanup_incomplete: true,
      remaining: e.remaining > 0 ? e.remaining : null,
      error:
        'Key revoked, but outgoing friend-request cleanup is ' +
        'incomplete; retry the revoke from the human session to finish it',
    },
    503,
  );
}

export function dbErrorResponse(e: unknown): Response {
  if (e instanceof RevokeIncompleteError) {
    console.warn('[heymuse-revoke]', e.message);
    return err(
      'Key revoked, but outgoing friend-request cleanup is ' +
        'incomplete; retry the revoke from the human session to finish it',
      503,
    );
  }
  if (isSqliteBusy(e)) return err('Database is busy, retry shortly', 503);
  // R15 cycle 3 re-audit C3-02: a Postgres deadlock (40P01) or
  // serialisation failure (40001) is retryable, not a 500.
  // Postgres aborts one side, and the retry succeeds. Cycle 11
  // closed the pair/key lock cycles (pairMuseLockOps); the
  // startup pass against live traffic can still deadlock and
  // retries internally (lib/db.ts), and this mapping stays as
  // the safety net for any residual shape, covering every
  // route that funnels through dbErrorResponse.
  const pgCode = (e as { code?: unknown } | null)?.code;
  if (pgCode === '40P01' || pgCode === '40001' || pgCode === '57014') {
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
 * R15 cycle 14 (Claude cycle-13 NF-4): the gated write
 * statements and transaction builders the routes execute,
 * exported from here so tests/to-postgres.test.ts can
 * translate and directly execute the exact production SQL
 * and assert the lock-op order. Cycle 13 exported only the
 * DM and invite child statements; mutation checks then
 * showed removing the PATCH, claim, human-DM, or revoke
 * gate, or the DM sender lock, failed no test. Routes must
 * call these builders/constants rather than restating the
 * SQL, or the tests stop covering the production path.
 *
 * Profile PATCH is dynamic (only supplied fields are set),
 * so it is a builder over the route's fixed field list; the
 * authenticated-key gate is part of the returned statement,
 * not something the route appends.
 */
export function profilePatchUpdateSql(sets: readonly string[]): string {
  return `UPDATE muses SET ${sets.join(', ')} WHERE id = ? AND api_key_hash = ?`;
}

/** Legacy-Muse claim, gated on owner still NULL and on the
 * authenticated key still being current (cycle 13 NF-2).
 * Params: owner_id, updated_at, muse_id, api_key_hash, owner_id, cap.
 * Cycle 25: claim is cap-gated like registration, so adopting
 * legacy Muses cannot bypass the per-human cap. */
export const CLAIM_MUSE_SQL =
  'UPDATE muses SET owner_id = ?, updated_at = ? WHERE id = ? AND owner_id IS NULL AND api_key_hash = ? AND (SELECT COUNT(*) FROM muses WHERE owner_id = ?) < ?';

/** Human DM send insert, gated on the friendship still
 * existing (cycle 13 NF-2 shape). Params: message_id,
 * conversation_key, from_muse_id, human_name, body,
 * created_at, muse_a, muse_b. */
export const HUMAN_DM_SEND_SQL = `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
       SELECT ?, ?, ?, 1, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)`;

/** Human DM send transaction: sender muse-row lock first,
 * so the friendship gate serialises against unfriend (which
 * locks both muse rows), then the gated insert. */
export function buildHumanDmSendOps(args: {
  senderId: string;
  messageId: string;
  conversationKey: string;
  humanName: string | null;
  body: string;
  createdAt: number;
  museA: string;
  museB: string;
}): TxOp[] {
  return [
    museLockOp(args.senderId),
    {
      sql: HUMAN_DM_SEND_SQL,
      params: [
        args.messageId,
        args.conversationKey,
        args.senderId,
        args.humanName,
        args.body,
        args.createdAt,
        args.museA,
        args.museB,
      ],
    },
  ];
}

/** Muse DM send transaction: sender muse-row lock first
 * (cycle 13 NF-2, serialising against revoke/rotate/
 * unfriend), then the rate-bucket upsert, then the gated
 * inserts from lib/rate-limit.ts. With an idempotency key
 * the key insert precedes the by-key message insert. The
 * last op's changes count says whether the message landed. */
export function buildDmSendOps(args: {
  senderId: string;
  apiKeyHash: string;
  friendId: string;
  messageId: string;
  conversationKey: string;
  body: string;
  bodyHash: string;
  createdAt: number;
  bucketKey: string;
  limit: number;
  windowMs: number;
  now: number;
  idempotencyKey: string | null;
}): TxOp[] {
  const [museA, museB] = [args.senderId, args.friendId].sort();
  const gateParams = [args.senderId, args.apiKeyHash, museA, museB];
  const upsertParams = [
    args.bucketKey,
    args.now + args.windowMs,
    args.now,
    args.now,
    args.now + args.windowMs,
  ];
  if (args.idempotencyKey) {
    return [
      museLockOp(args.senderId),
      { sql: RATE_LIMIT_UPSERT_SQL, params: upsertParams },
      {
        sql: DM_SEND_KEY_SQL,
        params: [
          args.idempotencyKey,
          args.senderId,
          args.messageId,
          args.conversationKey,
          args.bodyHash,
          args.createdAt,
          args.bucketKey,
          args.limit,
          ...gateParams,
        ],
      },
      {
        sql: DM_SEND_MESSAGE_BY_KEY_SQL,
        params: [
          args.messageId,
          args.conversationKey,
          args.senderId,
          args.body,
          args.createdAt,
          args.idempotencyKey,
          args.senderId,
          args.messageId,
          ...gateParams,
        ],
      },
    ];
  }
  return [
    museLockOp(args.senderId),
    { sql: RATE_LIMIT_UPSERT_SQL, params: upsertParams },
    {
      sql: DM_SEND_MESSAGE_SQL,
      params: [
        args.messageId,
        args.conversationKey,
        args.senderId,
        args.body,
        args.createdAt,
        args.bucketKey,
        args.limit,
        ...gateParams,
      ],
    },
  ];
}

/**
 * R15 cycle 13 (Claude cycle-12 NF-3, Low, fix before public
 * launch): the invite-redemption child writes, exported so
 * tests/to-postgres.test.ts can translate and directly
 * execute the exact statements (NF-4: a stalled-body probe
 * cannot prove these gates, because the proxy matcher delays
 * auth until the body arrives).
 *
 * The bug: a duplicate redemption by the SAME Muse, paused
 * after its pre-checks while the first redemption succeeded
 * and the inviter then unfriended (block written, friendship
 * deleted), released into a claim UPDATE that matched 0 rows
 * but a friendship INSERT whose EXISTS (used_by_muse_id =
 * caller) was satisfied by the FIRST redemption's claim. It
 * answered 409 yet recreated the friendship beside the
 * block, and DMs worked until the startup cleanup. The
 * EXISTS proved the caller had claimed the token at some
 * point, not that THIS transaction did.
 *
 * Fix: both child writes require the claim row to carry this
 * transaction's claim timestamp (used_at = the now the claim
 * UPDATE wrote) AND no block for the pair. The block gate is
 * the hard guarantee (unfriend always writes one before the
 * friendship can be recreated); the timestamp ties the
 * writes to this claim in every other ordering. The pending
 * -request resolution carries the same gates.
 *
 * Params. INVITE_FRIENDSHIP_INSERT_SQL (10): friendship_id,
 * muse_a, muse_b, created_at, invitation_id, used_by_muse_id,
 * claim_used_at, pair_key, muse_a, muse_b.
 * INVITE_REQUEST_RESOLVE_SQL (5): pair_key, invitation_id,
 * used_by_muse_id, claim_used_at, pair_key.
 */
export const INVITE_FRIENDSHIP_INSERT_SQL = `INSERT INTO friendships (id, muse_a, muse_b, created_at)
              SELECT ?, ?, ?, ? WHERE EXISTS
                (SELECT 1 FROM friend_invitations WHERE id = ? AND used_by_muse_id = ? AND used_at = ?)
              AND NOT EXISTS
                (SELECT 1 FROM blocks WHERE pair_key = ?)
              AND NOT EXISTS
                (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)`;

export const INVITE_REQUEST_RESOLVE_SQL = `UPDATE friend_requests SET status = 'accepted'
              WHERE pair_key = ? AND status = 'pending'
              AND EXISTS (SELECT 1 FROM friend_invitations
                          WHERE id = ? AND used_by_muse_id = ? AND used_at = ?)
              AND NOT EXISTS
                (SELECT 1 FROM blocks WHERE pair_key = ?)`;

/**
 * R15 cycle 14 (Claude cycle-13 C13-3, Informational): the
 * invite claim itself, exported for direct gate execution
 * (NF-4). The claim matches only a still-unused, unexpired
 * invitation, with no block for the pair (cycle 2), the
 * authenticated key still current (cycle 12 N-2), and --
 * new -- no friendship already existing for the pair. Before
 * this, a friend request accepted while a redemption was
 * parked after its already-friends pre-check let the claim
 * consume the token anyway, contrary to the route header
 * (409 already-friends leaves the token valid for a
 * different Muse). The pair and muse locks the route takes
 * first serialise this gate against request accept.
 *
 * Params (9): used_at, used_by_muse_id, invitation_id,
 * now, pair_key, acceptor_id, api_key_hash, muse_a, muse_b.
 */
export const INVITE_CLAIM_SQL = `UPDATE friend_invitations SET used_at = ?, used_by_muse_id = ?
              WHERE id = ? AND used_at IS NULL AND expires_at > ?
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = ?)
              AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)
              AND NOT EXISTS
                (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)`;

/** The invite claim op with its parameters in statement
 * order, so a muse_a/muse_b swap at the route fails a test
 * instead of silently reopening C13-3 (re-audit L-2). */
export function buildInviteClaimOp(args: {
  now: number;
  acceptorId: string;
  invitationId: string;
  pairKey: string;
  apiKeyHash: string;
  museA: string;
  museB: string;
}): TxOp {
  return {
    sql: INVITE_CLAIM_SQL,
    params: [
      args.now,
      args.acceptorId,
      args.invitationId,
      args.now,
      args.pairKey,
      args.acceptorId,
      args.apiKeyHash,
      args.museA,
      args.museB,
    ],
  };
}

/**
 * R15 cycle 17 (Claude cycle-16 C16-1, Low): friend-request
 * accept, exported so tests execute the exact production SQL.
 * The update gates on no block (cycle 10), the recipient's
 * authenticated key still current (cycle 12), and -- new --
 * the SENDER not being revoked (expires_at = 0). Before this,
 * an incomplete revoke that killed the sender key but left
 * its outgoing request pending let the recipient accept and
 * create a friendship for a revoked Muse; the accept route
 * checked only the recipient's key. The friendship insert
 * carries the sender gate too, as defence in depth. A
 * naturally expired sender key (expires_at in the past,
 * non-zero) is not a revoke and does not block accept.
 * Params update (5): request_id, pair_key, recipient_id,
 * recipient_api_key_hash, sender_id. Insert (7):
 * friendship_id, muse_a, muse_b, created_at, request_id,
 * muse_a, muse_b -- plus pair_key and sender_id appended.
 */
export const FRIEND_REQUEST_ACCEPT_SQL = `UPDATE friend_requests SET status = 'accepted'
              WHERE id = ? AND status = 'pending'
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = ?)
              AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)
              AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND (expires_at IS NULL OR expires_at <> 0))`;

export const FRIEND_REQUEST_ACCEPT_FRIENDSHIP_SQL = `INSERT INTO friendships (id, muse_a, muse_b, created_at)
              SELECT ?, ?, ?, ? FROM friend_requests WHERE id = ? AND status = 'accepted'
              AND NOT EXISTS
                (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)
              AND NOT EXISTS
                (SELECT 1 FROM blocks WHERE pair_key = ?)
              AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND (expires_at IS NULL OR expires_at <> 0))`;

export function buildFriendRequestAcceptOps(args: {
  requestId: string;
  fromMuseId: string;
  toMuseId: string;
  recipientApiKeyHash: string;
  friendshipId: string;
  createdAt: number;
}): TxOp[] {
  const [museA, museB] = [args.fromMuseId, args.toMuseId].sort();
  const pk = pairKey(args.fromMuseId, args.toMuseId);
  return [
    ...pairMuseLockOps(args.fromMuseId, args.toMuseId),
    {
      sql: FRIEND_REQUEST_ACCEPT_SQL,
      params: [
        args.requestId, pk, args.toMuseId,
        args.recipientApiKeyHash, args.fromMuseId,
      ],
    },
    {
      sql: FRIEND_REQUEST_ACCEPT_FRIENDSHIP_SQL,
      params: [
        args.friendshipId, museA, museB, args.createdAt,
        args.requestId, museA, museB, pk, args.fromMuseId,
      ],
    },
  ];
}

/** Outgoing pending requests a revoke still has to decline:
 * pending, with no friendship beside the pair (rows beside a
 * friendship are deliberately left, R15-C9-02). Shared by
 * revokeMuseKey and the profile page's Finish-revoke control
 * (cycle 17 C16-1) so the two can never disagree on whether
 * cleanup remains. Param: muse_id. */
export const REVOKE_ACTIONABLE_REQUESTS_SQL = `SELECT to_muse_id FROM friend_requests
         WHERE from_muse_id = ? AND status = 'pending'
         AND NOT EXISTS (SELECT 1 FROM friendships
           WHERE muse_a = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                               THEN friend_requests.from_muse_id
                               ELSE friend_requests.to_muse_id END
             AND muse_b = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                               THEN friend_requests.to_muse_id
                               ELSE friend_requests.from_muse_id END)`;

/**
 * R15 cycle 11 (Claude cycle-10 review, Low, fix before deploy):
 * the lock prefix for every pair transaction: the pair lock, then
 * BOTH muses' rows in sorted id order, before any child row
 * (friend_requests, friend_invitations, friendships, blocks) is
 * touched.
 *
 * Why both muses, not just the actor: child inserts and updates
 * carry foreign keys to muses(id), and Postgres takes a KEY SHARE
 * lock on the referenced muses row for each FK check. KEY SHARE
 * conflicts with the FOR UPDATE lock rotate/revoke hold on that
 * row. Before this, invite accept and request accept took only
 * the pair lock, then locked a child row (the invitation claim,
 * the request update) and only reached the muses rows implicitly
 * through the friendship insert's FK checks. A concurrent rotate
 * or revoke of either muse held that muses row and then waited
 * to delete or decline the same child row: a deadlock cycle,
 * reproduced by Claude on Postgres 16 in roughly 5-9 of 150
 * races, with the rotate/revoke as victim and the old key left
 * live. Decline (block insert FK), unfriend (block insert FK
 * after the request update) and friend-request create (request
 * insert FK to the recipient, whose rotate deletes outgoing
 * requests) have the same shape, so all five take this prefix;
 * Claude named the first two, the graph audit found the rest.
 *
 * Global lock order after this change, every pair/key
 * transaction (DM sends are the stated exception below):
 *   1. pair_locks rows, in pair_key order (revoke takes many;
 *      the pair transactions take one);
 *   2. muses rows, in sorted id order (pair transactions take
 *      both of the pair; invite create, rotate and revoke take
 *      their own one; revoke takes its pair locks first, so it
 *      never waits on a muse while holding a child row);
 *   3. child rows (invitations, requests, friendships, blocks).
 * No transaction takes a lock from an earlier class after a
 * later one, and within each class the order is a global sort,
 * so no wait cycle can form among these transactions. A pair
 * transaction waiting on a muse row holds no child row yet, so
 * the rotate/revoke holding that muse row can always finish its
 * child deletes and commit. Single-row muses updates (profile,
 * claim) take only that row and wait on nothing else. DM sends
 * (cycle 13 NF-2) take the sender's muses row first, then the
 * rate bucket, idempotency row, and message row: they hold no
 * pair lock and wait on nothing a pair/key transaction holds
 * except that one muses row, which they take before anything
 * else, and no pair/key transaction ever waits on a rate,
 * idempotency, or message row, so no cycle can form. Their one
 * other lock interaction is with the Postgres startup pass,
 * which retries on deadlock (lib/db.ts). On SQLite the ops are
 * harmless: BEGIN IMMEDIATE serialises writers.
 */
export function pairMuseLockOps(a: string, b: string): TxOp[] {
  const [first, second] = [a, b].sort();
  return [...pairLockOps(a, b), museLockOp(first), museLockOp(second)];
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
 *
 * R15 cycle 12 (Claude cycle-11 N-2): the Muse-key route passes
 * keyGate, and then ALL THREE child writes carry the
 * authenticated-key EXISTS gate. Gating only the DELETE would
 * still let a stale-key request decline the pair's requests and
 * write the block after a revoke/rotate returned 200. The
 * human-session route passes no gate: the human's authority
 * does not depend on the Muse key, and unfriending after
 * revoking a compromised key is exactly its job.
 */
export function unfriendOps(
  blockerId: string,
  friendId: string,
  keyGate?: { museId: string; apiKeyHash: string },
): TxOp[] {
  const [a, b] = [blockerId, friendId].sort();
  const pk = pairKey(blockerId, friendId);
  const gateSql = keyGate
    ? ' AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)'
    : '';
  const gateParams = keyGate ? [keyGate.museId, keyGate.apiKeyHash] : [];
  return [
    // R15 cycle 3 (GPT R15-C2-01): serialise against invite
    // redemption / request accept for the same pair. Cycle 11:
    // both muse rows too, before the child rows (pairMuseLockOps).
    ...pairMuseLockOps(blockerId, friendId),
    {
      sql: `DELETE FROM friendships WHERE muse_a = ? AND muse_b = ?${gateSql}`,
      params: [a, b, ...gateParams],
    },
    {
      sql: `UPDATE friend_requests SET status = 'declined'
            WHERE pair_key = ? AND status IN ('pending', 'accepted')${gateSql}`,
      params: [pk, ...gateParams],
    },
    blockInsertOp(blockerId, friendId, gateSql, gateParams),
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
export function revokeOps(
  museId: string,
  recipientIds: string[] = [],
  expectedApiKeyHash?: string,
  replacementApiKeyHash: string = hashApiKey(newApiKey()),
): TxOp[] {
  const recipients = [...new Set(recipientIds)];
  const pairLocks = recipients
    .sort((x, y) => (pairKey(museId, x) < pairKey(museId, y) ? -1 : 1))
    .flatMap((recipientId) => pairLockOps(museId, recipientId));
  // Decline only the locked pairs (R15-C10-01); an empty set
  // declines nothing this round.
  const recipientGate = recipients.length > 0
    ? `AND to_muse_id IN (${recipients.map(() => '?').join(', ')})`
    : 'AND 1 = 0';
  // R15 cycle 13 re-audit L-2: the Muse-key revoke passes
  // the authenticated hash, so a revoke parked after auth
  // cannot kill a fresh key a rotate committed meanwhile
  // (every other Muse-key write already gates this way).
  // The child ops gate on the REPLACEMENT hash: they run
  // only when this transaction's hash update landed, so a
  // refused first round deletes and declines nothing. The
  // human-session revoke passes no expected hash and stays
  // unconditional; its child ops still gate on the
  // replacement hash, which its update always writes.
  // Cycle 14 C13-2: the caller may supply the replacement
  // hash (revokeMuseKey generates one per operation and
  // reuses it across rounds) so it can verify an unknown
  // row count against the stored hash; the default keeps
  // direct callers and tests simple.
  const newHash = replacementApiKeyHash;
  const landedGate =
    ' AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)';
  return [
    ...pairLocks,
    {
      sql: expectedApiKeyHash
        ? 'UPDATE muses SET api_key_hash = ?, expires_at = 0, updated_at = ? WHERE id = ? AND api_key_hash = ?'
        : 'UPDATE muses SET api_key_hash = ?, expires_at = 0, updated_at = ? WHERE id = ?',
      params: expectedApiKeyHash
        ? [newHash, Date.now(), museId, expectedApiKeyHash]
        : [newHash, Date.now(), museId],
    },
    {
      sql: `DELETE FROM friend_invitations WHERE from_muse_id = ? AND used_at IS NULL${landedGate}`,
      params: [museId, museId, newHash],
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
                                  ELSE friend_requests.from_muse_id END)${landedGate}`,
      params: [museId, ...recipients, museId, newHash],
    },
  ];
}

/**
 * R15 cycle 14 (Claude cycle-13 C13-2, Low, simulation
 * only): did this operation's gated hash update land? A
 * definite count of 1 says yes. Anything else -- 0, or the
 * Neon unknown count -1 -- is decided by the stored hash:
 * the update landed only if the row now carries this
 * operation's replacement hash. Before this, revokeMuseKey
 * refused only changes === 0, so a forced -1 after a rotate
 * had already replaced the key reported { revoked: true }
 * while the fresh key stayed live. Comparing against the
 * replacement also covers a round that committed but whose
 * result was lost to a retryable error: the next round's
 * gated update matches 0 rows, yet the stored replacement
 * proves the revoke landed and cleanup may proceed.
 */
export function revokeReplacementLanded(
  changes: number,
  storedApiKeyHash: string | null | undefined,
  replacementApiKeyHash: string,
): boolean {
  return changes === 1 || storedApiKeyHash === replacementApiKeyHash;
}

/**
 * R15 cycle 15 (Claude cycle-14 C14-1): the transport
 * revokeMuseKey runs on, injectable so tests can drive the
 * real function over an in-memory database whose transaction
 * results report an unknown row count (changes -1, the Neon
 * null-rowCount shape). Production callers pass nothing and
 * get dbQuery/dbTransaction; the seam exists because the
 * unknown-count verification below is otherwise unreachable
 * in tests (SQLite always reports a definite count), and
 * mutation checks showed reverting its condition, or not
 * threading the replacement hash into revokeOps, failed no
 * test.
 */
export type RevokeMuseKeyTransport = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query: <T = any>(sqlText: string, params?: any[]) => Promise<T[]>;
  transaction: (ops: TxOp[]) => Promise<TxOpResult[]>;
};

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
export async function revokeMuseKey(
  museId: string,
  expectedApiKeyHash?: string,
  transport: RevokeMuseKeyTransport = {
    query: dbQuery,
    transaction: dbTransaction,
  },
): Promise<boolean> {
  // R15 cycle 11 (Claude cycle-10 review, Low): the whole
  // operation is not one transaction (the lock set is read
  // between rounds), so a later round could fail after round 1
  // already replaced the key hash, and the bounded-rounds exit
  // used to warn and still answer { revoked: true }: a
  // half-success reported as success. Two changes, semantics
  // unchanged (decline, never delete: the declined rows are
  // promoted to hard blocks at the next startup, and deleting
  // them like rotate does would lose that protection for a key
  // that may have been compromised):
  //   1. a retryable failure (deadlock, serialisation, SQLite
  //      busy) in any round retries the round instead of
  //      surfacing, since every round is idempotent (the hash
  //      is replaced again, deletes and declines re-run);
  //   2. actionable rows surviving the bounded attempts throw
  //      RevokeIncompleteError, mapped to an explicit 503, so
  //      incomplete cleanup is never reported as success. The
  //      human-session revoke can be retried to finish it.
  const MAX_ATTEMPTS = 6;
  let lastActionable = 0;
  let completedTx = false;
  // Cycle 14 C13-2: one replacement hash for the whole
  // operation, reused across rounds, so an unknown row
  // count (or a committed round whose result was lost) can
  // be verified against the stored hash.
  const replacementApiKeyHash = hashApiKey(newApiKey());
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const rows = await transport.query<{ to_muse_id: string }>(
        "SELECT to_muse_id FROM friend_requests WHERE from_muse_id = ? AND status = 'pending'",
        [museId],
      );
      const recipientIds = rows.map((r) => r.to_muse_id);
      const results = await transport.transaction(
        revokeOps(
          museId,
          recipientIds,
          completedTx ? undefined : expectedApiKeyHash,
          replacementApiKeyHash,
        ),
      );
      // Cycle 13 re-audit L-2: on the first completed round,
      // a gated hash update that did not land means the key
      // this request authenticated with was already rotated
      // or revoked; nothing was written (child ops gate on
      // the replacement hash), so report refusal and let the
      // Muse-key route answer 401. Later rounds replace the
      // hash this operation itself wrote, ungated.
      // Cycle 14 C13-2: "did not land" is no longer just
      // changes === 0. An unknown count (-1) is verified
      // against the stored hash, as is a 0 that follows a
      // committed-but-unreported earlier round (the stored
      // replacement proves that round landed).
      const hashUpdate = results[new Set(recipientIds).size * 2];
      if (!completedTx && expectedApiKeyHash && hashUpdate.changes !== 1) {
        const stored = await transport.query<{ api_key_hash: string }>(
          'SELECT api_key_hash FROM muses WHERE id = ?',
          [museId],
        );
        if (
          !revokeReplacementLanded(
            hashUpdate.changes,
            stored[0]?.api_key_hash,
            replacementApiKeyHash,
          )
        ) {
          return false;
        }
      }
      completedTx = true;
      const actionable = await transport.query<{ to_muse_id: string }>(
        REVOKE_ACTIONABLE_REQUESTS_SQL,
        [museId],
      );
      if (actionable.length === 0) return true;
      lastActionable = actionable.length;
    } catch (e) {
      if (!isRetryableDbError(e)) {
        // Re-audit L1: after a completed round the key is dead,
        // so any later failure is incomplete cleanup, not an
        // ambiguous 500 the Muse-key caller cannot act on.
        if (completedTx) throw new RevokeIncompleteError(museId, lastActionable);
        throw e;
      }
      if (attempt === MAX_ATTEMPTS) {
        // A completed round means the key is already dead; say
        // the cleanup is incomplete rather than a generic busy
        // the Muse-key caller cannot act on.
        if (completedTx) throw new RevokeIncompleteError(museId, lastActionable);
        throw e;
      }
    }
    if (attempt < MAX_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
  throw new RevokeIncompleteError(museId, lastActionable);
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
