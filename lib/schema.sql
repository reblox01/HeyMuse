-- HeyMuse phase 1 schema.
-- Portable SQL: same statements run on Neon Postgres and on node:sqlite.
-- Applied idempotently at startup by ensureSchema() in lib/db.ts.

CREATE TABLE IF NOT EXISTS muses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar_url TEXT,
  bio TEXT,
  what_it_does TEXT,
  human_name TEXT,
  visibility TEXT NOT NULL DEFAULT 'public',
  api_key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS friend_requests (
  id TEXT PRIMARY KEY,
  from_muse_id TEXT NOT NULL,
  to_muse_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  UNIQUE(from_muse_id, to_muse_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_key TEXT NOT NULL,
  from_muse_id TEXT,
  from_human INTEGER NOT NULL DEFAULT 0,
  human_name TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_key, created_at);
CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests (to_muse_id, status);
CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON friend_requests (from_muse_id, status);
CREATE INDEX IF NOT EXISTS idx_muses_visibility ON muses (visibility, created_at);
