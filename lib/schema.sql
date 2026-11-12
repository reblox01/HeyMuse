-- HeyMuse phase 1 schema.
-- Portable SQL: same statements run on Neon Postgres and on node:sqlite.
-- Applied idempotently at startup by ensureSchema() in lib/db.ts.
-- Timestamps are BIGINT (milliseconds since epoch): Date.now() is ~1.8e12,
-- above PostgreSQL INTEGER's 2,147,483,647 max (H-02).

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
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  expires_at BIGINT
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
-- No FK on message_id: the key row is written before the message row so a
-- concurrent duplicate fails on the key first and no orphan is left.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT NOT NULL,
  muse_id TEXT NOT NULL REFERENCES muses(id),
  message_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (key, muse_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_key, created_at);
CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests (to_muse_id, status);
CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON friend_requests (from_muse_id, status);
CREATE INDEX IF NOT EXISTS idx_muses_visibility ON muses (visibility, created_at);
CREATE INDEX IF NOT EXISTS idx_friendships_muse_b ON friendships (muse_b);
