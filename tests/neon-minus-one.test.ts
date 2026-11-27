// Mocked-driver tests for the N-R4-04 follow-up-read path
// (lib/db.ts resolveLanded), the -1 branch of the rotate/claim
// routes (app/api/muses/me/key/rotate/route.ts,
// app/api/muses/me/claim/route.ts).
//
// Background: on Neon the adapter can return changes === -1
// ("rowCount unknown"), so the routes re-read the row when
// changes is -1 and count the write as landed only when the read
// proves THIS request's write landed (rotate: stored hash equals
// the new key's hash; claim: stored owner_id is this human's id).
// The -1 branch never triggers on SQLite (changes is always 0 or
// 1 there) and R13 (NO_MINUS_ONE, round 12) did not observe it
// for DML on Neon either (live probe of 11 DML operations,
// rowCount always numeric), so it stays as a safety net that no
// live run exercises. R14 (R13-NEW-12): "not observed" is the
// precise claim, not "cannot happen": the probe is recorded in
// docs/neon-minus-one-probe.md (project since deleted, script
// never committed), and the mechanism behind it is that Postgres
// DML command tags always carry a count. This file exercises the
// branch with a mocked driver: the "verify" is a stub standing in
// for the follow-up read, so the decision and the laziness (verify
// runs ONLY on -1) are covered without a Neon database. The
// actual verify SQL and attribution comparison live in the routes
// and are verified by the live SQLite smoke run for the 0/1
// paths; the -1 SQL itself (rotate: SELECT api_key_hash FROM
// muses WHERE id = ?; claim: SELECT owner_id FROM muses WHERE
// id = ?) is NOT covered by a live run, because those reads only
// ever run on -1, which never happens on SQLite. A route-level
// test with dbRun shimmed to return -1 after the real UPDATE
// would exercise the actual reads. A verify that throws after
// the write landed propagates (the route answers 500 and the new
// key is lost to the caller); acceptable given how rarely -1 can
// occur, but a real consequence, not a silent one.
//
// The repo has no test runner, so this file is a self-running
// harness like tests/n-r4-04.test.ts: it imports the real
// resolveLanded from lib/db.ts, prints a per-case PASS/FAIL line
// and a summary, and exits non-zero if any case fails.
//
// How to run (offline, from the repo root, after `npm install`):
//   ./node_modules/.bin/tsc -p tests/tsconfig.json
//   node .test-out/tests/neon-minus-one.test.js

import assert from 'node:assert/strict';
import { resolveLanded } from '../lib/db.js';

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

function mockVerify(result: boolean): { fn: () => Promise<boolean>; calls: () => number } {
  let n = 0;
  return {
    fn: async () => {
      n++;
      return result;
    },
    calls: () => n,
  };
}

async function main(): Promise<void> {
  await check('-1 + read proves the write landed -> landed, read consulted once', async () => {
    const v = mockVerify(true);
    assert.strictEqual(await resolveLanded(-1, v.fn), true);
    assert.strictEqual(v.calls(), 1);
  });

  await check('-1 + read proves the write did NOT land -> not landed, read consulted once', async () => {
    const v = mockVerify(false);
    assert.strictEqual(await resolveLanded(-1, v.fn), false);
    assert.strictEqual(v.calls(), 1);
  });

  await check('0 (lost race) + read would say otherwise -> still not landed, read NOT consulted', async () => {
    const v = mockVerify(true);
    assert.strictEqual(await resolveLanded(0, v.fn), false);
    assert.strictEqual(v.calls(), 0);
  });

  await check('1 (landed) -> landed, read NOT consulted', async () => {
    const v = mockVerify(false);
    assert.strictEqual(await resolveLanded(1, v.fn), true);
    assert.strictEqual(v.calls(), 0);
  });

  await check('2 (unexpected multi-row) -> not landed, read NOT consulted', async () => {
    const v = mockVerify(true);
    assert.strictEqual(await resolveLanded(2, v.fn), false);
    assert.strictEqual(v.calls(), 0);
  });

  await check('-1 + read throws -> the error propagates, not swallowed into a 409', async () => {
    await assert.rejects(
      resolveLanded(-1, async () => {
        throw new Error('follow-up read failed');
      }),
      /follow-up read failed/,
    );
  });

  console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
