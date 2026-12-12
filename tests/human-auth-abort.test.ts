// Registration / login cancellation tests (round 11, Group B).
//
// What this covers: aborts at every stage of the human register and
// login flows, and what they leave behind in the DB:
//   1. deleteSession returns the deleted-row count (1 / 0, no throw)
//   2. abort BEFORE the INSERT INTO humans (during the first scrypt)
//   3. abort BEFORE the INSERT, while the first server-side write
//      is blocked (write lock held). Round 15: the rate-limit upsert
//      is now the first write, so under a held lock the abort lands
//      there, not in the INSERT: the scrypt after the lock releases
//      observes the aborted signal and the flow returns before the
//      INSERT, so no human row and no session. (The old form of this
//      case expected the NEW-R11-B9 residual, a committed log-in-able
//      account with no session; that residual still exists on Neon,
//      where the INSERT window is a network round-trip, but under
//      SQLite's database-wide write lock the upsert absorbs the abort
//      first. The post-INSERT abort guard itself is still covered by
//      case 4.)
//   4. abort AFTER the INSERT, during the dummy scrypt (pre-check path)
//   5. abort AFTER the final abort check / during createSession's
//      INSERT (write lock held; post-check path)
//   6. login: abort during createSession's INSERT (write lock held)
//   7. controls: normal register + login still work (201/200, /me 200)
//
// How to run (from the repo root, after `npm install`):
//   1. Start a production server on a FRESH SQLite DB:
//        rm -rf data && npm run build && HEYMUSE_ALLOW_SQLITE=1 HEYMUSE_REGISTRATION_INVITE_CODE=heymuse-test-invite HEYMUSE_TRUSTED_PROXY=append npm run start -- -p 5102
//      (or `npx next start -p 5102`; the DB must be the copy's
//      ./data/heymuse.db, i.e. start the server from the repo root.)
//      HEYMUSE_ALLOW_SQLITE=1 is the production-SQLite override
//      (production refuses SQLite without it, R15); the invite code
//      is the R15 registration gate, and must match
//      HEYMUSE_TEST_INVITE_CODE below.
//   2. Compile and run:
//        ./node_modules/.bin/tsc -p tests/tsconfig.json
//        node .test-out/tests/human-auth-abort.test.js
//   Env: HEYMUSE_TEST_BASE_URL (default http://127.0.0.1:5102),
//   HEYMUSE_TEST_DB (default ./data/heymuse.db, relative to CWD),
//   HEYMUSE_TEST_INVITE_CODE (default 'heymuse-test-invite': must
//   match the HEYMUSE_REGISTRATION_INVITE_CODE the server was
//   started with, R15 invite-only gate).
//   The test FAILS FAST with instructions if the server is not up.
//   Each register attempt uses a distinct time-based X-Forwarded-For
//   last entry so the 5/hr per-IP register limit never trips.
//
// The widened-window recipe: cases 3, 5 and 6 hold the SQLite write
// lock (BEGIN IMMEDIATE from a second connection) so the server-side
// INSERT blocks in its 5s busy_timeout instead of committing in ~1ms:
// the abort then lands deterministically inside the blocked INSERT
// instead of in a millisecond-wide race. The delay lives entirely
// in this harness (the lock, plus the abort/release timers below),
// with one exception, added round 11 (NEW-R11-B8Y): the routes
// themselves yield 10ms to the event loop before the
// post-createSession re-check, because on SQLite the INSERT is
// synchronous and never yields, so an abort delivered during it is
// invisible to an immediate re-check. That yield is not a timing
// delay in the harness sense: it only lets the next poll phase
// deliver a pending disconnect before the check runs, and it is
// best-effort, not a guarantee (see the route comments, and the
// case-5 note below).
//
// Case 5 depends on the 10ms event-loop yield the routes do before
// the post-createSession re-check (NEW-R11-B8Y): on SQLite the
// INSERT is synchronous and never yields, so without that yield an
// abort delivered during the INSERT is invisible to the re-check
// and the case fails with 1 orphan session. That is the point of
// the case: it guards the yield. The yield is best-effort, not a
// guarantee (NEW-R11-7, round 12): under load a poll phase may not
// run before the timers phase, and the yield then misses the
// abort. If this case ever fails under load, that is the honest
// limit of the guard, not a flaw in the case.
//
// This file is a self-running harness in the same style as
// tests/to-postgres.test.ts: it prints a per-case PASS/FAIL line and
// a summary, and exits non-zero if any case fails.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSession, deleteSession } from '../lib/human-auth.js';

const BASE = process.env.HEYMUSE_TEST_BASE_URL || 'http://127.0.0.1:5102';
const DB = process.env.HEYMUSE_TEST_DB || './data/heymuse.db';
const PASSWORD = 'Str0ng!Passw0rd';
const WRONG_PASSWORD = 'Wr0ng!Passw0rd';
// R15: registration is invite-only; every register body carries the
// code the server was started with (HEYMUSE_REGISTRATION_INVITE_CODE).
const INVITE_CODE = process.env.HEYMUSE_TEST_INVITE_CODE || 'heymuse-test-invite';
const registerBody = (email: string, password: string): Record<string, unknown> => ({
  email,
  password,
  invite_code: INVITE_CODE,
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let ipCounter = 0;
// Distinct, time-based X-Forwarded-For last entry per call, so the
// 5/hr per-IP register bucket never trips across test runs.
const nextIp = (): string => {
  const sec = Math.floor(Date.now() / 1000);
  return `198.51.100.${((sec + ipCounter++) % 250) + 1}`;
};

const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout = 5000');

function humanByEmail(email: string): { id: string; created_at: number } | null {
  const rows = db.prepare('SELECT id, created_at FROM humans WHERE email = ?').all(email) as Array<{
    id: string;
    created_at: number;
  }>;
  return rows[0] ?? null;
}
function sessionsFor(humanId: string): number {
  const rows = db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE human_id = ?').all(humanId) as Array<{
    c: number;
  }>;
  return rows[0]?.c ?? 0;
}

/** Hold the SQLite write lock so a server-side INSERT blocks in its
 * busy_timeout instead of committing. Retries BEGIN IMMEDIATE: the
 * server may briefly hold the lock itself (e.g. during the humans
 * INSERT, ~1ms). Release within 5s (the server's busy_timeout). */
function holdWriteLock(): () => void {
  const lockDb = new DatabaseSync(DB);
  lockDb.exec('PRAGMA busy_timeout = 5000');
  for (let i = 0; i < 100; i++) {
    try {
      lockDb.exec('BEGIN IMMEDIATE');
      return () => {
        try {
          lockDb.exec('COMMIT');
        } catch {
          /* already released */
        }
        lockDb.close();
      };
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  lockDb.close();
  throw new Error('could not acquire write lock');
}

async function getCsrf(): Promise<{ token: string; cookie: string }> {
  const r = await fetch(`${BASE}/api/human/csrf`, { headers: { 'x-forwarded-for': nextIp() } });
  assert.equal(r.status, 200, 'csrf endpoint must answer 200 (is the server running?)');
  const j = (await r.json()) as { csrf_token: string };
  const setCookie = r.headers.get('set-cookie') || '';
  const cookie = (setCookie.match(/heymuse_csrf=[^;]+/) || [''])[0]!;
  return { token: j.csrf_token, cookie };
}

type PostResult = { status: number | 'ABORTED'; ms: number; text: string; headers: Headers };

/** POST with a caller-owned AbortController: the caller decides
 * exactly when to abort. Returns the promise and the abort fn. */
function postAbortable(
  path: string,
  body: Record<string, unknown>,
  auth: { cookie: string; token: string },
): { p: Promise<PostResult>; abort: () => void } {
  const ctrl = new AbortController();
  const t0 = Date.now();
  const p = (async (): Promise<PostResult> => {
    try {
      const r = await fetch(`${BASE}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': nextIp(),
          cookie: auth.cookie,
          'x-csrf-token': auth.token,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      return { status: r.status, ms: Date.now() - t0, text: await r.text(), headers: r.headers };
    } catch {
      return { status: 'ABORTED', ms: Date.now() - t0, text: '', headers: new Headers() };
    }
  })();
  return { p, abort: () => ctrl.abort() };
}

async function post(path: string, body: Record<string, unknown>, auth: { cookie: string; token: string }): Promise<PostResult> {
  return (await postAbortable(path, body, auth)).p;
}

function sessionCookie(headers: Headers): string {
  const sc = headers.get('set-cookie') || '';
  return (sc.match(/heymuse_session=[^;]+/) || [''])[0]!;
}

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function main(): Promise<void> {
  // Fail fast with instructions when the server is not up.
  try {
    const r = await fetch(`${BASE}/api/human/csrf`);
    assert.equal(r.status, 200);
  } catch {
    console.error(
      `Server not reachable at ${BASE}. Start it first from the repo root on a fresh DB:\n` +
        `  rm -rf data && npm run build && npm run start -- -p 5102\n` +
        `then: ./node_modules/.bin/tsc -p tests/tsconfig.json && node .test-out/tests/human-auth-abort.test.js`,
    );
    process.exit(2);
  }

  // 1. deleteSession returns the deleted-row count (lib level).
  await check('deleteSession returns 1 then 0, never throws', async () => {
    const humanId = 'human_test_abort';
    db.prepare('INSERT OR IGNORE INTO humans (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)').run(
      humanId,
      'abort-test-lib@example.com',
      'scrypt$131072$8$1$00000000000000000000000000000000$0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      Date.now(),
    );
    const session = await createSession(humanId);
    assert.equal(await deleteSession(session.id), 1, 'first delete deletes 1 row');
    assert.equal(await deleteSession(session.id), 0, 'second delete deletes 0 rows');
    assert.equal(await deleteSession('sess_does_not_exist'), 0, 'missing id deletes 0 rows, no throw');
    db.prepare('DELETE FROM humans WHERE id = ?').run(humanId);
  });

  // 7a. Control: normal register works.
  const controlEmail = `abort-control-${Date.now()}@example.com`;
  await check('control: normal register 201 + /me 200', async () => {
    const auth = await getCsrf();
    const res = await post('/api/human/register', registerBody(controlEmail, PASSWORD), auth);
    assert.equal(res.status, 201, `expected 201, got ${res.status}: ${res.text}`);
    const me = await fetch(`${BASE}/api/human/me`, { headers: { cookie: sessionCookie(res.headers) } });
    assert.equal(me.status, 200, `expected /me 200, got ${me.status}`);
    assert.equal(sessionsFor(humanByEmail(controlEmail)!.id), 1, 'control register mints 1 session');
  });

  // R15 gate controls: without the code, and with a wrong code,
  // registration answers 403 and creates no account.
  await check('control: register without invite code is 403', async () => {
    const auth = await getCsrf();
    const email = `abort-gate-no-code-${Date.now()}@example.com`;
    const res = await post('/api/human/register', { email, password: PASSWORD }, auth);
    assert.equal(res.status, 403, `expected 403, got ${res.status}: ${res.text}`);
    assert.equal(humanByEmail(email), null, 'no account created without a code');
  });
  await check('control: register with wrong invite code is 403', async () => {
    const auth = await getCsrf();
    const email = `abort-gate-wrong-code-${Date.now()}@example.com`;
    const res = await post(
      '/api/human/register',
      { email, password: PASSWORD, invite_code: 'wrong-code' },
      auth,
    );
    assert.equal(res.status, 403, `expected 403, got ${res.status}: ${res.text}`);
    assert.equal(humanByEmail(email), null, 'no account created with a wrong code');
  });

  // 7b. Control: normal login works.
  await check('control: normal login 200 + /me 200', async () => {
    const auth = await getCsrf();
    const res = await post('/api/human/login', { email: controlEmail, password: PASSWORD }, auth);
    assert.equal(res.status, 200, `expected 200, got ${res.status}: ${res.text}`);
    const me = await fetch(`${BASE}/api/human/me`, { headers: { cookie: sessionCookie(res.headers) } });
    assert.equal(me.status, 200, `expected /me 200, got ${me.status}`);
  });

  // 2. Abort BEFORE the INSERT (during the first scrypt, ~50ms in).
  await check('abort before INSERT: no human row, no session', async () => {
    const email = `abort-before-${Date.now()}@example.com`;
    const auth = await getCsrf();
    const { p, abort } = postAbortable('/api/human/register', registerBody(email, PASSWORD), auth);
    setTimeout(() => abort(), 50);
    const res = await p;
    assert.equal(res.status, 'ABORTED', `expected client abort, got ${res.status}`);
    await sleep(1000);
    assert.equal(humanByEmail(email), null, 'no human row may exist');
  });

  // 3. Abort BEFORE the INSERT, while the first server-side write is
  // blocked (write lock held). Round 15: the rate-limit upsert is the
  // first write now, so the abort lands while it is blocked, and the
  // scrypt after the lock releases observes the aborted signal, so
  // the flow returns before the INSERT: no human row, no session.
  // This is strictly better than the old residual (a committed,
  // log-in-able account with no session, NEW-R11-B9), and the
  // post-INSERT abort guard is still covered by case 4 below.
  await check('abort before INSERT (blocked in rate-limit upsert): no human row, no session', async () => {
    const email = `abort-insert-${Date.now()}@example.com`;
    const auth = await getCsrf();
    const release = holdWriteLock();
    const { p, abort } = postAbortable('/api/human/register', registerBody(email, PASSWORD), auth);
    setTimeout(() => abort(), 800);
    await sleep(1100);
    release();
    const res = await p;
    assert.equal(res.status, 'ABORTED', `expected client abort, got ${res.status}`);
    // Server still runs the upsert and the scrypt after the lock
    // releases, then observes the abort and returns before INSERT.
    await sleep(2500);
    assert.equal(humanByEmail(email), null, 'no human row may exist');
  });

  // 4. Abort AFTER the INSERT, during the dummy scrypt.
  await check('abort during dummy scrypt: human exists, 0 sessions', async () => {
    const email = `abort-dummy-${Date.now()}@example.com`;
    const auth = await getCsrf();
    const { p, abort } = postAbortable('/api/human/register', registerBody(email, PASSWORD), auth);
    let human = null;
    for (let i = 0; i < 100; i++) {
      await sleep(50);
      human = humanByEmail(email);
      if (human) break;
    }
    assert.ok(human, 'human row must appear (INSERT committed)');
    abort();
    const res = await p;
    assert.equal(res.status, 'ABORTED', `expected client abort, got ${res.status}`);
    await sleep(1000);
    assert.equal(sessionsFor(human!.id), 0, 'no session may be minted');
  });

  // 5. Abort AFTER the final abort check: during createSession's
  // INSERT (write lock held, anchored to the human row appearing).
  await check('abort during createSession INSERT: 0 orphan sessions', async () => {
    const email = `abort-session-${Date.now()}@example.com`;
    const auth = await getCsrf();
    const { p, abort } = postAbortable('/api/human/register', registerBody(email, PASSWORD), auth);
    let human = null;
    let rowSeenAt = 0;
    for (let i = 0; i < 100; i++) {
      await sleep(50);
      human = humanByEmail(email);
      if (human) {
        rowSeenAt = Date.now();
        break;
      }
    }
    assert.ok(human, 'human row must appear (INSERT committed)');
    const release = holdWriteLock();
    // Dummy verify lasts ~500ms after the row appears, so the
    // createSession INSERT starts ~500ms after rowSeenAt; abort at
    // +1200ms lands while it is blocked, release at +2000ms is
    // inside the 5s busy_timeout.
    setTimeout(() => abort(), Math.max(0, rowSeenAt + 1200 - Date.now()));
    await sleep(Math.max(0, rowSeenAt + 2000 - Date.now()));
    release();
    const res = await p;
    assert.equal(res.status, 'ABORTED', `expected client abort, got ${res.status}`);
    await sleep(1500);
    assert.equal(sessionsFor(human!.id), 0, 'no orphan session may survive the post-createSession guard');
  });

  // 6. Login: abort during createSession's INSERT (write lock held).
  await check('login abort during createSession INSERT: 0 new sessions', async () => {
    const before = sessionsFor(humanByEmail(controlEmail)!.id);
    const auth = await getCsrf();
    const release = holdWriteLock();
    const { p, abort } = postAbortable('/api/human/login', { email: controlEmail, password: PASSWORD }, auth);
    // Verify takes ~500-900ms, then the INSERT blocks; abort at
    // 2000ms lands while blocked, release at 2500ms is inside
    // the 5s busy_timeout.
    setTimeout(() => abort(), 2000);
    await sleep(2500);
    release();
    const res = await p;
    assert.equal(res.status, 'ABORTED', `expected client abort, got ${res.status}`);
    await sleep(1500);
    assert.equal(
      sessionsFor(humanByEmail(controlEmail)!.id),
      before,
      'no new session may survive the login post-createSession guard',
    );
  });

  // Wrong-password re-register still answers the 201 decoy (no
  // regression from the item-12 timing scrypt).
  await check('control: wrong-password re-register still 201 decoy', async () => {
    const auth = await getCsrf();
    const res = await post('/api/human/register', registerBody(controlEmail, WRONG_PASSWORD), auth);
    assert.equal(res.status, 201, `expected 201 decoy, got ${res.status}: ${res.text}`);
    const body = JSON.parse(res.text) as { human_id: string };
    assert.notEqual(body.human_id, humanByEmail(controlEmail)!.id, 'decoy carries a fresh id, not the real one');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
