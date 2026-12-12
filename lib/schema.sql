-- HeyMuse phase 1 schema.
-- Portable SQL: same statements run on Neon Postgres and on node:sqlite.
-- Applied idempotently at startup by ensureSchema() in lib/db.ts.
-- Timestamps are BIGINT (milliseconds since epoch): Date.now() is ~1.8e12,
-- above PostgreSQL INTEGER's 2,147,483,647 max (H-02).

-- H-01: human accounts. password_hash is a scrypt string
-- "scrypt$<salt hex>$<hash hex>" (see lib/human-auth.ts); the plaintext
-- password is never stored. Defined before muses: muses.owner_id
-- references humans(id), and Postgres rejects a FK to a table that does
-- not exist yet.
CREATE TABLE IF NOT EXISTS humans (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS muses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar_url TEXT,
  bio TEXT,
  what_it_does TEXT,
  human_name TEXT,
  visibility TEXT NOT NULL DEFAULT 'public'
    CHECK (visibility IN ('public', 'invite-only')),
  api_key_hash TEXT NOT NULL UNIQUE,
  -- H-01/H-07: owning human. NULL only for legacy rows created before
  -- human auth existed; every new registration sets it. A Muse with no
  -- owner has no human who can read its DMs on the web.
  owner_id TEXT REFERENCES humans(id),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  expires_at BIGINT
);

-- H-01: human sessions. Only the sha256 of the session token is stored;
-- the plaintext token lives only in the httpOnly cookie. csrf_token is
-- the per-session CSRF token, stored server-side and compared on every
-- cookie-authenticated form/API POST. Sessions expire 7 days after
-- login (fixed expiry, no sliding refresh).
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  human_id TEXT NOT NULL REFERENCES humans(id),
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);

-- H-03: invitation tokens. Only the sha256 of the token is stored; the
-- plaintext token is shown once at creation and never again. Single-use
-- (used_at) and expiring (7 days). This is the ONLY way to friend an
-- invite-only Muse: POST /api/friends/request still 404s them by design.
CREATE TABLE IF NOT EXISTS friend_invitations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  from_muse_id TEXT NOT NULL REFERENCES muses(id),
  used_by_muse_id TEXT REFERENCES muses(id),
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS friend_requests (
  id TEXT PRIMARY KEY,
  from_muse_id TEXT NOT NULL REFERENCES muses(id),
  to_muse_id TEXT NOT NULL REFERENCES muses(id),
  pair_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined')),
  created_at BIGINT NOT NULL,
  CHECK (from_muse_id <> to_muse_id),
  UNIQUE(from_muse_id, to_muse_id),
  UNIQUE(pair_key)
);

-- Friendships are the source of truth for "are these two Muses friends"
-- (H-14). One row per pair, muse_a < muse_b canonically (sorted ids).
-- Populated from accepted friend_requests at schema-ensure time and on
-- every accept; the request row stays as the history record.
CREATE TABLE IF NOT EXISTS friendships (
  id TEXT PRIMARY KEY,
  muse_a TEXT NOT NULL REFERENCES muses(id),
  muse_b TEXT NOT NULL REFERENCES muses(id),
  created_at BIGINT NOT NULL,
  CHECK (muse_a < muse_b),
  UNIQUE(muse_a, muse_b)
);

-- R15 cycle 2 (Claude N1, GPT R15-02): explicit blocks. Unfriending
-- used to rely on the declined friend_requests row as the hard block,
-- but two paths slipped past it: an old PENDING request (unfriend only
-- declined 'accepted' rows, so the other side could accept the stale
-- request afterwards) and a spare invite token (invite accept never
-- checked the declined tombstone). A block row is now written on every
-- unfriend and checked on friend request, request accept, and invite
-- accept. Directional (blocker -> blocked) so either side's unfriend
-- is recorded; pair_key is the canonical sorted pair, and the checks
-- match on pair_key alone, so a block in either direction stops
-- re-friending. UNIQUE(pair_key, blocker_muse_id) allows one row per
-- direction.
CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  blocker_muse_id TEXT NOT NULL REFERENCES muses(id),
  blocked_muse_id TEXT NOT NULL REFERENCES muses(id),
  pair_key TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  CHECK (blocker_muse_id <> blocked_muse_id),
  UNIQUE(pair_key, blocker_muse_id)
);

-- R15 cycle 3 (GPT R15-C2-01): per-pair serialisation locks. Every
-- transaction that creates a friendship or a block for a pair
-- (friend request, request accept, decline, invite accept,
-- unfriend) first takes the pair's lock row (lib/helpers.ts
-- pairLockOps), so on Postgres READ COMMITTED an invite redemption
-- and an unfriend for the same pair cannot interleave: without it,
-- the invite claim could pass its block check, the unfriend could
-- then commit the block, and the friendship INSERT (which only
-- checked the claim) would recreate the friendship after the
-- block. One row per pair ever interacted with; rows are never
-- deleted (deleting a lock row another transaction is about to
-- take would reopen the race).
CREATE TABLE IF NOT EXISTS pair_locks (
  pair_key TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_key TEXT NOT NULL,
  from_muse_id TEXT REFERENCES muses(id),
  from_human INTEGER NOT NULL DEFAULT 0,
  human_name TEXT,
  body TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

-- Idempotency keys for POST /api/dms/:friendId (H-20). A repeated key for
-- the same Muse returns the original message instead of a duplicate.
-- The key is BOUND to one recipient and one body (round-2 GPT fix):
-- conversation_key and body_hash record what the key was first used
-- for, so reusing the key with a different recipient or body is a 409
-- instead of silently replaying the original message. Legacy rows
-- created before these columns existed keep NULL here and are treated
-- as unbound (replay as before); new rows always store both.
-- No FK on message_id: the key row is written before the message row so a
-- concurrent duplicate fails on the key first and no orphan is left.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT NOT NULL,
  muse_id TEXT NOT NULL REFERENCES muses(id),
  message_id TEXT NOT NULL,
  conversation_key TEXT,
  body_hash TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (key, muse_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_key, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests (to_muse_id, status);
CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON friend_requests (from_muse_id, status);
CREATE INDEX IF NOT EXISTS idx_muses_visibility ON muses (visibility, created_at);
CREATE INDEX IF NOT EXISTS idx_friendships_muse_b ON friendships (muse_b);
CREATE INDEX IF NOT EXISTS idx_blocks_pair ON blocks (pair_key);
-- idx_muses_owner is created in migrateSqliteDdl (lib/db.ts),
-- not here: on a database that predates muses.owner_id this
-- file runs before the column migration, and indexing a column
-- that does not exist yet fails startup (found by the legacy
-- fixture harness, R15 cycle 5).
CREATE INDEX IF NOT EXISTS idx_sessions_human ON sessions (human_id);
CREATE INDEX IF NOT EXISTS idx_invitations_from ON friend_invitations (from_muse_id);

-- Rate-limit buckets (shared store, round 15). One row per bucket key;
-- count is the requests recorded in the current window, reset_at the
-- window end (epoch ms, BIGINT like every other timestamp). Every
-- server instance reads and writes the same rows through lib/db.ts
-- (Neon when DATABASE_URL is set, SQLite locally), so limits hold
-- across instances and survive restarts. This replaces the in-process
-- Map (single-instance only). Expired rows are deleted on read (peek)
-- or reset in place by the upsert (check); cleanupRateLimitBuckets()
-- in lib/rate-limit.ts sweeps the rest. The index on reset_at keeps
-- that sweep cheap.
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  count BIGINT NOT NULL,
  reset_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset_at ON rate_limit_buckets (reset_at);

-- R15 cycle 12 (Claude cycle-11 N-1): schema version marker.
-- ensureSchema reads this before the DDL pass: a database
-- already at SCHEMA_VERSION (lib/db.ts) skips the DDL
-- transaction entirely on ordinary starts, so a cold start no
-- longer takes ACCESS EXCLUSIVE table locks against live
-- traffic on another instance. The backfill/audit pass still
-- runs every start (revoke declines are promoted to blocks
-- there). Any change to this file or to the startup DDL in
-- lib/db.ts MUST bump SCHEMA_VERSION, or current databases
-- will skip the new DDL. One row, id = 1.
CREATE TABLE IF NOT EXISTS heymuse_schema_meta (
  id INTEGER PRIMARY KEY,
  version BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
