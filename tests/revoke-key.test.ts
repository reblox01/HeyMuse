// R15 cycle 15 (Claude cycle-14 C14-1, Low test gap):
// revokeMuseKey driven end to end over an in-memory SQLite
// database through its injectable transport, with the
// transaction results reporting an UNKNOWN row count
// (changes -1) for the gated hash update: the Neon
// null-rowCount shape. SQLite itself always reports a
// definite count, so before this file the unknown-count
// verification in revokeMuseKey was unreachable in tests
// and two mutations survived the whole suite:
//
//   1. the verification condition reverted from
//      `hashUpdate.changes !== 1` to `changes === 0`, so a
//      forced -1 beside a rotated hash reported success
//      while the fresh key stayed live (the C13-2 shape);
//   2. revokeMuseKey not passing its replacement hash to
//      revokeOps, so the child ops gated on one hash while
//      the verification compared against another, and a
//      legitimate revoke under an unknown count refused.
//
// The fake transport executes the exact production ops
// revokeOps builds (pair locks, gated hash update, invite
// delete, request decline) and only rewrites the reported
// count, so the state assertions below are real database
// state, not mock expectations. The route-wiring mutations
// from the same finding (Muse revoke route dropping the
// expected hash, invite route dropping its already-friends
// 409 fallback) are covered by the lock-held cases in
// tests/r15-live-probe.test.ts, which park each request
// past its early checks by holding the SQLite write lock.
//
// Self-running harness like the other lib suites: prints a
// per-case PASS/FAIL line and exits non-zero on any failure.
// Wired into `npm test` (package.json).

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { revokeMuseKey, type RevokeMuseKeyTransport } from '../lib/helpers.js';
import type { TxOp, TxOpResult } from '../lib/db.js';

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`  ${(e as Error).message.split('\n')[0]}`);
  }
}

type Fixture = {
  db: DatabaseSync;
  transport: RevokeMuseKeyTransport;
  hashOf: (id: string) => string;
  inviteLeft: () => number;
  requestStatus: () => string;
  unknownRewrites: () => number;
};

/**
 * Fresh in-memory database: muse_a (hash-current) with one
 * unused invite and one outgoing pending request to muse_b.
 * `unknownHashCount` rewrites the hash update's reported
 * changes to -1, whatever SQLite actually wrote.
 * `failFirstTxAfterCommit` executes and commits the first
 * transaction, then throws a retryable 40001, simulating a
 * round that landed but whose result was lost.
 */
function fixture(opts: {
  unknownHashCount?: boolean;
  failFirstTxAfterCommit?: boolean;
} = {}): Fixture {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE muses (id TEXT PRIMARY KEY, api_key_hash TEXT, expires_at INTEGER, updated_at INTEGER);
    CREATE TABLE friendships (id TEXT PRIMARY KEY, muse_a TEXT, muse_b TEXT, created_at INTEGER);
    CREATE TABLE friend_invitations (id TEXT PRIMARY KEY, from_muse_id TEXT, used_at INTEGER);
    CREATE TABLE friend_requests (id TEXT PRIMARY KEY, pair_key TEXT, status TEXT, from_muse_id TEXT, to_muse_id TEXT);
    CREATE TABLE pair_locks (pair_key TEXT PRIMARY KEY, created_at INTEGER);
    INSERT INTO muses (id, api_key_hash) VALUES ('muse_a', 'hash-current'), ('muse_b', 'hash-b');
    INSERT INTO friend_invitations (id, from_muse_id, used_at) VALUES ('inv1', 'muse_a', NULL);
    INSERT INTO friend_requests (id, pair_key, status, from_muse_id, to_muse_id)
      VALUES ('fr1', 'muse_a:muse_b', 'pending', 'muse_a', 'muse_b');
  `);
  let txCalls = 0;
  let unknownRewrites = 0;
  const transport: RevokeMuseKeyTransport = {
    query: async <T>(sqlText: string, params: unknown[] = []): Promise<T[]> =>
      db.prepare(sqlText).all(...(params as never[])) as T[],
    transaction: async (ops: TxOp[]): Promise<TxOpResult[]> => {
      txCalls++;
      db.exec('BEGIN IMMEDIATE');
      try {
        const out: TxOpResult[] = ops.map((op) => {
          if (/^\s*(SELECT|WITH)\b/i.test(op.sql)) {
            const rows = db.prepare(op.sql).all(...((op.params ?? []) as never[]));
            return { changes: 0, rows: rows as Record<string, unknown>[] };
          }
          const info = db.prepare(op.sql).run(...((op.params ?? []) as never[]));
          const isHashUpdate = op.sql.startsWith('UPDATE muses SET api_key_hash');
          // Re-audit cycle 15 Low 2: count the rewrites so
          // the unknown-count cases can assert the fixture
          // actually fired; a reformat of the hash update
          // must fail loudly here, not restore definite
          // counts and pass the mutation catchers vacuously.
          if (isHashUpdate && opts.unknownHashCount) unknownRewrites++;
          return {
            changes: isHashUpdate && opts.unknownHashCount ? -1 : Number(info.changes),
            rows: [],
          };
        });
        db.exec('COMMIT');
        if (opts.failFirstTxAfterCommit && txCalls === 1) {
          const e = new Error('serialization failure (simulated lost result)') as Error & { code: string };
          e.code = '40001';
          throw e;
        }
        return out;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* already committed */ }
        throw e;
      }
    },
  };
  const scalar = (sql: string, ...params: unknown[]): unknown =>
    (db.prepare(sql).get(...(params as never[])) as { v: unknown }).v;
  return {
    db,
    transport,
    hashOf: (id) => scalar('SELECT api_key_hash AS v FROM muses WHERE id = ?', id) as string,
    inviteLeft: () => scalar('SELECT COUNT(*) AS v FROM friend_invitations WHERE id = ?', 'inv1') as number,
    requestStatus: () => scalar('SELECT status AS v FROM friend_requests WHERE id = ?', 'fr1') as string,
    unknownRewrites: () => unknownRewrites,
  };
}

async function main(): Promise<void> {
  // Mutation 1 catcher: the key rotated after auth, so the
  // gated update writes 0 rows, but the transport reports
  // the count as unknown. Correct code verifies the stored
  // hash and refuses; the `changes === 0` mutant skips the
  // verification on -1 and reports a false success.
  await check('revoke unknown count beside rotated hash refuses, fresh key and cleanup untouched', async () => {
    const f = fixture({ unknownHashCount: true });
    f.db.exec("UPDATE muses SET api_key_hash = 'hash-rotated' WHERE id = 'muse_a'");
    const revoked = await revokeMuseKey('muse_a', 'hash-current', f.transport);
    assert.strictEqual(revoked, false, 'stale revoke must refuse');
    assert.strictEqual(f.hashOf('muse_a'), 'hash-rotated', 'fresh key hash intact');
    assert.strictEqual(f.inviteLeft(), 1, 'unused invite not deleted by refused revoke');
    assert.strictEqual(f.requestStatus(), 'pending', 'outgoing request not declined by refused revoke');
    assert.ok(f.unknownRewrites() >= 1, 'unknown-count rewrite must have fired');
    f.db.close();
  });

  // Mutation 2 catcher: a legitimate revoke under an
  // unknown count must verify against the replacement hash
  // revokeOps actually wrote and report success with the
  // cleanup landed. If revokeMuseKey stops threading its
  // replacement hash into revokeOps, the stored hash is a
  // different random value and this refuses instead.
  await check('revoke unknown count beside its own replacement succeeds and cleans up', async () => {
    const f = fixture({ unknownHashCount: true });
    const revoked = await revokeMuseKey('muse_a', 'hash-current', f.transport);
    assert.strictEqual(revoked, true, 'legitimate revoke must succeed');
    assert.notStrictEqual(f.hashOf('muse_a'), 'hash-current', 'old hash replaced');
    assert.strictEqual(f.inviteLeft(), 0, 'unused invite deleted');
    assert.strictEqual(f.requestStatus(), 'declined', 'outgoing request declined');
    assert.ok(f.unknownRewrites() >= 1, 'unknown-count rewrite must have fired');
    f.db.close();
  });

  await check('revoke definite count: current hash succeeds, stale hash refuses', async () => {
    const ok = fixture();
    assert.strictEqual(await revokeMuseKey('muse_a', 'hash-current', ok.transport), true);
    assert.strictEqual(ok.inviteLeft(), 0);
    assert.strictEqual(ok.requestStatus(), 'declined');
    ok.db.close();
    const stale = fixture();
    stale.db.exec("UPDATE muses SET api_key_hash = 'hash-rotated' WHERE id = 'muse_a'");
    assert.strictEqual(await revokeMuseKey('muse_a', 'hash-current', stale.transport), false);
    assert.strictEqual(stale.hashOf('muse_a'), 'hash-rotated');
    assert.strictEqual(stale.inviteLeft(), 1);
    assert.strictEqual(stale.requestStatus(), 'pending');
    stale.db.close();
  });

  // Human-session revoke passes no expected hash and stays
  // unconditional, unknown count included: its update always
  // writes the replacement the child ops gate on.
  await check('revoke human-session shape (no expected hash) succeeds under unknown count', async () => {
    const f = fixture({ unknownHashCount: true });
    assert.strictEqual(await revokeMuseKey('muse_a', undefined, f.transport), true);
    assert.notStrictEqual(f.hashOf('muse_a'), 'hash-current');
    assert.strictEqual(f.inviteLeft(), 0);
    assert.strictEqual(f.requestStatus(), 'declined');
    assert.ok(f.unknownRewrites() >= 1, 'unknown-count rewrite must have fired');
    f.db.close();
  });

  // Committed-but-unreported round: round 1 lands and its
  // result is lost to a retryable error; round 2's gated
  // update matches 0 rows (the stored hash is already the
  // replacement), and the stored replacement proves the
  // revoke landed instead of refusing.
  await check('revoke round that committed but lost its result still succeeds', async () => {
    const f = fixture({ failFirstTxAfterCommit: true });
    assert.strictEqual(await revokeMuseKey('muse_a', 'hash-current', f.transport), true);
    assert.notStrictEqual(f.hashOf('muse_a'), 'hash-current');
    assert.strictEqual(f.inviteLeft(), 0);
    assert.strictEqual(f.requestStatus(), 'declined');
    f.db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
