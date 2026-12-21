// Unit tests for the shared (database-backed) rate limiter
// (lib/rate-limit.ts, round 15: the in-process Map became table
// rate_limit_buckets, one row per bucket key).
//
// What this covers:
//   1. check creates a bucket, increments, and denies past the limit
//      (the unconditional increment: a denied attempt still bumps the
//      counter, so the returned count is the allow/deny decision)
//   2. peek never increments, and denies a full bucket
//   3. window expiry: a check after the window resets the bucket,
//      and a peek after the window deletes the expired row
//   4. concurrent increments are atomic (no lost increments, exactly
//      `limit` allowed) under await-interleaving in one process
//   5. reserveLoginAttempt/refundLoginAttempt: reservations bound
//      verifications at the limit, a refund frees one slot, and a
//      refund from another window is a no-op
//   6. fail closed: a store error propagates instead of allowing
//   7. cleanupRateLimitBuckets deletes only expired rows
//   8. clientIp: XFF ignored (shared 'unknown') unless the proxy
//      mode is declared; append trusts the last entry, overwrite
//      the first, and the legacy '1' spelling is invalid (header
//      ignored); one-time production warning for the shared
//      bucket (R15 cycles 11-12, Claude cycle-10)
//
// The repo has no test runner, so this file is a self-running harness
// like tests/to-postgres.test.ts: it prints a per-case PASS/FAIL line
// and a summary, and exits non-zero if any case fails.
//
// How to run (offline, from the repo root, after `npm install`):
//   ./node_modules/.bin/tsc -p tests/tsconfig.json
//   node .test-out/tests/rate-limit.test.js
//
// The tests run against the local SQLite database (no DATABASE_URL),
// through ensureSchema(), which applies lib/schema.sql including the
// new rate_limit_buckets table: that also verifies the migration
// itself. Every key is prefixed with a random per-run id and deleted
// at the end, so runs never interfere with each other or with real
// buckets (the database file is gitignored scratch state, as the
// app itself creates it on startup).
//
// What this does NOT cover: true multi-process / multi-instance
// concurrency. The single-process Promise.all case below proves no
// increment is lost when awaits interleave; cross-instance atomicity
// rests on the upsert being one statement (Postgres row lock,
// SQLite write lock), the same guarantee the rest of the app relies
// on for its conditional writes. The staging Neon lifecycle has run
// live since (23/23, cycle 24 proof in docs/), but it is a
// single-instance functional run: true multi-instance bucket
// contention on Neon remains unproven (see README "Known gaps").

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  dbQuery,
  dbRun,
  ensureSchema,
} from '../lib/db.js';
import {
  checkRateLimit,
  clientIp,
  cleanupRateLimitBuckets,
  peekRateLimit,
  refundLoginAttempt,
  reserveLoginAttempt,
} from '../lib/rate-limit.js';

const RUN = `test-${crypto.randomBytes(6).toString('hex')}`;
const key = (name: string): string => `${RUN}-${name}`;

type BucketRow = { bucket_key: string; count: number; reset_at: number };

async function bucketRow(k: string): Promise<BucketRow | undefined> {
  const rows = await dbQuery<BucketRow>(
    'SELECT bucket_key, count, reset_at FROM rate_limit_buckets WHERE bucket_key = ?',
    [k],
  );
  return rows[0];
}

async function bucketCount(k: string): Promise<number | undefined> {
  return (await bucketRow(k))?.count;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function cleanupTestRows(): Promise<void> {
  await dbRun('DELETE FROM rate_limit_buckets WHERE bucket_key LIKE ?', [`${RUN}-%`]);
}

const tests: Array<[string, () => Promise<void>]> = [
  [
    'check creates a bucket and allows under the limit',
    async () => {
      const k = key('create');
      const r = await checkRateLimit(k, 5, 60 * 60 * 1000);
      assert.equal(r.allowed, true);
      assert.equal(r.retryAfterSec, 0);
      assert.equal(await bucketCount(k), 1);
      const row = await bucketRow(k);
      assert.ok(row);
      assert.ok(row.reset_at > Date.now());
      assert.ok(row.reset_at <= Date.now() + 60 * 60 * 1000);
    },
  ],
  [
    'sequential checks deny past the limit (denied attempts still increment)',
    async () => {
      const k = key('sequential');
      for (let i = 0; i < 5; i++) {
        assert.equal((await checkRateLimit(k, 5, 60 * 60 * 1000)).allowed, true);
      }
      assert.equal(await bucketCount(k), 5);
      const denied = await checkRateLimit(k, 5, 60 * 60 * 1000);
      assert.equal(denied.allowed, false);
      assert.ok(denied.retryAfterSec >= 1);
      assert.ok(denied.retryAfterSec <= 3600);
      // The increment is unconditional: the denied attempt bumps the
      // counter past the limit (that is what makes the decision
      // unambiguous). The count is internal and resets at window end.
      assert.equal(await bucketCount(k), 6);
      assert.equal((await checkRateLimit(k, 5, 60 * 60 * 1000)).allowed, false);
      assert.equal(await bucketCount(k), 7);
    },
  ],
  [
    'peek never increments, and denies a full bucket',
    async () => {
      const k = key('peek');
      assert.equal((await peekRateLimit(k, 5, 60 * 60 * 1000)).allowed, true);
      assert.equal(await bucketRow(k), undefined);
      assert.equal((await checkRateLimit(k, 5, 60 * 60 * 1000)).allowed, true);
      assert.equal((await peekRateLimit(k, 5, 60 * 60 * 1000)).allowed, true);
      assert.equal(await bucketCount(k), 1);
      for (let i = 0; i < 4; i++) {
        assert.equal((await checkRateLimit(k, 5, 60 * 60 * 1000)).allowed, true);
      }
      assert.equal((await peekRateLimit(k, 5, 60 * 60 * 1000)).allowed, false);
      assert.equal(await bucketCount(k), 5);
    },
  ],
  [
    'window expiry resets the bucket on check, and peek deletes the expired row',
    async () => {
      const k = key('expiry-check');
      await checkRateLimit(k, 5, 60);
      await checkRateLimit(k, 5, 60);
      assert.equal(await bucketCount(k), 2);
      await sleep(90);
      const r = await checkRateLimit(k, 5, 60);
      assert.equal(r.allowed, true);
      assert.equal(await bucketCount(k), 1);

      const k2 = key('expiry-peek');
      await checkRateLimit(k2, 5, 60);
      await sleep(90);
      assert.equal((await peekRateLimit(k2, 5, 60)).allowed, true);
      assert.equal(await bucketRow(k2), undefined);
    },
  ],
  [
    'concurrent increments are atomic: no lost increments, exactly limit allowed',
    async () => {
      const k = key('concurrent-wide');
      const results = await Promise.all(
        Array.from({ length: 50 }, () => checkRateLimit(k, 1000, 60 * 60 * 1000)),
      );
      assert.equal(results.filter((r) => r.allowed).length, 50);
      assert.equal(await bucketCount(k), 50);

      const k2 = key('concurrent-capped');
      const results2 = await Promise.all(
        Array.from({ length: 10 }, () => checkRateLimit(k2, 5, 60 * 60 * 1000)),
      );
      assert.equal(results2.filter((r) => r.allowed).length, 5);
      assert.equal(results2.filter((r) => !r.allowed).length, 5);
      // All ten attempts increment; exactly five were allowed.
      assert.equal(await bucketCount(k2), 10);
    },
  ],
  [
    'reserveLoginAttempt bounds verifications and refund frees one slot',
    async () => {
      const k = key('reserve-refund');
      const first = await reserveLoginAttempt(k, 2, 60 * 60 * 1000);
      const second = await reserveLoginAttempt(k, 2, 60 * 60 * 1000);
      assert.equal(first.allowed, true);
      assert.equal(second.allowed, true);
      assert.equal(first.resetAt, second.resetAt);
      assert.equal(await bucketCount(k), 2);
      await refundLoginAttempt(k, second.resetAt);
      assert.equal(await bucketCount(k), 1);
      const third = await reserveLoginAttempt(k, 2, 60 * 60 * 1000);
      assert.equal(third.allowed, true);
      assert.equal(await bucketCount(k), 2);
      const denied = await reserveLoginAttempt(k, 2, 60 * 60 * 1000);
      assert.equal(denied.allowed, false);
      assert.ok(denied.retryAfterSec >= 1);
    },
  ],
  [
    'refundLoginAttempt from another window is a no-op',
    async () => {
      const k = key('refund-guard');
      const reservation = await reserveLoginAttempt(k, 5, 60 * 60 * 1000);
      assert.equal(reservation.allowed, true);
      await refundLoginAttempt(k, reservation.resetAt + 999);
      assert.equal(await bucketCount(k), 1);
      await refundLoginAttempt(k, reservation.resetAt);
      assert.equal(await bucketCount(k), 0);
    },
  ],
  [
    'concurrent reservations allow exactly the limit',
    async () => {
      const k = key('reserve-concurrent');
      const results = await Promise.all(
        Array.from({ length: 10 }, () => reserveLoginAttempt(k, 5, 60 * 60 * 1000)),
      );
      assert.equal(results.filter((r) => r.allowed).length, 5);
      assert.equal(results.filter((r) => !r.allowed).length, 5);
      assert.equal(await bucketCount(k), 10);
    },
  ],
  [
    'cleanupRateLimitBuckets deletes only expired rows',
    async () => {
      const now = Date.now();
      // Sweep first: earlier cases leave expired rows behind (the
      // 60ms-window case), and the sweep counts every row it removes.
      await cleanupRateLimitBuckets(now);
      const expired = key('cleanup-expired');
      const live = key('cleanup-live');
      await dbRun(
        'INSERT INTO rate_limit_buckets (bucket_key, count, reset_at) VALUES (?, ?, ?)',
        [expired, 5, now - 1000],
      );
      await dbRun(
        'INSERT INTO rate_limit_buckets (bucket_key, count, reset_at) VALUES (?, ?, ?)',
        [live, 1, now + 60 * 60 * 1000],
      );
      const deleted = await cleanupRateLimitBuckets(now);
      assert.equal(deleted, 1);
      assert.equal(await bucketRow(expired), undefined);
      assert.equal(await bucketCount(live), 1);
    },
  ],
  [
    'fail closed: a store error propagates instead of allowing',
    async () => {
      // Drop the table out from under the limiter: the check must
      // reject (the route answers 500), never resolve "allowed".
      await dbRun('DROP TABLE rate_limit_buckets');
      await assert.rejects(checkRateLimit(key('fail-closed'), 5, 60 * 60 * 1000));
      await assert.rejects(peekRateLimit(key('fail-closed-peek'), 5, 60 * 60 * 1000));
      // Put the table back so the run ends in a working state.
      await dbRun(
        `CREATE TABLE IF NOT EXISTS rate_limit_buckets (
           bucket_key TEXT PRIMARY KEY,
           count BIGINT NOT NULL,
           reset_at BIGINT NOT NULL
         )`,
      );
      assert.equal(
        (await checkRateLimit(key('fail-closed-after'), 5, 60 * 60 * 1000)).allowed,
        true,
      );
    },
  ],
  [
    'clientIp: XFF ignored unless proxy mode declared; append=last, overwrite=first, legacy 1 invalid (cycles 11-12)',
    async () => {
      const withXff = new Request('http://localhost/', {
        headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.7' },
      });
      const bare = new Request('http://localhost/');
      const env = process.env as Record<string, string | undefined>;
      const prevMode = env.HEYMUSE_TRUSTED_PROXY;
      const prevEnv = env.NODE_ENV;
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
      try {
        // No declaration: a client-supplied header buys nothing.
        delete env.HEYMUSE_TRUSTED_PROXY;
        assert.equal(clientIp(withXff), 'unknown');
        env.HEYMUSE_TRUSTED_PROXY = 'passthrough';
        assert.equal(clientIp(withXff), 'unknown', 'unrecognised mode is not trusted');
        // Declared modes pick their entry.
        env.HEYMUSE_TRUSTED_PROXY = 'append';
        assert.equal(clientIp(withXff), '198.51.100.7');
        env.HEYMUSE_TRUSTED_PROXY = 'overwrite';
        assert.equal(clientIp(withXff), '203.0.113.9');
        // Cycle 12 (Claude cycle-11 N-3): the legacy '1'
        // spelling is gone. Behind an appending proxy it
        // trusted the client-supplied first entry, so it is
        // now invalid and the header is ignored.
        env.HEYMUSE_TRUSTED_PROXY = '1';
        assert.equal(clientIp(withXff), 'unknown', "legacy '1' is invalid, header ignored");
        // Explicit none: header ignored, shared bucket, and no
        // warning (the operator accepted it; startup logs it).
        env.HEYMUSE_TRUSTED_PROXY = 'none';
        assert.equal(clientIp(withXff), 'unknown', 'declared none ignores XFF');
        env.NODE_ENV = 'production';
        assert.equal(clientIp(bare), 'unknown');
        assert.equal(warnings.length, 0, 'declared none does not warn per request');
        // Declared proxy mode but no header: shared bucket,
        // warns once.
        env.HEYMUSE_TRUSTED_PROXY = 'append';
        assert.equal(clientIp(bare), 'unknown');
        assert.equal(clientIp(bare), 'unknown');
      } finally {
        console.warn = origWarn;
        if (prevMode === undefined) delete env.HEYMUSE_TRUSTED_PROXY;
        else env.HEYMUSE_TRUSTED_PROXY = prevMode;
        if (prevEnv === undefined) delete env.NODE_ENV;
        else env.NODE_ENV = prevEnv;
      }
      assert.equal(warnings.length, 1, 'exactly one shared-bucket warning');
      assert.match(warnings[0]!, /HEYMUSE_TRUSTED_PROXY/);
      assert.match(warnings[0]!, /unknown/);
    },
  ],
];

async function main(): Promise<void> {
  let passed = 0;
  let failed = 0;
  try {
    await ensureSchema();
    for (const [name, fn] of tests) {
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
  } finally {
    await cleanupTestRows();
  }
  console.log(`\n${passed} passed, ${failed} failed, ${tests.length} total`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
