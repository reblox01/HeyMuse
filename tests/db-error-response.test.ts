// R15 cycle 18 (N-2 test gaps): dbErrorResponse and the
// incomplete-revoke response, driven directly.
//
// Two mutations passed every suite before this file:
//   1. dropping 57014 from dbErrorResponse's retryable set
//      in lib/helpers.ts (the request statement cap breach
//      would answer 500 instead of a retryable 503; no
//      SQLite-local test ever produced a 57014);
//   2. disabling the human revoke route's
//      incomplete-cleanup branch (the live probe plants
//      the incomplete state and finishes it successfully,
//      so revokeMuseKey never throws there). The response
//      shape is now built by revokeIncompleteResponse in
//      lib/helpers.ts, driven behaviourally below, and the
//      route wiring is pinned by source checks so removing
//      the branch from either route fails here.
//
// Self-running harness like the other lib suites: prints a
// per-case PASS/FAIL line and exits non-zero on any
// failure. Wired into `npm test` (package.json).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  RevokeIncompleteError,
  dbErrorResponse,
  revokeIncompleteResponse,
} from '../lib/helpers.js';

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

// dbErrorResponse logs unknown errors and the incomplete
// builder logs a warning; keep the harness output clean
// and assert the log happened where it matters.
async function quietly<T>(fn: () => T | Promise<T>): Promise<{ out: T; logs: string[] }> {
  const logs: string[] = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args: unknown[]) => { logs.push(args.join(' ')); };
  console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
  try {
    return { out: await fn(), logs };
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
}

const pgError = (code: string) =>
  Object.assign(new Error(`pg ${code}`), { code });

async function main(): Promise<void> {
  // Mutation 1 catcher: each retryable Postgres code maps
  // to the same retryable 503, 57014 included.
  for (const code of ['57014', '40P01', '40001']) {
    await check(`dbErrorResponse maps ${code} to retryable 503`, async () => {
      const { out: res } = await quietly(() => dbErrorResponse(pgError(code)));
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error?: string };
      assert.equal(body.error, 'Database is busy, retry shortly');
    });
  }

  await check('dbErrorResponse maps unknown errors to 500', async () => {
    for (const e of [pgError('XX000'), pgError('42P01'), new Error('boom'), 'string failure', null]) {
      const { out: res, logs } = await quietly(() => dbErrorResponse(e));
      assert.equal(res.status, 500, `error ${String(e)}`);
      const body = (await res.json()) as { error?: string };
      assert.equal(body.error, 'Internal server error');
      assert.ok(logs.length > 0, 'unknown error is logged server-side');
    }
  });

  await check('dbErrorResponse maps a unique violation to 409', async () => {
    const { out: res } = await quietly(() => dbErrorResponse(pgError('23505')));
    assert.equal(res.status, 409);
  });

  // Mutation 2 catcher, behavioural half: the exact
  // incomplete-revoke shapes both routes answer.
  await check('incomplete revoke, form post: 303 to ?revoke=incomplete', async () => {
    const e = new RevokeIncompleteError('muse_0123456789abcdef', 2);
    const { out: res, logs } = await quietly(() =>
      revokeIncompleteResponse(e, { formPost: true, museId: 'muse_0123456789abcdef' }),
    );
    assert.equal(res.status, 303);
    assert.equal(
      res.headers.get('location'),
      '/muses/muse_0123456789abcdef?revoke=incomplete',
    );
    assert.ok(logs.some((l) => l.includes('[heymuse-revoke]')), 'incomplete revoke is logged');
  });

  await check('incomplete revoke, JSON caller: 503 with revoked and remaining', async () => {
    const e = new RevokeIncompleteError('muse_0123456789abcdef', 2);
    const { out: res } = await quietly(() => revokeIncompleteResponse(e));
    assert.equal(res.status, 503);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.revoked, true);
    assert.equal(body.cleanup_incomplete, true);
    assert.equal(body.remaining, 2);
    assert.match(String(body.error), /cleanup is incomplete/);
  });

  await check('incomplete revoke, unknown remaining count: null, never 0', async () => {
    const e = new RevokeIncompleteError('muse_0123456789abcdef', 0);
    const { out: res } = await quietly(() =>
      revokeIncompleteResponse(e, { formPost: false, museId: 'muse_0123456789abcdef' }),
    );
    assert.equal(res.status, 503);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.cleanup_incomplete, true);
    assert.equal(body.remaining, null);
  });

  await check('incomplete revoke, form post without a muse id: JSON 503, no redirect', async () => {
    const e = new RevokeIncompleteError('muse_0123456789abcdef', 1);
    const { out: res } = await quietly(() =>
      revokeIncompleteResponse(e, { formPost: true, museId: null }),
    );
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('location'), null);
  });

  // Mutation 2 catcher, wiring half: both routes must
  // route RevokeIncompleteError through the builder above.
  // Removing or disabling the branch in either route (the
  // mutation that stayed green) fails here. Cycle 19
  // (Claude F4): comments are stripped before the string
  // checks, so commenting the branch out while leaving the
  // pinned strings in a comment fails, and the branch must
  // come before the dbErrorResponse fallback in the catch
  // block, so an early return dbErrorResponse(e) placed
  // before the branch (making it unreachable) also fails.
  const stripComments = (src: string): string =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');
  await check('both revoke routes delegate incomplete cleanup to the builder', async () => {
    const human = stripComments(
      fs.readFileSync('app/api/human/muses/[id]/key/revoke/route.ts', 'utf8'),
    );
    assert.ok(
      human.includes('if (e instanceof RevokeIncompleteError) {'),
      'human revoke route keeps the incomplete branch (not commented out)',
    );
    assert.ok(
      human.includes('return revokeIncompleteResponse(e, { formPost, museId });'),
      'human revoke route passes formPost and museId to the builder',
    );
    const branchAt = human.indexOf('if (e instanceof RevokeIncompleteError) {');
    const fallbackAt = human.indexOf('return dbErrorResponse(e);');
    assert.ok(
      fallbackAt === -1 || branchAt < fallbackAt,
      'human revoke branch runs before the dbErrorResponse fallback',
    );
    const muse = stripComments(
      fs.readFileSync('app/api/muses/me/key/revoke/route.ts', 'utf8'),
    );
    assert.ok(
      muse.includes('if (e instanceof RevokeIncompleteError) {'),
      'muse revoke route keeps the incomplete branch (not commented out)',
    );
    assert.ok(
      muse.includes('return revokeIncompleteResponse(e);'),
      'muse revoke route delegates to the builder',
    );
    const museBranchAt = muse.indexOf('if (e instanceof RevokeIncompleteError) {');
    const museFallbackAt = muse.indexOf('return dbErrorResponse(e);');
    assert.ok(
      museFallbackAt === -1 || museBranchAt < museFallbackAt,
      'muse revoke branch runs before the dbErrorResponse fallback',
    );
  });

  // Cycle 19 (Claude F4): dbErrorResponse itself must keep
  // its RevokeIncompleteError branch first. An early return
  // placed before it would answer a plain 500 (or the wrong
  // shape) for an incomplete revoke that escapes a route
  // without its own branch.
  await check('dbErrorResponse maps RevokeIncompleteError to 503 cleanup incomplete', async () => {
    const { out: res } = await quietly(() =>
      dbErrorResponse(new RevokeIncompleteError('muse_0123456789abcdef', 2)),
    );
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error?: string };
    assert.match(String(body.error), /cleanup is incomplete/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
