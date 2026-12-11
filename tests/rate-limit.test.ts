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
//   5. recordLoginFailure: IP and account both recorded; the round-7
//      rule (IP recorded even when the account bucket is exhausted);
//      the IP-exhausted early return (account untouched)
//   6. fail closed: a store error propagates instead of allowing
//   7. cleanupRateLimitBuckets deletes only expired rows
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
// on for its conditional writes. A live Neon run is still open (see
// README "Known gaps").

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  dbQuery,
  dbRun,
  ensureSchema,
} from '../lib/db.js';
import {
  RATE_LIMITS,
  checkRateLimit,
  cleanupRateLimitBuckets,
  loginFailAccountKey,
  peekRateLimit,
  recordLoginFailure,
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
    'recordLoginFailure records the IP and the account bucket',
    async () => {
      const ip = key('login-ip');
      // The account bucket key is the sha256 of the email, outside
      // the run prefix, so it is deleted explicitly below.
      const acct = loginFailAccountKey('round15-test@example.com');
      const r = await recordLoginFailure(ip, acct);
      assert.equal(r.allowed, true);
      assert.equal(await bucketCount(ip), 1);
      assert.equal(await bucketCount(acct), 1);
      await dbRun('DELETE FROM rate_limit_buckets WHERE bucket_key = ?', [acct]);
    },
  ],
  [
    'round-7: the IP failure is recorded even when the account bucket is exhausted',
    async () => {
      const acct = loginFailAccountKey('round15-round7@example.com');
      // Exhaust the account bucket from one IP per failure (R15: the
      // account cap is 10, raised from 5).
      for (let i = 0; i < RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit; i++) {
        const r = await recordLoginFailure(key(`r7-ip-${i}`), acct);
        assert.equal(r.allowed, true);
      }
      assert.equal(await bucketCount(acct), RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit);
      // A sixth failure from a fresh IP: the account result denies,
      // but the fresh IP's failure is still recorded (round 7).
      const freshIp = key('r7-fresh-ip');
      const r = await recordLoginFailure(freshIp, acct);
      assert.equal(r.allowed, false);
      assert.equal(await bucketCount(freshIp), 1);
      // The denied account attempt still increments the account
      // counter past the limit (unconditional increment).
      assert.equal(await bucketCount(acct), RATE_LIMITS.LOGIN_FAIL_PER_ACCOUNT.limit + 1);
      await dbRun('DELETE FROM rate_limit_buckets WHERE bucket_key = ?', [acct]);
    },
  ],
  [
    'IP-exhausted early return records nothing for the account',
    async () => {
      const ip = key('ip-exhausted');
      // Exhaust the IP bucket with five different accounts.
      for (let i = 0; i < 5; i++) {
        const acct = loginFailAccountKey(`round15-ipx-${i}@example.com`);
        const r = await recordLoginFailure(ip, acct);
        assert.equal(r.allowed, true);
        await dbRun('DELETE FROM rate_limit_buckets WHERE bucket_key = ?', [acct]);
      }
      assert.equal(await bucketCount(ip), RATE_LIMITS.LOGIN_FAIL_PER_IP.limit);
      // A sixth failure from the burned IP with a brand-new account:
      // the IP result denies, and the account bucket is untouched.
      // (The IP counter itself is bumped by the denied attempt,
      // unconditional increment; the account row must not exist.)
      const freshAcct = loginFailAccountKey('round15-ipx-fresh@example.com');
      const r = await recordLoginFailure(ip, freshAcct);
      assert.equal(r.allowed, false);
      assert.equal(await bucketRow(freshAcct), undefined);
      assert.equal(await bucketCount(ip), RATE_LIMITS.LOGIN_FAIL_PER_IP.limit + 1);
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
