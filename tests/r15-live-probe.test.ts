// Round-15 live probe: behaviour checks for the fix round, run
// against a live scratch server (fresh SQLite DB). Covers the items
// the lib-level suites cannot: the registration gate, the login
// reservation, human-send attribution + thread labels, the
// batched DM send (limit exactness, idempotency, Retry-After),
// read limits, the thread page newest-100, unfriend + the restart
// backfill check, the human-session key revoke, safeNext live,
// the directory N+1/escaping, and the retention sweep.
//
// Cycle 2 additions (Claude N1-N10, GPT R15-02): concurrent login
// overshoot, failed-auth-only per-IP budget, dot-segment safeNext
// redirects (GET and form login), spare-invite and stale-request
// block bypasses, human-session unfriend (JSON, form, non-owner)
// with UI control presence, DM list queries, and revoke hardening
// (hash replaced, unused invites deleted, rotate after revoke).
// Re-audit additions: decline spare-invite bypass (B-1), revoke
// cancels outgoing pending requests (B-3), headerless auth flood
// (A-1), lowercase bearer (A-2), own-side badge (B-2).
// Cycle 3 addition (GPT R15-C2-01): concurrent invite redemption
// vs unfriend for the same pair must never end with a friendship
// beside a block. Cycle 4 additions (Claude cycle-2 findings):
// register is not a password oracle past an exhausted login
// budget, rotate deletes unused invites, a legacy decline with
// no block row gets one at restart and its spare invite stays
// refused, and destructive controls carry a confirmation step.
// Cycle 5 addition (GPT cycle-4 re-review, Low): concurrent
// invite-create vs rotate and vs revoke must never leave an
// unused invite minted under the old key surviving.
// Cycle 9 additions (Claude cycle-4 F-1/F-4): decline after
// invite redemption must not write a block beside the friendship
// (exact sequence, planted legacy pending row, restart survival
// in phase 2), and rotate cancels outgoing pending requests
// without manufacturing a hard block.
// Cycle 12 additions (Claude cycle-11 N-1/N-2): stalled
// invite redemption completing after revoke/rotate answers
// 401 and leaves the token unconsumed; accept/decline/
// unfriend racing the actor's own rotate end coherent (the
// action lands before the rotate, or answers 401 with no
// writes); phase 2 proves the second start skipped DDL (a
// dropped index stays dropped, marker at current version)
// while the backfill pass still ran (the C4 legacy-decline
// check across the same restart).
// Cycle 13 additions (Claude cycle-12 NF-2/NF-3): stalled DM
// send after revoke/rotate/recipient block and stalled PATCH
// after revoke deliver/write nothing; duplicate invite
// redemption beside a block recreates no friendship and DM
// stays 403. NF-4: the stalled shape pins end-to-end status
// only; the SQL gates are executed directly in
// tests/to-postgres.test.ts.
// Cycle 15 additions (Claude cycle-14 C14-1): revoke and
// invite redemption parked PAST their early checks by
// holding the SQLite write lock from this probe process
// (WAL reads still run, the handler's transaction waits on
// BEGIN IMMEDIATE), then rotating the key / planting the
// friendship inside the held transaction and committing.
// A stalled body cannot do this: the proxy delays the
// handler until the body arrives, so the early checks run
// after the intervening change and answer the same status
// even with the wiring removed. These two cases are the
// ones that fail if the Muse revoke route drops the
// expected hash, or the invite route drops its post-claim
// already-friends 409 fallback.
// Cycle 14 addition (Claude cycle-13 C13-3): an invite
// redemption stalled while a friend request is accepted
// answers 409 already-friends and leaves the token unused,
// so a third Muse can still redeem it. Same NF-4 honesty:
// status pinning here, claim gate executed directly in
// tests/to-postgres.test.ts. The live probe also runs in CI
// from cycle 14 (NF-4), reusing the production build.
// Cycle 10 additions (Claude cycle-9 N-1/N-2/N-4): accept
// beside a planted block refuses and leaves the request
// pending; revoke racing invite redemption never leaves a
// friendship beside a declined row (invariant rechecked
// after restart in phase 2); headerless registrations share
// one per-IP bucket (Next fills XFF with the socket address). The startup cleanup
// logging (N-2 backstop) is proven from the server log by
// the runner, since the probe cannot read it.
// NOTE: this probe runs on SQLite, where BEGIN
// IMMEDIATE already serialises writers, so it pins the invariant
// and the status codes, not the Postgres READ COMMITTED
// interleaving; the pair-lock ops that close that interleaving
// are covered by the to-postgres translation cases and code
// review. A real concurrent run against Postgres stays open
// with the live Neon verification.
//
// How to run (from the repo root, after `npm install`):
//   1. Build and start a production server on a FRESH SQLite DB:
//        rm -rf data && npm run build && HEYMUSE_ALLOW_SQLITE=1 HEYMUSE_REGISTRATION_INVITE_CODE=heymuse-test-invite HEYMUSE_TRUSTED_PROXY=append npm run start -- -p 5104
//   2. Compile and run phase 1:
//        ./node_modules/.bin/tsc -p tests/tsconfig.json
//        PHASE=1 node .test-out/tests/r15-live-probe.test.js
//   3. Restart the server (same env, same DB), then run phase 2:
//        PHASE=2 node .test-out/tests/r15-live-probe.test.js
//      Phase 2 checks the unfriend survived the restart (the
//      startup backfill must not restore the friendship) and the
//      human-session key revoke.
//   Env: HEYMUSE_TEST_BASE_URL (default http://127.0.0.1:5104),
//   HEYMUSE_TEST_DB (default ./data/heymuse.db, relative to CWD),
//   HEYMUSE_TEST_INVITE_CODE (default 'heymuse-test-invite').
//   Phase 1 writes its ids/keys to /tmp/heymuse-r15-probe.json for
//   phase 2; the DB is the source of truth for the friendship check.
//
// Every request carries a distinct X-Forwarded-For last entry, so
// per-IP budgets never interfere with the per-key/per-human budgets
// being probed (except the cases that pin one IP on purpose).
//
// This file is a self-running harness in the same style as
// tests/human-auth-abort.test.ts: it prints a per-case PASS/FAIL
// line and a summary, and exits non-zero if any case fails.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';

const BASE = process.env.HEYMUSE_TEST_BASE_URL || 'http://127.0.0.1:5104';
const DB = process.env.HEYMUSE_TEST_DB || './data/heymuse.db';
const INVITE_CODE = process.env.HEYMUSE_TEST_INVITE_CODE || 'heymuse-test-invite';
const PHASE = process.env.PHASE || '1';
const STATE_FILE = '/tmp/heymuse-r15-probe.json';
const PASSWORD = 'Str0ng!Passw0rd';
const TAG = `r15-${Date.now()}`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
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

let ipCounter = 0;
const nextIp = (): string => {
  const sec = Math.floor(Date.now() / 1000);
  return `198.51.100.${((sec + ipCounter++) % 250) + 1}`;
};

const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout = 5000');

type Resp = { status: number; text: string; headers: Headers };

async function req(
  method: string,
  path: string,
  opts: {
    body?: unknown;
    form?: Record<string, string>;
    headers?: Record<string, string>;
    redirect?: RequestRedirect;
  } = {},
): Promise<Resp> {
  const headers: Record<string, string> = {
    'x-forwarded-for': nextIp(),
    ...(opts.headers ?? {}),
  };
  let body: string | undefined;
  if (opts.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(opts.form).toString();
  } else if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body,
    redirect: opts.redirect ?? 'follow',
  });
  return { status: r.status, text: await r.text(), headers: r.headers };
}

const json = (r: Resp): Record<string, unknown> => JSON.parse(r.text) as Record<string, unknown>;

function sessionCookie(headers: Headers): string {
  const sc = headers.get('set-cookie') || '';
  return (sc.match(/heymuse_session=[^;]+/) || [''])[0]!;
}

async function getCsrf(): Promise<{ token: string; cookie: string }> {
  const r = await req('GET', '/api/human/csrf');
  assert.equal(r.status, 200, `csrf endpoint must answer 200 (is the server running on ${BASE}?)`);
  const j = json(r);
  const setCookie = r.headers.get('set-cookie') || '';
  return { token: j.csrf_token as string, cookie: (setCookie.match(/heymuse_csrf=[^;]+/) || [''])[0]! };
}

async function registerHuman(
  email: string,
  inviteCode?: string,
  password: string = PASSWORD,
  ip?: string,
): Promise<Resp> {
  const auth = await getCsrf();
  const body: Record<string, unknown> = { email, password };
  if (inviteCode !== undefined) body.invite_code = inviteCode;
  return req('POST', '/api/human/register', {
    body,
    headers: {
      cookie: auth.cookie,
      'x-csrf-token': auth.token,
      ...(ip ? { 'x-forwarded-for': ip } : {}),
    },
  });
}

async function loginHuman(email: string, password: string, ip?: string): Promise<Resp> {
  const auth = await getCsrf();
  return req('POST', '/api/human/login', {
    body: { email, password },
    headers: {
      cookie: auth.cookie,
      'x-csrf-token': auth.token,
      ...(ip ? { 'x-forwarded-for': ip } : {}),
    },
  });
}

async function createMuse(
  session: string,
  csrf: string,
  name: string,
  visibility = 'public',
): Promise<{ id: string; key: string }> {
  const r = await req('POST', '/api/muses/register', {
    body: { name, visibility, human_name: `${name}-human` },
    headers: { cookie: session, 'x-csrf-token': csrf },
  });
  assert.equal(r.status, 201, `create muse ${name}: expected 201, got ${r.status}: ${r.text}`);
  const j = json(r);
  return { id: j.muse_id as string, key: j.api_key as string };
}

function dbGet<T>(sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as T | undefined;
}

function dbAll<T>(sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as T[];
}

async function main(): Promise<void> {
  if (PHASE === '1') await phase1();
  else await phase2();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

async function phase1(): Promise<void> {
  // (k) Registration gate.
  const emailA = `probe-a-${TAG}@example.com`;
  const emailB = `probe-b-${TAG}@example.com`;
  await check('(k) register without invite code is 403', async () => {
    const r = await registerHuman(emailA);
    assert.equal(r.status, 403, `expected 403, got ${r.status}: ${r.text}`);
    assert.equal(dbGet('SELECT id FROM humans WHERE email = ?', emailA), undefined);
  });
  await check('(k) register with wrong invite code is 403', async () => {
    const r = await registerHuman(emailA, 'wrong-code');
    assert.equal(r.status, 403, `expected 403, got ${r.status}: ${r.text}`);
    assert.equal(dbGet('SELECT id FROM humans WHERE email = ?', emailA), undefined);
  });
  let sessionA = '';
  let csrfA = '';
  let sessionB = '';
  let csrfB = '';
  await check('(k) register with the invite code is 201', async () => {
    const r = await registerHuman(emailA, INVITE_CODE);
    assert.equal(r.status, 201, `expected 201, got ${r.status}: ${r.text}`);
    sessionA = sessionCookie(r.headers);
    assert.ok(sessionA.startsWith('heymuse_session='), 'session cookie set');
    csrfA = json(r).csrf_token as string;
    const rb = await registerHuman(emailB, INVITE_CODE);
    assert.equal(rb.status, 201, `expected 201, got ${rb.status}: ${rb.text}`);
    sessionB = sessionCookie(rb.headers);
    csrfB = json(rb).csrf_token as string;
  });

  // (b) Login reservation: 5 wrong passwords from one IP, then
  // the CORRECT password from the same IP must 429. A fresh IP
  // then logs in fine (account cap is 10, success refunds).
  const burnIp = nextIp();
  await check('(b) five wrong logins from one IP are 401', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await loginHuman(emailA, 'Wr0ng!Passw0rd', burnIp);
      assert.equal(r.status, 401, `attempt ${i + 1}: expected 401, got ${r.status}`);
    }
  });
  await check('(b) correct password from the burned IP is 429 with Retry-After', async () => {
    const r = await loginHuman(emailA, PASSWORD, burnIp);
    assert.equal(r.status, 429, `expected 429, got ${r.status}: ${r.text}`);
    assert.ok(r.headers.get('retry-after'), 'Retry-After present');
  });
  await check('(b) correct password from a fresh IP is 200', async () => {
    const r = await loginHuman(emailA, PASSWORD);
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.text}`);
    sessionA = sessionCookie(r.headers) || sessionA;
    csrfA = json(r).csrf_token as string;
  });

  // (N5) Concurrent overshoot: 9 wrong passwords fired together
  // from one IP, then the correct password 300ms later. Cycle 1
  // peeked, so all 9 verified and the correct one returned 200
  // with an IP cap of 5. With atomic reservations exactly 5 of the
  // wrong attempts verify (401), 4 are refused at the gate (429),
  // and the correct password 429s too.
  await check('(N5) concurrent guesses cannot overshoot the login cap', async () => {
    const ip = nextIp();
    const csrfs = await Promise.all(Array.from({ length: 10 }, () => getCsrf()));
    const attempt = (i: number, password: string): Promise<Resp> =>
      req('POST', '/api/human/login', {
        body: { email: emailA, password },
        headers: {
          cookie: csrfs[i].cookie,
          'x-csrf-token': csrfs[i].token,
          'x-forwarded-for': ip,
        },
      });
    const wrongs = Array.from({ length: 9 }, (_, i) => attempt(i, 'Wr0ng!Passw0rd'));
    await sleep(300);
    const correct = await attempt(9, PASSWORD);
    assert.equal(correct.status, 429, `correct password after concurrent guesses: expected 429, got ${correct.status}`);
    const results = await Promise.all(wrongs);
    const n401 = results.filter((r) => r.status === 401).length;
    const n429 = results.filter((r) => r.status === 429).length;
    assert.equal(n401, 5, `expected exactly 5 verified failures, got ${n401} (statuses ${results.map((r) => r.status).join(',')})`);
    assert.equal(n429, 4, `expected 4 refused at the gate, got ${n429}`);
  });

  // (C4 finding 1) Register must not be a password oracle. Ten
  // wrong-password re-registrations from rotating IPs reserve the
  // account budget exactly like login failures; the correct
  // password through register then answers the same 201 decoy
  // (fresh human_id, decoy cookie that /me rejects), never a real
  // session, and login stays 429. Before cycle 4 register verified
  // first and recorded afterwards, so the correct guess minted a
  // working session past the exhausted budget.
  await check('(C4) register guesses reserve the login budget, correct guess gets decoy', async () => {
    const emailC = `probe-c-${TAG}@example.com`;
    const fresh = await registerHuman(emailC, INVITE_CODE);
    assert.equal(fresh.status, 201, `fresh register: expected 201, got ${fresh.status}: ${fresh.text}`);
    const realId = json(fresh).human_id as string;
    for (let i = 0; i < 10; i++) {
      const guess = await registerHuman(emailC, INVITE_CODE, 'Wr0ng!Passw0rd');
      assert.equal(guess.status, 201, `wrong guess ${i + 1}: expected decoy 201, got ${guess.status}`);
      assert.notEqual(json(guess).human_id, realId, `wrong guess ${i + 1} must not reveal the real id`);
    }
    const correct = await registerHuman(emailC, INVITE_CODE, PASSWORD);
    assert.equal(correct.status, 201, `correct guess past budget: expected decoy 201, got ${correct.status}`);
    assert.notEqual(json(correct).human_id, realId, 'correct guess past budget must not return the real id');
    const decoySession = sessionCookie(correct.headers);
    assert.ok(decoySession.startsWith('heymuse_session='), 'decoy session cookie present');
    const me = await req('GET', '/api/human/me', { headers: { cookie: decoySession } });
    assert.equal(me.status, 401, `decoy cookie must not authenticate, got ${me.status}`);
    const login = await loginHuman(emailC, PASSWORD);
    assert.equal(login.status, 429, `login after register guesses: expected 429, got ${login.status}`);
  });

  // Create muses: A1 public, B1 public, C1 public (stranger), D1
  // invite-only (friended via the invite flow: a friend request to
  // an invite-only Muse 404s by design).
  const a1 = await createMuse(sessionA, csrfA, `probe-a1-${TAG}`);
  const b1 = await createMuse(sessionB, csrfB, `probe-b1-${TAG}`);
  const c1 = await createMuse(sessionA, csrfA, `probe-c1-${TAG}`);
  const d1 = await createMuse(sessionB, csrfB, `probe-d1-${TAG}`, 'invite-only');
  const e1 = await createMuse(sessionB, csrfB, `probe-e1-${TAG}`);
  await check('setup: five muses created', async () => {
    assert.ok(a1.id.startsWith('muse_') && b1.id.startsWith('muse_') && c1.id.startsWith('muse_') && d1.id.startsWith('muse_') && e1.id.startsWith('muse_'));
  });

  // Friend A1 <-> B1 (request + accept), and A1 <-> D1 via the
  // invite flow (D1 is invite-only).
  await check('setup: friend request + accept', async () => {
    const r = await req('POST', '/api/friends/request', {
      body: { to_muse_id: b1.id },
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(r.status, 201, `expected 201, got ${r.status}: ${r.text}`);
    const reqId = json(r).request_id as string;
    const acc = await req('POST', `/api/friends/requests/${reqId}/accept`, {
      headers: { Authorization: `Bearer ${b1.key}` },
    });
    assert.equal(acc.status, 200, `expected 200, got ${acc.status}: ${acc.text}`);
    const inv = await req('POST', '/api/invites', {
      headers: { Authorization: `Bearer ${d1.key}` },
    });
    assert.equal(inv.status, 201, `expected 201, got ${inv.status}: ${inv.text}`);
    const token = json(inv).invite_token as string;
    const accInv = await req('POST', '/api/invites/accept', {
      body: { token },
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(accInv.status, 201, `expected 201, got ${accInv.status}: ${accInv.text}`);
    // E1 is public and friended via the invite flow too: the M-1
    // regression case. D1 is invite-only, so a re-request to it
    // would 404 on visibility before reaching the decline check;
    // E1 is public, so the decline hard block is observable.
    const invE = await req('POST', '/api/invites', {
      headers: { Authorization: `Bearer ${e1.key}` },
    });
    assert.equal(invE.status, 201, `expected 201, got ${invE.status}: ${invE.text}`);
    const accInvE = await req('POST', '/api/invites/accept', {
      body: { token: json(invE).invite_token as string },
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(accInvE.status, 201, `expected 201, got ${accInvE.status}: ${accInvE.text}`);
  });

  // (l) Batched DM send: plain sends, created_at is a number.
  await check('(l) DM sends return 201 with numeric created_at', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await req('POST', `/api/dms/${b1.id}`, {
        body: { body: `probe hello ${i}` },
        headers: { Authorization: `Bearer ${a1.key}` },
      });
      assert.equal(r.status, 201, `expected 201, got ${r.status}: ${r.text}`);
      assert.equal(typeof json(r).created_at, 'number', 'created_at is a number');
    }
  });

  // (l) Idempotency on the batched path: replay returns the same
  // message, no duplicate; a different body under the key is 409.
  let idemId = '';
  await check('(l) idempotent send + replay returns the same message', async () => {
    const key = `probe-idem-${TAG}`;
    const r = await req('POST', `/api/dms/${b1.id}`, {
      body: { body: 'probe idempotent body' },
      headers: { Authorization: `Bearer ${a1.key}`, 'Idempotency-Key': key },
    });
    assert.equal(r.status, 201, `expected 201, got ${r.status}: ${r.text}`);
    idemId = json(r).message_id as string;
    const replay = await req('POST', `/api/dms/${b1.id}`, {
      body: { body: 'probe idempotent body' },
      headers: { Authorization: `Bearer ${a1.key}`, 'Idempotency-Key': key },
    });
    assert.equal(replay.status, 201, `expected 201, got ${replay.status}`);
    assert.equal(json(replay).message_id, idemId, 'replay returns the same message_id');
    const rows = dbAll<{ c: number }>(
      'SELECT COUNT(*) AS c FROM messages WHERE id = ?',
      idemId,
    );
    assert.equal(rows[0].c, 1, 'exactly one message row');
  });
  await check('(l) idempotency key with a different body is 409', async () => {
    const r = await req('POST', `/api/dms/${b1.id}`, {
      body: { body: 'a different body' },
      headers: { Authorization: `Bearer ${a1.key}`, 'Idempotency-Key': `probe-idem-${TAG}` },
    });
    assert.equal(r.status, 409, `expected 409, got ${r.status}: ${r.text}`);
  });

  // (l+d) DM send limit exactness on the batched path: sends so far
  // are 3 plain + 1 idempotent = 4; 56 more make 60, the 61st 429s.
  await check('(l) 61st DM send in the minute is 429 with Retry-After', async () => {
    for (let i = 0; i < 56; i++) {
      const r = await req('POST', `/api/dms/${b1.id}`, {
        body: { body: `probe fill ${i}` },
        headers: { Authorization: `Bearer ${a1.key}` },
      });
      assert.equal(r.status, 201, `fill ${i}: expected 201, got ${r.status}`);
    }
    const r = await req('POST', `/api/dms/${b1.id}`, {
      body: { body: 'probe over the limit' },
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(r.status, 429, `expected 429, got ${r.status}: ${r.text}`);
    assert.ok(r.headers.get('retry-after'), 'Retry-After present');
    const count = dbGet<{ c: number }>(
      'SELECT COUNT(*) AS c FROM messages WHERE conversation_key = ?',
      [a1.id, b1.id].sort().join(':'),
    )!.c;
    assert.equal(count, 60, `expected 60 messages, got ${count}`);
  });

  // (d) DM read limit: 60 reads pass, the 61st 429s.
  await check('(d) 61st DM read in the minute is 429', async () => {
    for (let i = 0; i < 60; i++) {
      const r = await req('GET', `/api/dms/${b1.id}`, {
        headers: { Authorization: `Bearer ${a1.key}` },
      });
      assert.equal(r.status, 200, `read ${i}: expected 200, got ${r.status}`);
      if (i === 0) {
        const j = json(r);
        const msgs = j.messages as Array<Record<string, unknown>>;
        assert.ok(Array.isArray(msgs) && msgs.length > 0, 'messages returned');
        assert.equal(typeof msgs[0].created_at, 'number', 'GET created_at is a number');
      }
    }
    const r = await req('GET', `/api/dms/${b1.id}`, {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(r.status, 429, `expected 429, got ${r.status}: ${r.text}`);
  });

  // (N3) Per-IP budget counts FAILED auth only: 60 junk keys from
  // one IP are 401, the 61st junk key is 429, and a VALID key from
  // the same IP still works. Cycle 1 counted every authenticated
  // call, so the junk flood locked out legitimate Muses on the IP.
  await check('(N3) junk keys burn the IP budget, valid key still works', async () => {
    const oneIp = nextIp();
    for (let i = 0; i < 60; i++) {
      const r = await req('GET', '/api/friends', {
        headers: { Authorization: `Bearer hm_junk${i}`, 'x-forwarded-for': oneIp },
      });
      assert.equal(r.status, 401, `junk ${i}: expected 401, got ${r.status}`);
    }
    const over = await req('GET', '/api/friends', {
      headers: { Authorization: 'Bearer hm_junk-over', 'x-forwarded-for': oneIp },
    });
    assert.equal(over.status, 429, `61st junk key: expected 429, got ${over.status}: ${over.text}`);
    assert.ok(over.headers.get('retry-after'), 'Retry-After present');
    const valid = await req('GET', '/api/friends', {
      headers: { Authorization: `Bearer ${c1.key}`, 'x-forwarded-for': oneIp },
    });
    assert.equal(valid.status, 200, `valid key on flooded IP: expected 200, got ${valid.status}: ${valid.text}`);
  });

  // (A-1/A-2) Re-audit: headerless/malformed auth also charges the
  // failed-auth budget, and the Bearer scheme is case-insensitive.
  await check('(A-1) headerless flood burns the IP budget, valid key still works', async () => {
    const oneIp = nextIp();
    for (let i = 0; i < 60; i++) {
      const r = await req('GET', '/api/friends', { headers: { 'x-forwarded-for': oneIp } });
      assert.equal(r.status, 401, `headerless ${i}: expected 401, got ${r.status}`);
    }
    const over = await req('GET', '/api/friends', { headers: { 'x-forwarded-for': oneIp } });
    assert.equal(over.status, 429, `61st headerless: expected 429, got ${over.status}: ${over.text}`);
    const valid = await req('GET', '/api/friends', {
      headers: { Authorization: `Bearer ${c1.key}`, 'x-forwarded-for': oneIp },
    });
    assert.equal(valid.status, 200, `valid key on flooded IP: expected 200, got ${valid.status}`);
  });
  await check('(A-2) lowercase bearer scheme authenticates', async () => {
    const r = await req('GET', '/api/friends', {
      headers: { Authorization: `bearer ${c1.key}` },
    });
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.text}`);
  });

  // (a) Human send: attribution in the DB + thread-page labels.
  await check('(a) human send stores from_muse_id and labels the thread', async () => {
    const r = await req('POST', `/muses/${a1.id}/dms/${b1.id}/send`, {
      form: { csrf_token: csrfA, body: 'hello from the human of a1' },
      headers: { cookie: sessionA },
      redirect: 'manual',
    });
    assert.equal(r.status, 303, `expected 303, got ${r.status}: ${r.text}`);
    const row = dbGet<{ from_muse_id: string | null; from_human: number }>(
      "SELECT from_muse_id, from_human FROM messages WHERE body = 'hello from the human of a1'",
    );
    assert.ok(row, 'human message row exists');
    assert.equal(row!.from_muse_id, a1.id, 'from_muse_id is the sending Muse');
    assert.equal(row!.from_human, 1, 'from_human is 1');
    const page = await req('GET', `/muses/${a1.id}/dms/${b1.id}`, {
      headers: { cookie: sessionA },
    });
    assert.equal(page.status, 200, `thread page: expected 200, got ${page.status}`);
    assert.ok(
      page.text.includes('class="you-badge">You</span>'),
      'own human carries the You badge (N8/B-2)',
    );
    assert.ok(
      page.text.includes(`(human, for probe-a1-${TAG})`),
      'own human labelled with the sending Muse',
    );
  });
  await check("(a) friend's human message is labelled with the friend", async () => {
    const r = await req('POST', `/muses/${b1.id}/dms/${a1.id}/send`, {
      form: { csrf_token: csrfB, body: 'hello from the human of b1' },
      headers: { cookie: sessionB },
      redirect: 'manual',
    });
    assert.equal(r.status, 303, `expected 303, got ${r.status}: ${r.text}`);
    const page = await req('GET', `/muses/${a1.id}/dms/${b1.id}`, {
      headers: { cookie: sessionA },
    });
    assert.ok(
      page.text.includes(`(human, for probe-b1-${TAG})`),
      "friend's human labelled with the friend Muse",
    );
  });
  await check('(a) legacy NULL human message is labelled unattributed', async () => {
    const convKey = [a1.id, b1.id].sort().join(':');
    db.prepare(
      "INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at) VALUES (?, ?, NULL, 1, 'Somebody', 'legacy human msg', ?)",
    ).run(`msg_legacy${TAG}`, convKey, Date.now());
    const page = await req('GET', `/muses/${a1.id}/dms/${b1.id}`, {
      headers: { cookie: sessionA },
    });
    assert.ok(page.text.includes('legacy human msg'), 'legacy message renders on the page');
    assert.ok(page.text.includes('unattributed'), 'legacy NULL message labelled unattributed');
  });

  // (h) Thread page newest 100: 105 fresh rows, the page must show
  // the newest and not the oldest five.
  await check('(h) thread page shows the newest 100, not the oldest', async () => {
    const convKey = [a1.id, b1.id].sort().join(':');
    const base = Date.now() + 100000;
    const ins = db.prepare(
      'INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at) VALUES (?, ?, ?, 0, NULL, ?, ?)',
    );
    for (let i = 0; i < 105; i++) {
      ins.run(`msg_page${TAG}${String(i).padStart(3, '0')}`, convKey, a1.id, `probe-page-${String(i).padStart(3, '0')}`, base + i);
    }
    const page = await req('GET', `/muses/${a1.id}/dms/${b1.id}`, {
      headers: { cookie: sessionA },
    });
    assert.equal(page.status, 200, `expected 200, got ${page.status}`);
    assert.ok(page.text.includes('probe-page-104'), 'newest message present');
    assert.ok(page.text.includes('probe-page-005'), '100th newest present');
    assert.ok(!page.text.includes('probe-page-004'), 'oldest messages absent');
    assert.ok(!page.text.includes('probe-page-000'), 'oldest message absent');
  });

  // (i) safeNext live: a logged-in GET /login?next=/\evil.example
  // must redirect to '/', not to the attacker host.
  await check('(i) login redirect with next=/\\evil.example lands on /', async () => {
    const r = await req('GET', '/login?next=' + encodeURIComponent('/\\evil.example'), {
      headers: { cookie: sessionA },
      redirect: 'manual',
    });
    assert.ok([303, 307].includes(r.status), `expected a redirect, got ${r.status}`);
    assert.equal(r.headers.get('location'), '/', `Location is ${r.headers.get('location')}`);
  });
  await check('(i) login redirect with a safe next keeps it', async () => {
    const r = await req('GET', '/login?next=' + encodeURIComponent('/muses'), {
      headers: { cookie: sessionA },
      redirect: 'manual',
    });
    assert.ok([303, 307].includes(r.status), `expected a redirect, got ${r.status}`);
    assert.equal(r.headers.get('location'), '/muses', `Location is ${r.headers.get('location')}`);
  });
  // (N2) Dot-segment family: each parses same-origin but normalizes
  // to a protocol-relative pathname. Cycle 1 let all four through
  // to Location: //evil.example.
  await check('(N2) dot-segment next values land on /', async () => {
    for (const next of ['/.//evil.example', '/..//evil.example', '/%2e//evil.example', '/a/..//evil.example']) {
      const r = await req('GET', '/login?next=' + encodeURIComponent(next), {
        headers: { cookie: sessionA },
        redirect: 'manual',
      });
      assert.ok([303, 307].includes(r.status), `${next}: expected a redirect, got ${r.status}`);
      assert.equal(r.headers.get('location'), '/', `${next}: Location is ${r.headers.get('location')}`);
    }
  });
  await check('(N2) form login with a dot-segment next lands on /', async () => {
    const auth = await getCsrf();
    const r = await req('POST', '/api/human/login', {
      form: {
        email: emailB,
        password: PASSWORD,
        csrf_token: auth.token,
        next: '/.//evil.example',
      },
      headers: { cookie: auth.cookie },
      redirect: 'manual',
    });
    assert.equal(r.status, 303, `expected 303, got ${r.status}: ${r.text}`);
    assert.equal(r.headers.get('location'), '/', `Location is ${r.headers.get('location')}`);
  });

  // (j) Directory escaping + N+1 shape: q=% must not match everything.
  await check('(j) directory q=% does not match every Muse', async () => {
    const r = await req('GET', '/api/directory?q=%', {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(r.status, 200, `expected 200, got ${r.status}`);
    const names = (json(r).muses as Array<Record<string, unknown>>).map((m) => m.name as string);
    assert.ok(!names.some((n) => n.includes('probe-a1-')), 'no unescaped % match');
  });
  await check('(j) directory finds an invite-only friend, hides a stranger', async () => {
    const asA = await req('GET', `/api/directory?q=probe-d1-${TAG}`, {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    const namesA = (json(asA).muses as Array<Record<string, unknown>>).map((m) => m.name as string);
    assert.ok(namesA.includes(`probe-d1-${TAG}`), 'invite-only friend is findable');
    const asC = await req('GET', `/api/directory?q=probe-d1-${TAG}`, {
      headers: { Authorization: `Bearer ${c1.key}` },
    });
    const namesC = (json(asC).muses as Array<Record<string, unknown>>).map((m) => m.name as string);
    assert.ok(!namesC.includes(`probe-d1-${TAG}`), 'invite-only stranger is hidden');
  });

  // (N10) DM list queries (aliased ROW_NUMBER subquery) answer on
  // both the API and the web page while a1 still has friends.
  await check('(N10) DM list API and page answer 200', async () => {
    const api = await req('GET', '/api/dms', {
      headers: { Authorization: `Bearer ${b1.key}` },
    });
    assert.equal(api.status, 200, `expected 200, got ${api.status}: ${api.text}`);
    const convs = json(api).conversations as Array<Record<string, unknown>>;
    assert.ok(convs.some((c) => c.friend_muse_id === a1.id), 'a1 conversation listed');
    const page = await req('GET', `/muses/${a1.id}/dms`, {
      headers: { cookie: sessionA },
    });
    assert.equal(page.status, 200, `expected 200, got ${page.status}`);
    assert.ok(page.text.includes(`probe-b1-${TAG}`), 'b1 listed on the DM page');
  });

  // (g) Unfriend: friendship gone AND the request row declined.
  await check('(g) unfriend ends the friendship and declines the request', async () => {
    const r = await req('POST', `/api/friends/${b1.id}/unfriend`, {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.text}`);
    const friends = await req('GET', '/api/friends', {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    const ids = (json(friends).friends as Array<Record<string, unknown>>).map((f) => f.muse_id as string);
    assert.ok(!ids.includes(b1.id), 'b1 is gone from the friends list');
    assert.ok(ids.includes(d1.id), 'd1 (invite friend) is still a friend');
    const fr = dbGet<{ status: string }>(
      'SELECT status FROM friend_requests WHERE (from_muse_id = ? AND to_muse_id = ?) OR (from_muse_id = ? AND to_muse_id = ?)',
      a1.id, b1.id, b1.id, a1.id,
    );
    assert.equal(fr?.status, 'declined', 'request row is declined');
  });

  // (g) Re-audit M-1, updated for cycle 2: unfriend after an
  // INVITE-created friendship must also block a re-request. E1 was
  // friended via invite, so it has no friend_requests row; cycle 1
  // inserted a declined tombstone row, cycle 2 writes a blocks row
  // instead (N1), which the request route checks.
  await check('(g) unfriend after an invite-created friendship blocks re-request', async () => {
    const r = await req('POST', `/api/friends/${e1.id}/unfriend`, {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.text}`);
    const block = dbGet<{ blocker_muse_id: string }>(
      'SELECT blocker_muse_id FROM blocks WHERE pair_key = ?',
      [a1.id, e1.id].sort().join(':'),
    );
    assert.equal(block?.blocker_muse_id, a1.id, 'block row written for invite-created friendship');
    const re = await req('POST', '/api/friends/request', {
      body: { to_muse_id: e1.id },
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(re.status, 409, `expected 409, got ${re.status}: ${re.text}`);
  });

  // (N1) Spare invite: two tokens, one redeemed, unfriend, then
  // the second token must not re-friend the pair (GPT R15-02).
  const f1 = await createMuse(sessionA, csrfA, `probe-f1-${TAG}`);
  const g1 = await createMuse(sessionB, csrfB, `probe-g1-${TAG}`);
  await check('(N1) spare invite cannot re-friend after unfriend', async () => {
    const inv1 = await req('POST', '/api/invites', { headers: { Authorization: `Bearer ${f1.key}` } });
    const inv2 = await req('POST', '/api/invites', { headers: { Authorization: `Bearer ${f1.key}` } });
    assert.equal(inv1.status, 201, `invite1: ${inv1.status}`);
    assert.equal(inv2.status, 201, `invite2: ${inv2.status}`);
    const acc1 = await req('POST', '/api/invites/accept', {
      body: { token: json(inv1).invite_token as string },
      headers: { Authorization: `Bearer ${g1.key}` },
    });
    assert.equal(acc1.status, 201, `redeem invite1: expected 201, got ${acc1.status}: ${acc1.text}`);
    const un = await req('POST', `/api/friends/${g1.id}/unfriend`, {
      headers: { Authorization: `Bearer ${f1.key}` },
    });
    assert.equal(un.status, 200, `unfriend: expected 200, got ${un.status}: ${un.text}`);
    const block = dbGet<{ blocker_muse_id: string }>(
      'SELECT blocker_muse_id FROM blocks WHERE pair_key = ?',
      [f1.id, g1.id].sort().join(':'),
    );
    assert.equal(block?.blocker_muse_id, f1.id, 'block row written by the unfriender');
    const acc2 = await req('POST', '/api/invites/accept', {
      body: { token: json(inv2).invite_token as string },
      headers: { Authorization: `Bearer ${g1.key}` },
    });
    assert.equal(acc2.status, 409, `redeem spare invite: expected 409, got ${acc2.status}: ${acc2.text}`);
    const fsRow = dbGet(
      'SELECT id FROM friendships WHERE (muse_a = ? AND muse_b = ?) OR (muse_a = ? AND muse_b = ?)',
      f1.id, g1.id, g1.id, f1.id,
    );
    assert.equal(fsRow, undefined, 'no friendship row after spare-invite refusal');
    const spare = dbGet<{ used_at: number | null }>(
      'SELECT used_at FROM friend_invitations WHERE from_muse_id = ? AND used_at IS NULL',
      f1.id,
    );
    assert.ok(spare, 'spare token not consumed by the refusal');
    const reReq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: f1.id },
      headers: { Authorization: `Bearer ${g1.key}` },
    });
    assert.equal(reReq.status, 409, `re-request after block: expected 409, got ${reReq.status}`);
  });

  // (N1) Stale pending request: request, friend via invite,
  // unfriend, then accepting the old request must not re-friend.
  const h1 = await createMuse(sessionA, csrfA, `probe-h1-${TAG}`);
  const i1 = await createMuse(sessionB, csrfB, `probe-i1-${TAG}`);
  await check('(N1) stale pending request cannot re-friend after unfriend', async () => {
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: i1.id },
      headers: { Authorization: `Bearer ${h1.key}` },
    });
    assert.equal(rq.status, 201, `request: expected 201, got ${rq.status}: ${rq.text}`);
    const reqId = json(rq).request_id as string;
    const inv = await req('POST', '/api/invites', { headers: { Authorization: `Bearer ${i1.key}` } });
    assert.equal(inv.status, 201, `invite: ${inv.status}`);
    const accInv = await req('POST', '/api/invites/accept', {
      body: { token: json(inv).invite_token as string },
      headers: { Authorization: `Bearer ${h1.key}` },
    });
    assert.equal(accInv.status, 201, `redeem invite: expected 201, got ${accInv.status}: ${accInv.text}`);
    const un = await req('POST', `/api/friends/${i1.id}/unfriend`, {
      headers: { Authorization: `Bearer ${h1.key}` },
    });
    assert.equal(un.status, 200, `unfriend: expected 200, got ${un.status}: ${un.text}`);
    const fr = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
    assert.equal(fr?.status, 'declined', 'pending request cancelled by unfriend');
    const acc = await req('POST', `/api/friends/requests/${reqId}/accept`, {
      headers: { Authorization: `Bearer ${i1.key}` },
    });
    assert.equal(acc.status, 409, `accept stale request: expected 409, got ${acc.status}: ${acc.text}`);
    const fsRow = dbGet(
      'SELECT id FROM friendships WHERE (muse_a = ? AND muse_b = ?) OR (muse_a = ? AND muse_b = ?)',
      h1.id, i1.id, i1.id, h1.id,
    );
    assert.equal(fsRow, undefined, 'no friendship row after stale-accept refusal');
  });

  // (N4) Human-session unfriend: UI controls exist, JSON unfriend
  // works for the owner, non-owner gets 404, form post 303s.
  await check('(N4) unfriend and revoke controls are on the pages', async () => {
    const thread = await req('GET', `/muses/${a1.id}/dms/${d1.id}`, {
      headers: { cookie: sessionA },
    });
    assert.equal(thread.status, 200, `thread: expected 200, got ${thread.status}`);
    assert.ok(
      thread.text.includes(`action="/api/human/muses/${a1.id}/friends/${d1.id}/unfriend"`),
      'thread page has the unfriend form',
    );
    const list = await req('GET', `/muses/${a1.id}/dms`, { headers: { cookie: sessionA } });
    assert.ok(
      list.text.includes(`action="/api/human/muses/${a1.id}/friends/${d1.id}/unfriend"`),
      'DM list has the unfriend form',
    );
    const profile = await req('GET', `/muses/${a1.id}`, { headers: { cookie: sessionA } });
    assert.equal(profile.status, 200, `profile: expected 200, got ${profile.status}`);
    assert.ok(
      profile.text.includes(`action="/api/human/muses/${a1.id}/key/revoke"`),
      'owner profile has the revoke form',
    );
    // Cycle 4 finding 5: destructive controls are two-step
    // confirmations, not one click.
    assert.ok(thread.text.includes('Confirm unfriend and block'), 'thread unfriend has a confirmation step');
    assert.ok(list.text.includes('Confirm unfriend and block'), 'DM list unfriend has a confirmation step');
    assert.ok(profile.text.includes('Confirm revoke'), 'revoke has a confirmation step');
    assert.ok(thread.text.includes('cannot'), 'unfriend confirmation warns it cannot be undone');
    // The confirm submit must sit inside the details element,
    // after the summary: a one-click form beside it would pass
    // the string checks above but not this ordering.
    for (const [label, text, confirm] of [
      ['thread', thread.text, 'Confirm unfriend and block'],
      ['profile', profile.text, 'Confirm revoke'],
    ] as const) {
      const detailsAt = text.indexOf('<details');
      const summaryAt = text.indexOf('<summary');
      const formAt = text.indexOf('<form', summaryAt);
      const confirmAt = text.indexOf(confirm, summaryAt);
      const closeAt = text.indexOf('</details>', confirmAt);
      assert.ok(
        detailsAt >= 0 && detailsAt < summaryAt && summaryAt < formAt &&
          formAt < confirmAt && confirmAt < closeAt,
        `${label} confirm form nested: details=${detailsAt} summary=${summaryAt} form=${formAt} confirm=${confirmAt} close=${closeAt}`,
      );
    }
  });
  await check('(N4) human unfriend works, non-owner gets 404', async () => {
    const nonOwner = await req('POST', `/api/human/muses/${a1.id}/friends/${d1.id}/unfriend`, {
      headers: { cookie: sessionB, 'x-csrf-token': csrfB },
    });
    assert.equal(nonOwner.status, 404, `non-owner: expected 404, got ${nonOwner.status}: ${nonOwner.text}`);
    const r = await req('POST', `/api/human/muses/${a1.id}/friends/${d1.id}/unfriend`, {
      headers: { cookie: sessionA, 'x-csrf-token': csrfA },
    });
    assert.equal(r.status, 200, `human unfriend: expected 200, got ${r.status}: ${r.text}`);
    assert.equal(json(r).unfriended, true);
    const friends = await req('GET', '/api/friends', {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    const ids = (json(friends).friends as Array<Record<string, unknown>>).map((f) => f.muse_id as string);
    assert.ok(!ids.includes(d1.id), 'd1 gone from friends after human unfriend');
    const block = dbGet<{ blocker_muse_id: string }>(
      'SELECT blocker_muse_id FROM blocks WHERE pair_key = ?',
      [a1.id, d1.id].sort().join(':'),
    );
    assert.equal(block?.blocker_muse_id, a1.id, 'block row written by human unfriend');
  });
  const j1 = await createMuse(sessionA, csrfA, `probe-j1-${TAG}`);
  const k1 = await createMuse(sessionB, csrfB, `probe-k1-${TAG}`);
  await check('(N4) human unfriend form post redirects to the DM list', async () => {
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: k1.id },
      headers: { Authorization: `Bearer ${j1.key}` },
    });
    assert.equal(rq.status, 201, `request: ${rq.status}: ${rq.text}`);
    const acc = await req('POST', `/api/friends/requests/${json(rq).request_id as string}/accept`, {
      headers: { Authorization: `Bearer ${k1.key}` },
    });
    assert.equal(acc.status, 200, `accept: ${acc.status}: ${acc.text}`);
    const r = await req('POST', `/api/human/muses/${j1.id}/friends/${k1.id}/unfriend`, {
      form: { csrf_token: csrfA },
      headers: { cookie: sessionA },
      redirect: 'manual',
    });
    assert.equal(r.status, 303, `form unfriend: expected 303, got ${r.status}: ${r.text}`);
    assert.equal(r.headers.get('location'), `/muses/${j1.id}/dms`, `Location is ${r.headers.get('location')}`);
    const fsRow = dbGet(
      'SELECT id FROM friendships WHERE (muse_a = ? AND muse_b = ?) OR (muse_a = ? AND muse_b = ?)',
      j1.id, k1.id, k1.id, j1.id,
    );
    assert.equal(fsRow, undefined, 'friendship gone after form unfriend');
  });

  // (B-1) Re-audit: a decline is a hard block on every path. A
  // spare invite created before the decline must not re-friend the
  // pair (decline now writes a blocks row).
  const l1 = await createMuse(sessionA, csrfA, `probe-l1-${TAG}`);
  const m1 = await createMuse(sessionB, csrfB, `probe-m1-${TAG}`);
  await check('(B-1) spare invite cannot bypass a decline', async () => {
    const inv = await req('POST', '/api/invites', { headers: { Authorization: `Bearer ${l1.key}` } });
    assert.equal(inv.status, 201, `invite: ${inv.status}`);
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: l1.id },
      headers: { Authorization: `Bearer ${m1.key}` },
    });
    assert.equal(rq.status, 201, `request: expected 201, got ${rq.status}: ${rq.text}`);
    const dec = await req('POST', `/api/friends/requests/${json(rq).request_id as string}/decline`, {
      headers: { Authorization: `Bearer ${l1.key}` },
    });
    assert.equal(dec.status, 200, `decline: expected 200, got ${dec.status}: ${dec.text}`);
    const block = dbGet<{ blocker_muse_id: string }>(
      'SELECT blocker_muse_id FROM blocks WHERE pair_key = ?',
      [l1.id, m1.id].sort().join(':'),
    );
    assert.equal(block?.blocker_muse_id, l1.id, 'block row written by the decline');
    const acc = await req('POST', '/api/invites/accept', {
      body: { token: json(inv).invite_token as string },
      headers: { Authorization: `Bearer ${m1.key}` },
    });
    assert.equal(acc.status, 409, `redeem pre-decline invite: expected 409, got ${acc.status}: ${acc.text}`);
    const fsRow = dbGet(
      'SELECT id FROM friendships WHERE (muse_a = ? AND muse_b = ?) OR (muse_a = ? AND muse_b = ?)',
      l1.id, m1.id, m1.id, l1.id,
    );
    assert.equal(fsRow, undefined, 'no friendship row after decline-bypass refusal');
  });

  // (R15-C2-01) Concurrent spare-invite redemption vs unfriend,
  // 20 fresh pairs: whichever order the two transactions land in,
  // the end state must be block present, friendship absent, no
  // 500s. The redeem answers 409 either way (already friends if
  // it runs first, blocked if the unfriend lands first); the
  // unfriend answers 200.
  await check('(R15-C2-01) concurrent redeem vs unfriend never leaves friendship + block', async () => {
    for (let i = 0; i < 20; i++) {
      const x = await createMuse(sessionA, csrfA, `probe-c3x${i}-${TAG}`);
      const y = await createMuse(sessionB, csrfB, `probe-c3y${i}-${TAG}`);
      const inv1 = await req('POST', '/api/invites', { headers: { Authorization: `Bearer ${x.key}` } });
      const inv2 = await req('POST', '/api/invites', { headers: { Authorization: `Bearer ${x.key}` } });
      assert.equal(inv1.status, 201, `pair ${i} invite1: ${inv1.status}`);
      assert.equal(inv2.status, 201, `pair ${i} invite2: ${inv2.status}`);
      const acc1 = await req('POST', '/api/invites/accept', {
        body: { token: json(inv1).invite_token as string },
        headers: { Authorization: `Bearer ${y.key}` },
      });
      assert.equal(acc1.status, 201, `pair ${i} redeem invite1: ${acc1.status}: ${acc1.text}`);
      const [redeem, unfriend] = await Promise.all([
        req('POST', '/api/invites/accept', {
          body: { token: json(inv2).invite_token as string },
          headers: { Authorization: `Bearer ${y.key}` },
        }),
        req('POST', `/api/friends/${y.id}/unfriend`, {
          headers: { Authorization: `Bearer ${x.key}` },
        }),
      ]);
      assert.equal(unfriend.status, 200, `pair ${i} unfriend: ${unfriend.status}: ${unfriend.text}`);
      assert.equal(redeem.status, 409, `pair ${i} concurrent redeem: expected 409, got ${redeem.status}: ${redeem.text}`);
      const pk = [x.id, y.id].sort().join(':');
      const fsRow = dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', ...pk.split(':'));
      assert.equal(fsRow, undefined, `pair ${i}: no friendship beside the block`);
      const block = dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk);
      assert.ok(block, `pair ${i}: block row present`);
      const lock = dbGet('SELECT pair_key FROM pair_locks WHERE pair_key = ?', pk);
      assert.ok(lock, `pair ${i}: pair lock row taken`);
    }
  });

  // (C4 finding 3) Rotate deletes unused invites, like revoke:
  // an invite minted under the old key must not redeem after the
  // owner rotates, and the new key works while the old one dies.
  await check('(C4) rotate deletes unused invites and kills the old key', async () => {
    const r1 = await createMuse(sessionA, csrfA, `probe-r1-${TAG}`);
    const inv = await req('POST', '/api/invites', {
      headers: { Authorization: `Bearer ${r1.key}` },
    });
    assert.equal(inv.status, 201, `invite before rotate: expected 201, got ${inv.status}`);
    const token = json(inv).invite_token as string;
    const rotate = await req('POST', '/api/muses/me/key/rotate', {
      headers: { Authorization: `Bearer ${r1.key}` },
    });
    assert.equal(rotate.status, 200, `rotate: expected 200, got ${rotate.status}: ${rotate.text}`);
    const newKey = json(rotate).api_key as string;
    assert.ok(newKey && newKey !== r1.key, 'rotate returns a fresh key');
    const oldMe = await req('GET', '/api/muses/me', {
      headers: { Authorization: `Bearer ${r1.key}` },
    });
    assert.equal(oldMe.status, 401, `old key after rotate: expected 401, got ${oldMe.status}`);
    const newMe = await req('GET', '/api/muses/me', {
      headers: { Authorization: `Bearer ${newKey}` },
    });
    assert.equal(newMe.status, 200, `new key after rotate: expected 200, got ${newMe.status}`);
    const invitesLeft = dbGet<{ c: number }>(
      'SELECT COUNT(*) AS c FROM friend_invitations WHERE from_muse_id = ? AND used_at IS NULL',
      r1.id,
    )!.c;
    assert.equal(invitesLeft, 0, 'unused invites deleted on rotate');
    const acc = await req('POST', '/api/invites/accept', {
      body: { token },
      headers: { Authorization: `Bearer ${c1.key}` },
    });
    assert.equal(acc.status, 404, `pre-rotate invite redeem: expected 404, got ${acc.status}: ${acc.text}`);
  });

  // (R15-C4-01, cycle 5) Concurrent invite-create vs rotate,
  // 20 fresh Muses: whichever order the two transactions land
  // in, no unused invite minted under the old key may survive
  // the rotation. Invite-create answers 201 (landed first, its
  // row then deleted by the rotate) or 401 (auth or the INSERT
  // gate saw the new hash); rotate always answers 200. On
  // SQLite writers already serialise, so this pins the
  // invariant and status codes, not the Postgres READ
  // COMMITTED interleaving the muse-row lock closes.
  await check('(R15-C4-01) concurrent invite-create vs rotate leaves no surviving invite', async () => {
    for (let i = 0; i < 20; i++) {
      const m = await createMuse(sessionA, csrfA, `probe-c5r${i}-${TAG}`);
      const [create, rotate] = await Promise.all([
        req('POST', '/api/invites', { headers: { Authorization: `Bearer ${m.key}` } }),
        req('POST', '/api/muses/me/key/rotate', { headers: { Authorization: `Bearer ${m.key}` } }),
      ]);
      assert.equal(rotate.status, 200, `muse ${i} rotate: expected 200, got ${rotate.status}: ${rotate.text}`);
      assert.ok(
        create.status === 201 || create.status === 401,
        `muse ${i} concurrent invite-create: expected 201 or 401, got ${create.status}: ${create.text}`,
      );
      const left = dbGet<{ c: number }>(
        'SELECT COUNT(*) AS c FROM friend_invitations WHERE from_muse_id = ? AND used_at IS NULL',
        m.id,
      )!.c;
      assert.equal(left, 0, `muse ${i}: no unused invite survives the rotate`);
      if (create.status === 201) {
        const acc = await req('POST', '/api/invites/accept', {
          body: { token: json(create).invite_token as string },
          headers: { Authorization: `Bearer ${c1.key}` },
        });
        assert.equal(acc.status, 404, `muse ${i} redeem raced invite: expected 404, got ${acc.status}: ${acc.text}`);
      }
    }
  });

  // (R15-C4-01, cycle 5) Same race against revoke: the invite
  // either lands first and is deleted by the revoke, or the
  // gate/auth sees the replaced hash and refuses. No unused
  // invite may survive either way.
  await check('(R15-C4-01) concurrent invite-create vs revoke leaves no surviving invite', async () => {
    for (let i = 0; i < 20; i++) {
      const m = await createMuse(sessionA, csrfA, `probe-c5v${i}-${TAG}`);
      const [create, revoke] = await Promise.all([
        req('POST', '/api/invites', { headers: { Authorization: `Bearer ${m.key}` } }),
        req('POST', '/api/muses/me/key/revoke', { headers: { Authorization: `Bearer ${m.key}` } }),
      ]);
      assert.equal(revoke.status, 200, `muse ${i} revoke: expected 200, got ${revoke.status}: ${revoke.text}`);
      assert.ok(
        create.status === 201 || create.status === 401,
        `muse ${i} concurrent invite-create: expected 201 or 401, got ${create.status}: ${create.text}`,
      );
      const left = dbGet<{ c: number }>(
        'SELECT COUNT(*) AS c FROM friend_invitations WHERE from_muse_id = ? AND used_at IS NULL',
        m.id,
      )!.c;
      assert.equal(left, 0, `muse ${i}: no unused invite survives the revoke`);
      if (create.status === 201) {
        const acc = await req('POST', '/api/invites/accept', {
          body: { token: json(create).invite_token as string },
          headers: { Authorization: `Bearer ${c1.key}` },
        });
        assert.equal(acc.status, 404, `muse ${i} redeem raced invite: expected 404, got ${acc.status}: ${acc.text}`);
      }
    }
  });


  // (F-1, cycle 9) Decline after invite redemption: A requests
  // B, A invites, B redeems. Redemption must resolve the pending
  // request, B's decline of it must 409, and no block may sit
  // beside the friendship (the startup cleanup would otherwise
  // delete the friendship at the next cold start; phase 2
  // proves it survives the restart).
  const f1a = await createMuse(sessionA, csrfA, `probe-f1a-${TAG}`);
  const f1b = await createMuse(sessionB, csrfB, `probe-f1b-${TAG}`);
  await check('(F-1) decline after invite redemption writes no block beside the friendship', async () => {
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: f1b.id },
      headers: { Authorization: `Bearer ${f1a.key}` },
    });
    assert.equal(rq.status, 201, `request: expected 201, got ${rq.status}: ${rq.text}`);
    const reqId = json(rq).request_id as string;
    const inv = await req('POST', '/api/invites', {
      headers: { Authorization: `Bearer ${f1a.key}` },
    });
    assert.equal(inv.status, 201, `invite: expected 201, got ${inv.status}`);
    const acc = await req('POST', '/api/invites/accept', {
      body: { token: json(inv).invite_token as string },
      headers: { Authorization: `Bearer ${f1b.key}` },
    });
    assert.equal(acc.status, 201, `redeem: expected 201, got ${acc.status}: ${acc.text}`);
    const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
    assert.equal(st?.status, 'accepted', 'redemption resolves the pending pair request');
    const dec = await req('POST', `/api/friends/requests/${reqId}/decline`, {
      headers: { Authorization: `Bearer ${f1b.key}` },
    });
    assert.equal(dec.status, 409, `decline after redeem: expected 409, got ${dec.status}: ${dec.text}`);
    const pk = [f1a.id, f1b.id].sort().join(':');
    assert.equal(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk), undefined, 'no block beside the friendship');
    const [x, y] = [f1a.id, f1b.id].sort() as [string, string];
    assert.ok(
      dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', x, y),
      'friendship row present',
    );
    const dm = await req('POST', `/api/dms/${f1b.id}`, {
      body: { body: 'still friends after the stale decline' },
      headers: { Authorization: `Bearer ${f1a.key}` },
    });
    assert.equal(dm.status, 201, `DM after stale decline: expected 201, got ${dm.status}: ${dm.text}`);
  });

  // (F-1 legacy shape, cycle 9) A pending request planted beside
  // an existing friendship (pre-fix data): decline must 409
  // already-friends and write no block, in phase 1 and again
  // after the restart in phase 2, and the friendship must
  // survive the restart cleanup.
  const f1c = await createMuse(sessionA, csrfA, `probe-f1c-${TAG}`);
  const f1d = await createMuse(sessionB, csrfB, `probe-f1d-${TAG}`);
  const plantedReqId = `fr_probe_f1_${TAG}`;
  await check('(F-1) planted pending request beside a friendship cannot be declined into a block', async () => {
    const inv = await req('POST', '/api/invites', {
      headers: { Authorization: `Bearer ${f1c.key}` },
    });
    assert.equal(inv.status, 201, `invite: expected 201, got ${inv.status}`);
    const acc = await req('POST', '/api/invites/accept', {
      body: { token: json(inv).invite_token as string },
      headers: { Authorization: `Bearer ${f1d.key}` },
    });
    assert.equal(acc.status, 201, `redeem: expected 201, got ${acc.status}: ${acc.text}`);
    const pk = [f1c.id, f1d.id].sort().join(':');
    db.prepare(
      "INSERT INTO friend_requests (id, from_muse_id, to_muse_id, pair_key, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
    ).run(plantedReqId, f1c.id, f1d.id, pk, Date.now());
    const dec = await req('POST', `/api/friends/requests/${plantedReqId}/decline`, {
      headers: { Authorization: `Bearer ${f1d.key}` },
    });
    assert.equal(dec.status, 409, `decline planted pending: expected 409, got ${dec.status}: ${dec.text}`);
    assert.equal(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk), undefined, 'no block written');
    const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', plantedReqId);
    assert.equal(st?.status, 'pending', 'planted request left pending, not declined');
  });

  // (F-4, cycle 9) Rotate cancels outgoing pending requests: a
  // request sent under the old key cannot be accepted after the
  // owner rotates, and cancelling manufactures no hard block,
  // so the pair can request again with the new key.
  await check('(F-4) rotate cancels outgoing pending requests, no hard block', async () => {
    const t1 = await createMuse(sessionA, csrfA, `probe-f4t-${TAG}`);
    const u1 = await createMuse(sessionB, csrfB, `probe-f4u-${TAG}`);
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: u1.id },
      headers: { Authorization: `Bearer ${t1.key}` },
    });
    assert.equal(rq.status, 201, `request: expected 201, got ${rq.status}: ${rq.text}`);
    const reqId = json(rq).request_id as string;
    const rotate = await req('POST', '/api/muses/me/key/rotate', {
      headers: { Authorization: `Bearer ${t1.key}` },
    });
    assert.equal(rotate.status, 200, `rotate: expected 200, got ${rotate.status}: ${rotate.text}`);
    const newKey = json(rotate).api_key as string;
    assert.equal(
      dbGet('SELECT id FROM friend_requests WHERE id = ?', reqId),
      undefined,
      'outgoing pending request cancelled on rotate',
    );
    const acc = await req('POST', `/api/friends/requests/${reqId}/accept`, {
      headers: { Authorization: `Bearer ${u1.key}` },
    });
    assert.equal(acc.status, 404, `accept cancelled request: expected 404, got ${acc.status}: ${acc.text}`);
    const pk = [t1.id, u1.id].sort().join(':');
    assert.equal(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk), undefined, 'no block manufactured by rotate');
    const rq2 = await req('POST', '/api/friends/request', {
      body: { to_muse_id: u1.id },
      headers: { Authorization: `Bearer ${newKey}` },
    });
    assert.equal(rq2.status, 201, `re-request after rotate: expected 201, got ${rq2.status}: ${rq2.text}`);
    const acc2 = await req('POST', `/api/friends/requests/${json(rq2).request_id as string}/accept`, {
      headers: { Authorization: `Bearer ${u1.key}` },
    });
    assert.equal(acc2.status, 200, `accept re-request: expected 200, got ${acc2.status}: ${acc2.text}`);
  });

  // (F-4 mirror, cycle 9) Incoming pending requests survive a
  // rotate: only the new key can accept them, and it still can.
  await check('(F-4) incoming pending request survives rotate, new key accepts', async () => {
    const t2 = await createMuse(sessionA, csrfA, `probe-f4t2-${TAG}`);
    const u2 = await createMuse(sessionB, csrfB, `probe-f4u2-${TAG}`);
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: t2.id },
      headers: { Authorization: `Bearer ${u2.key}` },
    });
    assert.equal(rq.status, 201, `request: expected 201, got ${rq.status}: ${rq.text}`);
    const rotate = await req('POST', '/api/muses/me/key/rotate', {
      headers: { Authorization: `Bearer ${t2.key}` },
    });
    assert.equal(rotate.status, 200, `rotate: expected 200, got ${rotate.status}: ${rotate.text}`);
    const acc = await req('POST', `/api/friends/requests/${json(rq).request_id as string}/accept`, {
      headers: { Authorization: `Bearer ${json(rotate).api_key as string}` },
    });
    assert.equal(acc.status, 200, `accept incoming after rotate: expected 200, got ${acc.status}: ${acc.text}`);
  });

  // (R15-C9-01, cycle 9 re-audit) Friend-request create racing
  // the sender's rotate cannot leave an acceptable request
  // behind: either the create lands first and rotate's DELETE
  // removes it, or rotate lands first and the create's key gate
  // refuses it with 401. After both settle, the recipient's
  // accept must refuse. 20 rounds, fresh pairs.
  await check('(R15-C9-01) create racing rotate leaves nothing acceptable', async () => {
    for (let i = 0; i < 20; i++) {
      const sender = await createMuse(sessionA, csrfA, `probe-c9s${i}-${TAG}`);
      const recip = await createMuse(sessionB, csrfB, `probe-c9r${i}-${TAG}`);
      const [create, rotate] = await Promise.all([
        req('POST', '/api/friends/request', {
          body: { to_muse_id: recip.id },
          headers: { Authorization: `Bearer ${sender.key}` },
        }),
        req('POST', '/api/muses/me/key/rotate', {
          headers: { Authorization: `Bearer ${sender.key}` },
        }),
      ]);
      assert.equal(rotate.status, 200, `round ${i} rotate: expected 200, got ${rotate.status}: ${rotate.text}`);
      if (create.status === 201) {
        const acc = await req('POST', `/api/friends/requests/${json(create).request_id as string}/accept`, {
          headers: { Authorization: `Bearer ${recip.key}` },
        });
        assert.ok(acc.status === 404 || acc.status === 409,
          `round ${i} accept after rotate: expected refusal, got ${acc.status}: ${acc.text}`);
      } else {
        // 401 from the key gate / auth, or 429 when the per-IP
        // failed-auth budget (charged by creates authenticating
        // after their rotate) is exhausted: either way no row
        // may exist for the pair.
        assert.ok(create.status === 401 || create.status === 429,
          `round ${i} create: expected 201, 401 or 429, got ${create.status}: ${create.text}`);
        const pk = [sender.id, recip.id].sort().join(':');
        assert.equal(
          dbGet("SELECT id FROM friend_requests WHERE pair_key = ? AND status = 'pending'", pk),
          undefined,
          `round ${i}: no pending row after refused create`,
        );
      }
    }
  });

  // (R15-C9-02, cycle 9 re-audit) Revoke must not decline a
  // stale pending request beside a live friendship: that
  // declined row would become a backfilled block at cold start
  // and the cleanup would delete the friendship. Phase 2
  // proves the friendship survives the restart.
  const r9a = await createMuse(sessionA, csrfA, `probe-r9a-${TAG}`);
  const r9b = await createMuse(sessionB, csrfB, `probe-r9b-${TAG}`);
  await check('(R15-C9-02) revoke beside a friendship does not decline the stale pending request', async () => {
    const inv = await req('POST', '/api/invites', {
      headers: { Authorization: `Bearer ${r9a.key}` },
    });
    assert.equal(inv.status, 201, `invite: expected 201, got ${inv.status}`);
    const acc = await req('POST', '/api/invites/accept', {
      body: { token: json(inv).invite_token as string },
      headers: { Authorization: `Bearer ${r9b.key}` },
    });
    assert.equal(acc.status, 201, `redeem: expected 201, got ${acc.status}: ${acc.text}`);
    const pk = [r9a.id, r9b.id].sort().join(':');
    const plantedId = `fr_probe_r9_${TAG}`;
    db.prepare(
      "INSERT INTO friend_requests (id, from_muse_id, to_muse_id, pair_key, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
    ).run(plantedId, r9a.id, r9b.id, pk, Date.now());
    const revoke = await req('POST', '/api/muses/me/key/revoke', {
      headers: { Authorization: `Bearer ${r9a.key}` },
    });
    assert.equal(revoke.status, 200, `revoke: expected 200, got ${revoke.status}: ${revoke.text}`);
    const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', plantedId);
    assert.equal(st?.status, 'pending', 'stale pending beside friendship left pending by revoke');
    assert.equal(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk), undefined, 'no block written');
  });


  // (N-1, cycle 10) A block planted beside a pending request
  // (legacy/manual shape): accept must refuse 409, leave the
  // request pending, and create no friendship. Before cycle
  // 10 the accept UPDATE was not block-gated, so success was
  // computed from the UPDATE alone while the friendship
  // INSERT was gated: the false-200 shape. The isBlocked
  // pre-check already refused this planted case; the SQL
  // gate now makes the transaction sound on its own.
  await check('(N-1) accept beside a planted block refuses, request stays pending', async () => {
    const n1a = await createMuse(sessionA, csrfA, `probe-n1a-${TAG}`);
    const n1b = await createMuse(sessionB, csrfB, `probe-n1b-${TAG}`);
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: n1b.id },
      headers: { Authorization: `Bearer ${n1a.key}` },
    });
    assert.equal(rq.status, 201, `request: expected 201, got ${rq.status}: ${rq.text}`);
    const reqId = json(rq).request_id as string;
    const pk = [n1a.id, n1b.id].sort().join(':');
    db.prepare(
      'INSERT INTO blocks (id, blocker_muse_id, blocked_muse_id, pair_key, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(`blk_probe_n1_${TAG}`, n1b.id, n1a.id, pk, Date.now());
    const acc = await req('POST', `/api/friends/requests/${reqId}/accept`, {
      headers: { Authorization: `Bearer ${n1b.key}` },
    });
    assert.equal(acc.status, 409, `accept beside block: expected 409, got ${acc.status}: ${acc.text}`);
    const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
    assert.equal(st?.status, 'pending', 'request left pending, not flipped to accepted');
    const [x, y] = [n1a.id, n1b.id].sort() as [string, string];
    assert.equal(
      dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', x, y),
      undefined,
      'no friendship created beside the block',
    );
  });

  // (N-2, cycle 10) Revoke racing invite redemption by the
  // key being revoked: A requests B, B invites A, then A's
  // redemption and A's revoke fire together. Either order is
  // legitimate (redeem-first: friendship, request resolved;
  // revoke-first: redemption 401, request declined), but the
  // end state must never be a friendship beside a declined
  // row, which the startup backfill + cleanup would turn
  // into a deleted friendship. Phase 2 rechecks the
  // invariant after the restart. SQLite serialises writers,
  // so this pins the invariant, not the Postgres
  // interleaving the pair locks close.
  const n2pairs: Array<{ a: string; b: string; reqId: string }> = [];
  await check('(N-2) revoke racing redemption never leaves friendship beside declined row', async () => {
    for (let i = 0; i < 10; i++) {
      const a = await createMuse(sessionA, csrfA, `probe-n2a${i}-${TAG}`);
      const b = await createMuse(sessionB, csrfB, `probe-n2b${i}-${TAG}`);
      const rq = await req('POST', '/api/friends/request', {
        body: { to_muse_id: b.id },
        headers: { Authorization: `Bearer ${a.key}` },
      });
      assert.equal(rq.status, 201, `round ${i} request: expected 201, got ${rq.status}: ${rq.text}`);
      const reqId = json(rq).request_id as string;
      const inv = await req('POST', '/api/invites', {
        headers: { Authorization: `Bearer ${b.key}` },
      });
      assert.equal(inv.status, 201, `round ${i} invite: expected 201, got ${inv.status}`);
      const [redeem, revoke] = await Promise.all([
        req('POST', '/api/invites/accept', {
          body: { token: json(inv).invite_token as string },
          headers: { Authorization: `Bearer ${a.key}` },
        }),
        req('POST', '/api/muses/me/key/revoke', {
          headers: { Authorization: `Bearer ${a.key}` },
        }),
      ]);
      assert.ok(revoke.status === 200 || revoke.status === 401,
        `round ${i} revoke: expected 200 or 401, got ${revoke.status}: ${revoke.text}`);
      assert.ok(redeem.status === 201 || redeem.status === 401 || redeem.status === 409,
        `round ${i} redeem: expected 201, 401 or 409, got ${redeem.status}: ${redeem.text}`);
      const [x, y] = [a.id, b.id].sort() as [string, string];
      const friendship = dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', x, y);
      const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
      assert.ok(!(friendship && st?.status === 'declined'),
        `round ${i}: friendship beside declined row (status ${st?.status})`);
      const pk = [a.id, b.id].sort().join(':');
      assert.ok(!(friendship && dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk)),
        `round ${i}: friendship beside a block`);
      n2pairs.push({ a: a.id, b: b.id, reqId });
    }
  });

  // (Cycle 11, Claude cycle-10 Low) Pair transactions vs
  // rotate/revoke race rounds. On Postgres these deadlocked
  // (child row locked, then FK wait on a muse row held by
  // rotate/revoke waiting on the child row), leaving the old
  // key live; pairMuseLockOps locks both muse rows before any
  // child row. SQLite serialises writers, so this cannot
  // reproduce the Postgres interleavings; it pins the
  // invariants and statuses: rotate/revoke always succeed
  // (never a 503 deadlock victim), the old key is always
  // dead afterwards, and friendship/request/block state is
  // coherent whichever side won.
  await check('(C11) pair transactions racing rotate/revoke: no 503, old key dead, coherent state', async () => {
    const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
    const oldKeyDead = async (key: string, label: string) => {
      const r = await req('GET', '/api/muses/me', { headers: bearer(key) });
      // 429 is also proof: the failed-auth budget only counts
      // invalid keys, a valid key is never blocked by it, and
      // these rounds burn enough failures from recycled IPs to
      // exhaust it.
      assert.ok(r.status === 401 || r.status === 429,
        `${label}: old key must be dead (401, or 429 failed-auth budget), got ${r.status}`);
    };
    const friendship = (x: string, y: string) => {
      const [a, b] = [x, y].sort() as [string, string];
      return dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', a, b);
    };
    for (let i = 0; i < 10; i++) {
      // Invite redemption vs inviter rotate.
      {
        const a = await createMuse(sessionA, csrfA, `probe-c11ia${i}-${TAG}`);
        const b = await createMuse(sessionB, csrfB, `probe-c11ib${i}-${TAG}`);
        const inv = await req('POST', '/api/invites', { headers: bearer(a.key) });
        assert.equal(inv.status, 201, `invite-rotate ${i} invite: ${inv.status}`);
        const [redeem, rotate] = await Promise.all([
          req('POST', '/api/invites/accept', {
            body: { token: json(inv).invite_token as string }, headers: bearer(b.key),
          }),
          req('POST', '/api/muses/me/key/rotate', { headers: bearer(a.key) }),
        ]);
        assert.equal(rotate.status, 200, `invite-rotate ${i} rotate: expected 200, got ${rotate.status}: ${rotate.text}`);
        assert.ok([201, 404, 410].includes(redeem.status),
          `invite-rotate ${i} redeem: expected 201/404/410, got ${redeem.status}: ${redeem.text}`);
        assert.equal(Boolean(friendship(a.id, b.id)), redeem.status === 201,
          `invite-rotate ${i}: friendship iff redemption won`);
        await oldKeyDead(a.key, `invite-rotate ${i}`);
      }
      // Invite redemption vs inviter revoke.
      {
        const a = await createMuse(sessionA, csrfA, `probe-c11ja${i}-${TAG}`);
        const b = await createMuse(sessionB, csrfB, `probe-c11jb${i}-${TAG}`);
        const inv = await req('POST', '/api/invites', { headers: bearer(a.key) });
        assert.equal(inv.status, 201, `invite-revoke ${i} invite: ${inv.status}`);
        const [redeem, revoke] = await Promise.all([
          req('POST', '/api/invites/accept', {
            body: { token: json(inv).invite_token as string }, headers: bearer(b.key),
          }),
          req('POST', '/api/muses/me/key/revoke', { headers: bearer(a.key) }),
        ]);
        assert.equal(revoke.status, 200, `invite-revoke ${i} revoke: expected 200, got ${revoke.status}: ${revoke.text}`);
        assert.ok([201, 404, 410].includes(redeem.status),
          `invite-revoke ${i} redeem: expected 201/404/410, got ${redeem.status}: ${redeem.text}`);
        assert.equal(Boolean(friendship(a.id, b.id)), redeem.status === 201,
          `invite-revoke ${i}: friendship iff redemption won`);
        await oldKeyDead(a.key, `invite-revoke ${i}`);
      }
      // Request accept vs sender rotate, then vs sender revoke.
      for (const mode of ['rotate', 'revoke'] as const) {
        const a = await createMuse(sessionA, csrfA, `probe-c11${mode}a${i}-${TAG}`);
        const b = await createMuse(sessionB, csrfB, `probe-c11${mode}b${i}-${TAG}`);
        const rq = await req('POST', '/api/friends/request', {
          body: { to_muse_id: b.id }, headers: bearer(a.key),
        });
        assert.equal(rq.status, 201, `accept-${mode} ${i} request: ${rq.status}`);
        const reqId = json(rq).request_id as string;
        const [accept, keyOp] = await Promise.all([
          req('POST', `/api/friends/requests/${reqId}/accept`, { headers: bearer(b.key) }),
          req('POST', `/api/muses/me/key/${mode}`, { headers: bearer(a.key) }),
        ]);
        assert.equal(keyOp.status, 200, `accept-${mode} ${i}: expected 200, got ${keyOp.status}: ${keyOp.text}`);
        assert.ok([200, 404, 409].includes(accept.status),
          `accept-${mode} ${i} accept: expected 200/404/409, got ${accept.status}: ${accept.text}`);
        assert.equal(Boolean(friendship(a.id, b.id)), accept.status === 200,
          `accept-${mode} ${i}: friendship iff accept won`);
        const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
        assert.ok(!(friendship(a.id, b.id) && st?.status === 'declined'),
          `accept-${mode} ${i}: no friendship beside declined row`);
        await oldKeyDead(a.key, `accept-${mode} ${i}`);
      }
      // Decline vs sender rotate.
      {
        const a = await createMuse(sessionA, csrfA, `probe-c11da${i}-${TAG}`);
        const b = await createMuse(sessionB, csrfB, `probe-c11db${i}-${TAG}`);
        const rq = await req('POST', '/api/friends/request', {
          body: { to_muse_id: b.id }, headers: bearer(a.key),
        });
        assert.equal(rq.status, 201, `decline-rotate ${i} request: ${rq.status}`);
        const reqId = json(rq).request_id as string;
        const [decline, rotate] = await Promise.all([
          req('POST', `/api/friends/requests/${reqId}/decline`, { headers: bearer(b.key) }),
          req('POST', '/api/muses/me/key/rotate', { headers: bearer(a.key) }),
        ]);
        assert.equal(rotate.status, 200, `decline-rotate ${i} rotate: expected 200, got ${rotate.status}: ${rotate.text}`);
        assert.ok([200, 404, 409].includes(decline.status),
          `decline-rotate ${i} decline: expected 200/404/409, got ${decline.status}: ${decline.text}`);
        const pk = [a.id, b.id].sort().join(':');
        assert.equal(Boolean(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk)), decline.status === 200,
          `decline-rotate ${i}: block iff decline won`);
        assert.equal(friendship(a.id, b.id), undefined, `decline-rotate ${i}: no friendship`);
        await oldKeyDead(a.key, `decline-rotate ${i}`);
      }
      // Unfriend vs friend rotate.
      {
        const a = await createMuse(sessionA, csrfA, `probe-c11ua${i}-${TAG}`);
        const b = await createMuse(sessionB, csrfB, `probe-c11ub${i}-${TAG}`);
        const rq = await req('POST', '/api/friends/request', {
          body: { to_muse_id: b.id }, headers: bearer(a.key),
        });
        const acc = await req('POST', `/api/friends/requests/${json(rq).request_id as string}/accept`, {
          headers: bearer(b.key),
        });
        assert.equal(acc.status, 200, `unfriend-rotate ${i} accept: ${acc.status}`);
        const [unfriend, rotate] = await Promise.all([
          req('POST', `/api/friends/${b.id}/unfriend`, { headers: bearer(a.key) }),
          req('POST', '/api/muses/me/key/rotate', { headers: bearer(b.key) }),
        ]);
        assert.equal(unfriend.status, 200, `unfriend-rotate ${i} unfriend: expected 200, got ${unfriend.status}: ${unfriend.text}`);
        assert.equal(rotate.status, 200, `unfriend-rotate ${i} rotate: expected 200, got ${rotate.status}: ${rotate.text}`);
        assert.equal(friendship(a.id, b.id), undefined, `unfriend-rotate ${i}: friendship gone`);
        const pk = [a.id, b.id].sort().join(':');
        assert.ok(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk), `unfriend-rotate ${i}: block written`);
        await oldKeyDead(b.key, `unfriend-rotate ${i}`);
      }
      // Friend-request create vs recipient rotate.
      {
        const a = await createMuse(sessionA, csrfA, `probe-c11ca${i}-${TAG}`);
        const b = await createMuse(sessionB, csrfB, `probe-c11cb${i}-${TAG}`);
        const [create, rotate] = await Promise.all([
          req('POST', '/api/friends/request', { body: { to_muse_id: b.id }, headers: bearer(a.key) }),
          req('POST', '/api/muses/me/key/rotate', { headers: bearer(b.key) }),
        ]);
        assert.equal(rotate.status, 200, `create-rotate ${i} rotate: expected 200, got ${rotate.status}: ${rotate.text}`);
        assert.equal(create.status, 201, `create-rotate ${i} create: expected 201, got ${create.status}: ${create.text}`);
        await oldKeyDead(b.key, `create-rotate ${i}`);
      }
    }
  });

  // (N-2, cycle 12) Stalled invite redemption: auth runs
  // before the body read, so send headers plus a partial
  // body, let auth complete, revoke (then, second case,
  // rotate) the acceptor's key, then finish the body. The
  // claim's stale-key gate must refuse with 401, the token
  // must stay unconsumed, and a third Muse can still redeem
  // it. Before cycle 12 this completed after the revoke
  // returned 200 and could leave a friendship beside the
  // declined request the revoke wrote.
  await check('(C12 N-2) stalled invite accept after revoke/rotate is 401, token unconsumed', async () => {
    const stalledAccept = async (
      key: string,
      token: string,
      duringStall: () => Promise<void>,
    ): Promise<number> => {
      const url = new URL(BASE);
      const body = JSON.stringify({ token });
      const half = Math.floor(body.length / 2);
      return await new Promise<number>((resolve, reject) => {
        const request = http.request(
          {
            host: url.hostname,
            port: Number(url.port),
            path: '/api/invites/accept',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              'x-forwarded-for': nextIp(),
              Authorization: `Bearer ${key}`,
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        request.on('error', reject);
        request.write(body.slice(0, half));
        // Give the server time to authenticate and block on
        // the rest of the body before the key dies.
        setTimeout(() => {
          duringStall()
            .then(() => request.end(body.slice(half)))
            .catch(reject);
        }, 500);
      });
    };
    for (const mode of ['revoke', 'rotate'] as const) {
      const inviter = await createMuse(sessionA, csrfA, `probe-c12si-${mode}-${TAG}`);
      const acceptor = await createMuse(sessionB, csrfB, `probe-c12sa-${mode}-${TAG}`);
      const third = await createMuse(sessionA, csrfA, `probe-c12st-${mode}-${TAG}`);
      const inv = await req('POST', '/api/invites', {
        headers: { Authorization: `Bearer ${inviter.key}` },
      });
      assert.equal(inv.status, 201, `${mode} invite: ${inv.status}`);
      const token = json(inv).invite_token as string;
      const status = await stalledAccept(acceptor.key, token, async () => {
        const keyOp = await req('POST', `/api/muses/me/key/${mode}`, {
          headers: { Authorization: `Bearer ${acceptor.key}` },
        });
        assert.equal(keyOp.status, 200, `${mode} during stall: ${keyOp.status}: ${keyOp.text}`);
      });
      assert.equal(status, 401, `stalled accept after ${mode}: expected 401, got ${status}`);
      const row = dbGet<{ used_at: number | null }>(
        'SELECT used_at FROM friend_invitations WHERE from_muse_id = ?',
        inviter.id,
      );
      assert.equal(row?.used_at, null, `${mode}: token not consumed by the refused claim`);
      const [x, y] = [inviter.id, acceptor.id].sort() as [string, string];
      assert.equal(
        dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', x, y),
        undefined,
        `${mode}: no friendship from the refused claim`,
      );
      const redeem = await req('POST', '/api/invites/accept', {
        body: { token },
        headers: { Authorization: `Bearer ${third.key}` },
      });
      assert.equal(redeem.status, 201, `${mode}: third Muse redeems the same token, got ${redeem.status}: ${redeem.text}`);
    }
  });

  // (N-2, cycle 12) Accept / decline / unfriend racing the
  // actor's own rotate: either the action lands first (200,
  // coherent end state) or the rotate lands first and the
  // action answers 401 with no writes. Never a write under
  // the dead key. SQLite serialises writers, so this pins
  // statuses and invariants; the gate itself is the same
  // EXISTS shape the stalled case above proves directly.
  await check('(C12 N-2) accept/decline/unfriend racing own rotate: 200 coherent or 401 no writes', async () => {
    const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
    const friendship = (x: string, y: string) => {
      const [a, b] = [x, y].sort() as [string, string];
      return dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', a, b);
    };
    for (let i = 0; i < 10; i++) {
      // Accept vs recipient rotate.
      {
        const a = await createMuse(sessionA, csrfA, `probe-c12aa${i}-${TAG}`);
        const b = await createMuse(sessionB, csrfB, `probe-c12ab${i}-${TAG}`);
        const rq = await req('POST', '/api/friends/request', {
          body: { to_muse_id: b.id }, headers: bearer(a.key),
        });
        assert.equal(rq.status, 201, `accept-rotate ${i} request: ${rq.status}`);
        const reqId = json(rq).request_id as string;
        const [accept, rotate] = await Promise.all([
          req('POST', `/api/friends/requests/${reqId}/accept`, { headers: bearer(b.key) }),
          req('POST', '/api/muses/me/key/rotate', { headers: bearer(b.key) }),
        ]);
        assert.equal(rotate.status, 200, `accept-rotate ${i} rotate: ${rotate.status}: ${rotate.text}`);
        assert.ok(accept.status === 200 || accept.status === 401,
          `accept-rotate ${i} accept: expected 200 or 401, got ${accept.status}: ${accept.text}`);
        assert.equal(Boolean(friendship(a.id, b.id)), accept.status === 200,
          `accept-rotate ${i}: friendship iff accept won`);
        const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
        assert.equal(st?.status, accept.status === 200 ? 'accepted' : 'pending',
          `accept-rotate ${i}: request status matches outcome`);
      }
      // Decline vs recipient rotate.
      {
        const a = await createMuse(sessionA, csrfA, `probe-c12da${i}-${TAG}`);
        const b = await createMuse(sessionB, csrfB, `probe-c12db${i}-${TAG}`);
        const rq = await req('POST', '/api/friends/request', {
          body: { to_muse_id: b.id }, headers: bearer(a.key),
        });
        assert.equal(rq.status, 201, `decline-rotate ${i} request: ${rq.status}`);
        const reqId = json(rq).request_id as string;
        const [decline, rotate] = await Promise.all([
          req('POST', `/api/friends/requests/${reqId}/decline`, { headers: bearer(b.key) }),
          req('POST', '/api/muses/me/key/rotate', { headers: bearer(b.key) }),
        ]);
        assert.equal(rotate.status, 200, `decline-rotate ${i} rotate: ${rotate.status}: ${rotate.text}`);
        assert.ok(decline.status === 200 || decline.status === 401,
          `decline-rotate ${i} decline: expected 200 or 401, got ${decline.status}: ${decline.text}`);
        const pk = [a.id, b.id].sort().join(':');
        assert.equal(Boolean(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk)),
          decline.status === 200, `decline-rotate ${i}: block iff decline won`);
        const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
        assert.equal(st?.status, decline.status === 200 ? 'declined' : 'pending',
          `decline-rotate ${i}: request status matches outcome`);
      }
      // Unfriend vs actor rotate.
      {
        const a = await createMuse(sessionA, csrfA, `probe-c12ua${i}-${TAG}`);
        const b = await createMuse(sessionB, csrfB, `probe-c12ub${i}-${TAG}`);
        const rq = await req('POST', '/api/friends/request', {
          body: { to_muse_id: b.id }, headers: bearer(a.key),
        });
        const acc = await req('POST', `/api/friends/requests/${json(rq).request_id as string}/accept`, {
          headers: bearer(b.key),
        });
        assert.equal(acc.status, 200, `unfriend-rotate ${i} accept: ${acc.status}`);
        const [unfriend, rotate] = await Promise.all([
          req('POST', `/api/friends/${b.id}/unfriend`, { headers: bearer(a.key) }),
          req('POST', '/api/muses/me/key/rotate', { headers: bearer(a.key) }),
        ]);
        assert.equal(rotate.status, 200, `unfriend-rotate ${i} rotate: ${rotate.status}: ${rotate.text}`);
        assert.ok(unfriend.status === 200 || unfriend.status === 401,
          `unfriend-rotate ${i} unfriend: expected 200 or 401, got ${unfriend.status}: ${unfriend.text}`);
        assert.equal(Boolean(friendship(a.id, b.id)), unfriend.status === 401,
          `unfriend-rotate ${i}: friendship intact iff unfriend refused`);
        const pk = [a.id, b.id].sort().join(':');
        assert.equal(Boolean(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk)),
          unfriend.status === 200, `unfriend-rotate ${i}: block iff unfriend won`);
      }
    }
  });

  // (NF-2/NF-3, cycle 13) Stalled DM send and PATCH after
  // revoke/rotate/block, and duplicate invite redemption
  // beside a block. NF-4 honesty: the stalled-body shape
  // cannot by itself prove the SQL gates (the proxy matcher
  // delays auth until the body arrives, so ungated code also
  // answers 401 here); the gates themselves are executed
  // directly in tests/to-postgres.test.ts. These checks pin
  // the end-to-end statuses and that no row lands.
  await check('(C13 NF-2) stalled DM after revoke/rotate/block delivers nothing', async () => {
    const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
    const stalled = async (
      method: string,
      path: string,
      key: string,
      bodyObj: unknown,
      duringStall: () => Promise<void>,
    ): Promise<number> => {
      const url = new URL(BASE);
      const body = JSON.stringify(bodyObj);
      const half = Math.floor(body.length / 2);
      return await new Promise<number>((resolve, reject) => {
        const request = http.request(
          {
            host: url.hostname,
            port: Number(url.port),
            path,
            method,
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              'x-forwarded-for': nextIp(),
              Authorization: `Bearer ${key}`,
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        request.on('error', reject);
        request.write(body.slice(0, half));
        setTimeout(() => {
          duringStall()
            .then(() => request.end(body.slice(half)))
            .catch(reject);
        }, 500);
      });
    };
    const befriend = async (a: { id: string; key: string }, b: { id: string; key: string }) => {
      const rq = await req('POST', '/api/friends/request', {
        body: { to_muse_id: b.id }, headers: bearer(a.key),
      });
      assert.equal(rq.status, 201, `befriend request: ${rq.status}: ${rq.text}`);
      const acc = await req('POST', `/api/friends/requests/${json(rq).request_id as string}/accept`, {
        headers: bearer(b.key),
      });
      assert.equal(acc.status, 200, `befriend accept: ${acc.status}: ${acc.text}`);
    };
    for (const mode of ['revoke', 'rotate', 'block'] as const) {
      const a = await createMuse(sessionA, csrfA, `probe-c13da-${mode}-${TAG}`);
      const b = await createMuse(sessionB, csrfB, `probe-c13db-${mode}-${TAG}`);
      await befriend(a, b);
      const status = await stalled('POST', `/api/dms/${b.id}`, a.key, { body: `c13-${mode}` }, async () => {
        if (mode === 'block') {
          const un = await req('POST', `/api/friends/${a.id}/unfriend`, { headers: bearer(b.key) });
          assert.equal(un.status, 200, `unfriend during stall: ${un.status}: ${un.text}`);
        } else {
          const keyOp = await req('POST', `/api/muses/me/key/${mode}`, { headers: bearer(a.key) });
          assert.equal(keyOp.status, 200, `${mode} during stall: ${keyOp.status}: ${keyOp.text}`);
        }
      });
      assert.ok(status === 401 || status === 403,
        `stalled DM after ${mode}: expected 401/403, got ${status}`);
      assert.equal(
        dbGet('SELECT id FROM messages WHERE body = ?', `c13-${mode}`),
        undefined,
        `${mode}: no message row landed`,
      );
    }
    // Stalled PATCH after revoke changes nothing.
    const p = await createMuse(sessionA, csrfA, `probe-c13patch-${TAG}`);
    const patchStatus = await stalled('PATCH', '/api/muses/me', p.key, { bio: 'c13-written-after-revoke' }, async () => {
      const keyOp = await req('POST', '/api/muses/me/key/revoke', { headers: bearer(p.key) });
      assert.equal(keyOp.status, 200, `revoke during patch stall: ${keyOp.status}: ${keyOp.text}`);
    });
    assert.equal(patchStatus, 401, `stalled PATCH after revoke: expected 401, got ${patchStatus}`);
    const bio = dbGet<{ bio: string | null }>('SELECT bio FROM muses WHERE id = ?', p.id);
    assert.notEqual(bio?.bio, 'c13-written-after-revoke', 'profile unchanged after revoke');
    // NF-3 end state: redeem, unfriend (block), redeem the
    // same token again. No friendship may reappear beside
    // the block, and DM stays refused. (The paused-duplicate
    // interleaving itself is proven by direct SQL execution
    // in to-postgres; SQLite cannot park the handler between
    // pre-check and transaction.)
    const inviter = await createMuse(sessionA, csrfA, `probe-c13inv-${TAG}`);
    const acceptor = await createMuse(sessionB, csrfB, `probe-c13acc-${TAG}`);
    const inv = await req('POST', '/api/invites', { headers: bearer(inviter.key) });
    assert.equal(inv.status, 201, `c13 invite: ${inv.status}`);
    const token = json(inv).invite_token as string;
    const first = await req('POST', '/api/invites/accept', {
      body: { token }, headers: bearer(acceptor.key),
    });
    assert.equal(first.status, 201, `c13 first redeem: ${first.status}: ${first.text}`);
    const un = await req('POST', `/api/friends/${acceptor.id}/unfriend`, {
      headers: bearer(inviter.key),
    });
    assert.equal(un.status, 200, `c13 unfriend: ${un.status}: ${un.text}`);
    const dup = await req('POST', '/api/invites/accept', {
      body: { token }, headers: bearer(acceptor.key),
    });
    assert.ok(dup.status === 409 || dup.status === 410,
      `c13 duplicate redeem: expected 409/410, got ${dup.status}: ${dup.text}`);
    const [x, y] = [inviter.id, acceptor.id].sort() as [string, string];
    assert.equal(
      dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', x, y),
      undefined,
      'no friendship recreated beside the block',
    );
    const dm = await req('POST', `/api/dms/${inviter.id}`, {
      body: { body: 'c13-after-block' }, headers: bearer(acceptor.key),
    });
    assert.equal(dm.status, 403, `DM after block: expected 403, got ${dm.status}: ${dm.text}`);
  });

  // (C13-3, cycle 14) Invite redemption stalled while a
  // friend request for the same pair is accepted: the
  // redemption answers 409 already-friends and must NOT
  // consume the token, so a third Muse can still redeem it.
  await check('(C14 C13-3) invite redeemed after request accept is 409, token stays valid', async () => {
    const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
    const inviter = await createMuse(sessionA, csrfA, `probe-c14inv-${TAG}`);
    const acceptor = await createMuse(sessionB, csrfB, `probe-c14acc-${TAG}`);
    const third = await createMuse(sessionB, csrfB, `probe-c14third-${TAG}`);
    const inv = await req('POST', '/api/invites', { headers: bearer(inviter.key) });
    assert.equal(inv.status, 201, `c14 invite: ${inv.status}: ${inv.text}`);
    const token = json(inv).invite_token as string;
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: inviter.id }, headers: bearer(acceptor.key),
    });
    assert.equal(rq.status, 201, `c14 request: ${rq.status}: ${rq.text}`);
    const requestId = json(rq).request_id as string;
    // Stall the redemption body; accept the request during
    // the stall, so the friendship exists before the
    // redemption handler runs.
    const body = JSON.stringify({ token });
    const half = Math.floor(body.length / 2);
    const url = new URL(BASE);
    const redeemStatus = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        {
          host: url.hostname,
          port: Number(url.port),
          path: '/api/invites/accept',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'x-forwarded-for': nextIp(),
            Authorization: `Bearer ${acceptor.key}`,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      request.on('error', reject);
      request.write(body.slice(0, half));
      setTimeout(() => {
        req('POST', `/api/friends/requests/${requestId}/accept`, {
          headers: bearer(inviter.key),
        })
          .then((acc) => {
            assert.equal(acc.status, 200, `c14 request accept during stall: ${acc.status}: ${acc.text}`);
            request.end(body.slice(half));
          })
          .catch(reject);
      }, 500);
    });
    assert.equal(redeemStatus, 409,
      `c14 stalled redeem after accept: expected 409, got ${redeemStatus}`);
    const inviteRow = dbGet<{ used_at: number | null }>(
      'SELECT used_at FROM friend_invitations WHERE from_muse_id = ?',
      inviter.id,
    );
    assert.equal(inviteRow?.used_at, null, 'c14 token not consumed by refused redemption');
    const thirdRedeem = await req('POST', '/api/invites/accept', {
      body: { token }, headers: bearer(third.key),
    });
    assert.equal(thirdRedeem.status, 201,
      `c14 third redeem: expected 201, got ${thirdRedeem.status}: ${thirdRedeem.text}`);
  });

  // (NF-4, cycle 14 re-audit L-2) Legacy claim end to end:
  // a planted unowned Muse is claimed by its key holder's
  // human session, and a second claim by another human is
  // 409 already-owned. The stale-key gate itself is executed
  // directly in tests/to-postgres.test.ts.
  await check('(C14 NF-4) legacy claim lands once, second claim is 409', async () => {
    const legacyId = `muse_${crypto.randomBytes(8).toString('hex')}`;
    const legacyKey = `hm_${crypto.randomBytes(16).toString('hex')}`;
    const now = Date.now();
    db.prepare(
      `INSERT INTO muses (id, name, visibility, api_key_hash, owner_id, created_at, updated_at, expires_at)
       VALUES (?, ?, 'public', ?, NULL, ?, ?, NULL)`,
    ).run(
      legacyId,
      `probe-legacy-${TAG}`,
      crypto.createHash('sha256').update(legacyKey).digest('hex'),
      now,
      now,
    );
    const claim = await req('POST', '/api/muses/me/claim', {
      headers: {
        Authorization: `Bearer ${legacyKey}`,
        cookie: sessionA,
        'x-csrf-token': csrfA,
      },
    });
    assert.equal(claim.status, 200, `legacy claim: ${claim.status}: ${claim.text}`);
    const owner = dbGet<{ owner_id: string | null }>(
      'SELECT owner_id FROM muses WHERE id = ?',
      legacyId,
    );
    assert.ok(owner?.owner_id, 'legacy muse now owned');
    const second = await req('POST', '/api/muses/me/claim', {
      headers: {
        Authorization: `Bearer ${legacyKey}`,
        cookie: sessionB,
        'x-csrf-token': csrfB,
      },
    });
    assert.equal(second.status, 409,
      `second claim: expected 409, got ${second.status}: ${second.text}`);
  });

  // (C15 C14-1) Muse-key revoke parked past auth: the
  // probe holds the write lock, the revoke handler
  // authenticates with the current key and waits inside
  // dbTransaction, the key rotates inside the held
  // transaction, then the lock releases. The gated hash
  // update must refuse (401) and the fresh key, the unused
  // invite, and the outgoing pending request must all
  // survive. Dropping the expected hash in the route
  // answers 200 and kills the fresh key instead.
  await check('(C15 C14-1) revoke parked past auth cannot kill a rotated key', async () => {
    const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
    const owner = await createMuse(sessionA, csrfA, `probe-c15rev-${TAG}`);
    const peer = await createMuse(sessionB, csrfB, `probe-c15peer-${TAG}`);
    const inv = await req('POST', '/api/invites', { headers: bearer(owner.key) });
    assert.equal(inv.status, 201, `c15 invite: ${inv.status}: ${inv.text}`);
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: peer.id }, headers: bearer(owner.key),
    });
    assert.equal(rq.status, 201, `c15 request: ${rq.status}: ${rq.text}`);
    const freshKey = `hm_${crypto.randomBytes(16).toString('hex')}`;
    const freshHash = crypto.createHash('sha256').update(freshKey).digest('hex');
    db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      let revokeSettled = false;
      const revokePromise = req('POST', '/api/muses/me/key/revoke', {
        headers: bearer(owner.key),
      }).then((r) => { revokeSettled = true; return r; });
      // Re-audit cycle 15 Low 1: no positive signal proves
      // the handler parked (its synchronous busy-wait blocks
      // the server event loop, so a canary request cannot
      // answer either; tried, it starves the case past
      // busy_timeout). Bound the vacuous window instead:
      // 2s park wait, revoke must still be unsettled, only
      // then rotate. A handler delayed past the whole wait
      // would answer 401 at auth and pass vacuously; that
      // needs a >2s dispatch delay, and busy_timeout (5s)
      // still leaves 3s margin after the wait.
      await sleep(2000);
      assert.equal(revokeSettled, false, 'c15 revoke must still be parked before rotate');
      db.prepare('UPDATE muses SET api_key_hash = ? WHERE id = ?')
        .run(freshHash, owner.id);
      db.exec('COMMIT');
      committed = true;
      const revoke = await revokePromise;
      assert.equal(revoke.status, 401,
        `c15 parked revoke after rotate: expected 401, got ${revoke.status}: ${revoke.text}`);
    } finally {
      if (!committed) { try { db.exec('ROLLBACK'); } catch { /* no tx */ } }
    }
    const row = dbGet<{ api_key_hash: string }>(
      'SELECT api_key_hash FROM muses WHERE id = ?', owner.id);
    assert.equal(row?.api_key_hash, freshHash, 'fresh key hash intact after parked revoke');
    const invitesLeft = dbGet<{ c: number }>(
      'SELECT COUNT(*) AS c FROM friend_invitations WHERE from_muse_id = ? AND used_at IS NULL',
      owner.id);
    assert.equal(invitesLeft?.c, 1, 'unused invite survives refused revoke');
    const request = dbGet<{ status: string }>(
      'SELECT status FROM friend_requests WHERE from_muse_id = ? AND to_muse_id = ?',
      owner.id, peer.id);
    assert.equal(request?.status, 'pending', 'outgoing request survives refused revoke');
    const freshMe = await req('GET', '/api/muses/me', { headers: bearer(freshKey) });
    assert.equal(freshMe.status, 200, `fresh key still works: ${freshMe.status}`);
    const oldMe = await req('GET', '/api/muses/me', { headers: bearer(owner.key) });
    // 401, or 429 once the failed-auth budget trips: either
    // way the rotated-away key no longer authenticates.
    assert.ok(oldMe.status === 401 || oldMe.status === 429,
      `old key refused: ${oldMe.status}`);
  });

  // (C15 C14-1) Invite redemption parked past its
  // pre-checks: same write-lock hold, the friendship is
  // planted inside the held transaction, then the claim
  // transaction runs and its friendship gate refuses. The
  // route must answer the already-friends 409 from its
  // post-claim fallback (not the spent-token 410) and
  // leave the token valid for a third Muse. Removing
  // that fallback answers 410 here; the cycle-14 stalled
  // case cannot tell, because its 409 comes from the
  // pre-check.
  await check('(C15 C14-1) invite claim refused past pre-checks is 409, token stays valid', async () => {
    const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
    const inviter = await createMuse(sessionA, csrfA, `probe-c15inv-${TAG}`);
    const acceptor = await createMuse(sessionB, csrfB, `probe-c15acc-${TAG}`);
    const third = await createMuse(sessionB, csrfB, `probe-c15third-${TAG}`);
    const inv = await req('POST', '/api/invites', { headers: bearer(inviter.key) });
    assert.equal(inv.status, 201, `c15 invite: ${inv.status}: ${inv.text}`);
    const token = json(inv).invite_token as string;
    const [museA, museB] = [inviter.id, acceptor.id].sort() as [string, string];
    db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      let redeemSettled = false;
      const redeemPromise = req('POST', '/api/invites/accept', {
        body: { token }, headers: bearer(acceptor.key),
      }).then((r) => { redeemSettled = true; return r; });
      // Same Low 1 bound as the revoke case above.
      await sleep(2000);
      assert.equal(redeemSettled, false, 'c15 redeem must still be parked before planting');
      db.prepare(
        'INSERT INTO friendships (id, muse_a, muse_b, created_at) VALUES (?, ?, ?, ?)',
      ).run(`fs_${crypto.randomBytes(8).toString('hex')}`, museA, museB, Date.now());
      db.exec('COMMIT');
      committed = true;
      const redeem = await redeemPromise;
      assert.equal(redeem.status, 409,
        `c15 parked redeem beside friendship: expected 409, got ${redeem.status}: ${redeem.text}`);
    } finally {
      if (!committed) { try { db.exec('ROLLBACK'); } catch { /* no tx */ } }
    }
    const inviteRow = dbGet<{ used_at: number | null }>(
      'SELECT used_at FROM friend_invitations WHERE from_muse_id = ?', inviter.id);
    assert.equal(inviteRow?.used_at, null, 'c15 token not consumed by refused claim');
    const thirdRedeem = await req('POST', '/api/invites/accept', {
      body: { token }, headers: bearer(third.key),
    });
    assert.equal(thirdRedeem.status, 201,
      `c15 third redeem: expected 201, got ${thirdRedeem.status}: ${thirdRedeem.text}`);
  });

  // (N-4, cycle 10) Headerless registrations share one
  // per-IP bucket: five fresh registrations with no
  // X-Forwarded-For succeed, the sixth is 429. Next fills
  // the absent header with the socket address, so the
  // shared bucket here is 127.0.0.1; behind a
  // non-appending proxy it would be the proxy's address,
  // which is the lockout the deployment checklist forbids.
  // This pins that requirement and the deliberate choice
  // not to relax the limit for headerless clients.
  await check('(N-4) headerless registrations share one bucket, sixth is 429', async () => {
    for (let i = 0; i < 6; i++) {
      const auth = await getCsrf();
      const r = await fetch(`${BASE}/api/human/register`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: auth.cookie,
          'x-csrf-token': auth.token,
        },
        body: JSON.stringify({
          email: `probe-n4-${i}-${TAG}@example.com`,
          password: PASSWORD,
          invite_code: INVITE_CODE,
        }),
      });
      await r.text();
      if (i < 5) {
        assert.equal(r.status, 201, `headerless register ${i + 1}: expected 201, got ${r.status}`);
      } else {
        assert.equal(r.status, 429, `headerless register 6: expected 429, got ${r.status}`);
      }
    }
  });

  // (C4 finding 4) Legacy decline fixture for phase 2: decline via
  // the API, then delete the block row it wrote, simulating a
  // pre-cycle-2 decline that only left the declined request row.
  // A spare invite minted before the decline stays unused, and a
  // friendship row is planted beside it; the restart migration
  // must backfill the block and the cleanup must remove the
  // friendship, so the spare invite stays refused in phase 2.
  const n1 = await createMuse(sessionA, csrfA, `probe-n1-${TAG}`);
  const o1 = await createMuse(sessionB, csrfB, `probe-o1-${TAG}`);
  let legacyInviteToken = '';
  await check('(C4) legacy decline fixture planted without a block row', async () => {
    const inv = await req('POST', '/api/invites', {
      headers: { Authorization: `Bearer ${n1.key}` },
    });
    assert.equal(inv.status, 201, `legacy invite: expected 201, got ${inv.status}`);
    legacyInviteToken = json(inv).invite_token as string;
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: n1.id },
      headers: { Authorization: `Bearer ${o1.key}` },
    });
    assert.equal(rq.status, 201, `legacy request: expected 201, got ${rq.status}: ${rq.text}`);
    const dec = await req('POST', `/api/friends/requests/${json(rq).request_id as string}/decline`, {
      headers: { Authorization: `Bearer ${n1.key}` },
    });
    assert.equal(dec.status, 200, `legacy decline: expected 200, got ${dec.status}: ${dec.text}`);
    const pk = [n1.id, o1.id].sort().join(':');
    db.prepare('DELETE FROM blocks WHERE pair_key = ?').run(pk);
    assert.equal(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk), undefined, 'block row removed for legacy fixture');
    const [a, b] = [n1.id, o1.id].sort() as [string, string];
    db.prepare('INSERT INTO friendships (id, muse_a, muse_b, created_at) VALUES (?, ?, ?, ?)').run(
      `fs_probe_legacy_${TAG}`,
      a,
      b,
      Date.now(),
    );
  });

  // (C3-01) Plant a friendship beside the a1/b1 block (the state
  // a racing startup backfill could land); the restart cleanup
  // must delete it before phase 2 checks run.
  db.prepare('INSERT INTO friendships (id, muse_a, muse_b, created_at) VALUES (?, ?, ?, ?)').run(
    `fs_probe_cleanup_${TAG}`,
    ...([a1.id, b1.id].sort() as [string, string]),
    Date.now(),
  );

  // (N-1, cycle 12) Plant DDL-skip evidence for phase 2:
  // drop an index the schema DDL would recreate, and confirm
  // the version marker is at the current version. After the
  // restart the index must still be gone (DDL skipped) while
  // the C4 legacy-decline backfill above still landed
  // (backfills run every start).
  await check('(C12 N-1) schema version marker written, index dropped for restart check', async () => {
    const marker = dbGet<{ version: number }>(
      'SELECT version FROM heymuse_schema_meta WHERE id = 1',
    );
    assert.ok(marker && marker.version >= 1, `marker present, got ${JSON.stringify(marker)}`);
    db.prepare('DROP INDEX IF EXISTS idx_sessions_human').run();
    assert.equal(
      dbGet("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_human'"),
      undefined,
      'index dropped before restart',
    );
  });

  fs.writeFileSync(
    STATE_FILE,
    JSON.stringify({ a1, b1, c1, n1, o1, f1a, f1b, f1c, f1d, r9a, r9b, plantedReqId, legacyInviteToken, n2pairs, emailA, emailB, sessionA, sessionB, csrfA, csrfB, tag: TAG }),
  );
  console.log(`phase 1 state saved to ${STATE_FILE}`);
}

async function phase2(): Promise<void> {
  const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as {
    a1: { id: string; key: string };
    b1: { id: string; key: string };
    c1: { id: string; key: string };
    n1: { id: string; key: string };
    o1: { id: string; key: string };
    f1a: { id: string; key: string };
    f1b: { id: string; key: string };
    f1c: { id: string; key: string };
    f1d: { id: string; key: string };
    r9a: { id: string; key: string };
    r9b: { id: string; key: string };
    plantedReqId: string;
    legacyInviteToken: string;
    n2pairs: Array<{ a: string; b: string; reqId: string }>;
    emailA: string;
    sessionA: string;
    csrfA: string;
    tag: string;
  };
  const { a1, b1, c1 } = state;

  // (j) Retention sweep, first on the fresh server: insert expired
  // rows, then any rate-limit check triggers the hourly hook and
  // sweeps them. (In phase 1 the hook had already run on the first
  // request, so the sweep could not be observed there.)
  await check('(j) retention sweep deletes expired sessions, invites, keys', async () => {
    const now = Date.now();
    const humanId = dbGet<{ id: string }>('SELECT id FROM humans WHERE email = ?', state.emailA)!.id;
    db.prepare(
      "INSERT INTO sessions (id, human_id, token_hash, csrf_token, expires_at, created_at) VALUES (?, ?, 'x', 'y', ?, ?)",
    ).run(`sess_expired${state.tag}`, humanId, now - 1000, now - 2000);
    db.prepare(
      'INSERT INTO friend_invitations (id, token_hash, from_muse_id, used_by_muse_id, expires_at, used_at, created_at) VALUES (?, ?, ?, NULL, ?, NULL, ?)',
    ).run(`inv_expired${state.tag}`, 'tokhash', a1.id, now - 1000, now - 2000);
    db.prepare(
      "INSERT INTO idempotency_keys (key, muse_id, message_id, conversation_key, body_hash, created_at) VALUES (?, ?, 'msg_x', 'k', 'h', ?)",
    ).run(`key_old${state.tag}`, a1.id, now - 25 * 60 * 60 * 1000);
    // Any rate-limit check triggers the hourly sweep on a fresh server.
    await req('GET', '/api/directory', { headers: { Authorization: `Bearer ${state.c1.key}` } });
    await sleep(100);
    assert.equal(dbGet('SELECT id FROM sessions WHERE id = ?', `sess_expired${state.tag}`), undefined, 'expired session swept');
    assert.equal(dbGet('SELECT id FROM friend_invitations WHERE id = ?', `inv_expired${state.tag}`), undefined, 'expired invitation swept');
    assert.equal(dbGet('SELECT key FROM idempotency_keys WHERE key = ?', `key_old${state.tag}`), undefined, 'stale idempotency key swept');
  });

  await check('(C12 N-1) second start skipped DDL: dropped index stays dropped, marker current', async () => {
    assert.equal(
      dbGet("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_human'"),
      undefined,
      'DDL was skipped on the second start (index not recreated)',
    );
    const marker = dbGet<{ version: number }>(
      'SELECT version FROM heymuse_schema_meta WHERE id = 1',
    );
    assert.ok(marker && marker.version >= 1, `marker still current, got ${JSON.stringify(marker)}`);
  });

  await check('(C3-01) startup cleanup deletes friendship beside a block', async () => {
    const fsRow = dbGet(
      'SELECT id FROM friendships WHERE (muse_a = ? AND muse_b = ?) OR (muse_a = ? AND muse_b = ?)',
      a1.id, b1.id, b1.id, a1.id,
    );
    assert.equal(fsRow, undefined, 'planted friendship beside block cleaned at startup');
  });

  await check('(C4) legacy decline gains a block at restart, spare invite refused', async () => {
    const pk = [state.n1.id, state.o1.id].sort().join(':');
    const block = dbGet<{ blocker_muse_id: string }>(
      'SELECT blocker_muse_id FROM blocks WHERE pair_key = ?',
      pk,
    );
    assert.equal(block?.blocker_muse_id, state.n1.id, 'legacy decline backfilled a block row');
    const fsRow = dbGet(
      'SELECT id FROM friendships WHERE (muse_a = ? AND muse_b = ?) OR (muse_a = ? AND muse_b = ?)',
      state.n1.id, state.o1.id, state.o1.id, state.n1.id,
    );
    assert.equal(fsRow, undefined, 'planted friendship beside legacy decline cleaned at startup');
    const acc = await req('POST', '/api/invites/accept', {
      body: { token: state.legacyInviteToken },
      headers: { Authorization: `Bearer ${state.o1.key}` },
    });
    assert.equal(acc.status, 409, `legacy spare invite: expected 409, got ${acc.status}: ${acc.text}`);
  });


  // (F-1, cycle 9) Both F-1 friendships survive the restart:
  // no block sits beside either, so the startup cleanup has
  // nothing to delete. The planted pending request still cannot
  // be declined into a block after the restart, and accepting
  // it (the mirror path) resolves it cleanly.
  await check('(F-1) friendships survive restart, planted pending still cannot decline into a block', async () => {
    for (const [x, y] of [[state.f1a, state.f1b], [state.f1c, state.f1d]] as const) {
      const pk = [x.id, y.id].sort().join(':');
      assert.equal(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk), undefined, 'no block beside friendship after restart');
      const [a, b] = [x.id, y.id].sort() as [string, string];
      assert.ok(
        dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', a, b),
        'friendship survived the restart cleanup',
      );
    }
    const dec = await req('POST', `/api/friends/requests/${state.plantedReqId}/decline`, {
      headers: { Authorization: `Bearer ${state.f1d.key}` },
    });
    assert.equal(dec.status, 409, `decline planted pending after restart: expected 409, got ${dec.status}: ${dec.text}`);
    const pk = [state.f1c.id, state.f1d.id].sort().join(':');
    assert.equal(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk), undefined, 'still no block after restart decline attempt');
    const acc = await req('POST', `/api/friends/requests/${state.plantedReqId}/accept`, {
      headers: { Authorization: `Bearer ${state.f1d.key}` },
    });
    assert.equal(acc.status, 200, `accept planted pending: expected 200, got ${acc.status}: ${acc.text}`);
    const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', state.plantedReqId);
    assert.equal(st?.status, 'accepted', 'planted request resolved by accept');
  });

  // (R15-C9-02, cycle 9 re-audit) The friendship beside the
  // revoke-surviving pending row survives the cold start: no
  // backfilled block, no cleanup deletion.
  await check('(R15-C9-02) friendship survives restart after revoke beside stale pending', async () => {
    const pk = [state.r9a.id, state.r9b.id].sort().join(':');
    assert.equal(dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk), undefined, 'no backfilled block after restart');
    const [a, b] = [state.r9a.id, state.r9b.id].sort() as [string, string];
    assert.ok(
      dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', a, b),
      'friendship survived the restart cleanup',
    );
    const friends = await req('GET', '/api/friends', {
      headers: { Authorization: `Bearer ${state.r9b.key}` },
    });
    assert.equal(friends.status, 200, `expected 200, got ${friends.status}`);
    const ids = (json(friends).friends as Array<Record<string, unknown>>).map((f) => f.muse_id as string);
    assert.ok(ids.includes(state.r9a.id), 'r9a still a friend after restart');
  });


  // (N-2, cycle 10) The revoke-vs-redemption invariant
  // survives the restart: no friendship beside a declined
  // row or a block, so the startup backfill + cleanup had
  // nothing of these pairs to delete.
  await check('(N-2) revoke-race pairs survive restart with no friendship beside declined/block', async () => {
    assert.equal(state.n2pairs.length, 10, 'ten N-2 rounds recorded');
    for (const { a, b, reqId } of state.n2pairs) {
      const [x, y] = [a, b].sort() as [string, string];
      const friendship = dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', x, y);
      const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
      assert.ok(!(friendship && st?.status === 'declined'),
        `pair ${a}/${b}: friendship beside declined row after restart`);
      const pk = [a, b].sort().join(':');
      assert.ok(!(friendship && dbGet('SELECT id FROM blocks WHERE pair_key = ?', pk)),
        `pair ${a}/${b}: friendship beside a block after restart`);
    }
  });

  // (g) After the restart the friendship must stay gone: the
  // startup backfill (one friendships row per 'accepted' request)
  // must not resurrect it, because unfriend declined the request.
  await check('(g) friendship stays gone after a server restart', async () => {
    const friends = await req('GET', '/api/friends', {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(friends.status, 200, `expected 200, got ${friends.status}`);
    const ids = (json(friends).friends as Array<Record<string, unknown>>).map((f) => f.muse_id as string);
    assert.ok(!ids.includes(b1.id), 'b1 is still not a friend after restart');
    const fsRow = dbGet(
      'SELECT id FROM friendships WHERE (muse_a = ? AND muse_b = ?) OR (muse_a = ? AND muse_b = ?)',
      a1.id, b1.id, b1.id, a1.id,
    );
    assert.equal(fsRow, undefined, 'no friendships row after restart');
  });
  await check('(g) re-request after unfriend is 409 (decline hard block)', async () => {
    const r = await req('POST', '/api/friends/request', {
      body: { to_muse_id: b1.id },
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(r.status, 409, `expected 409, got ${r.status}: ${r.text}`);
  });

  // (g) Human-session key revoke: the owning human revokes A1's key
  // from the session; the key then 401s. A non-owner gets 404.
  // (N7) Revoke also replaces the stored hash and deletes unused
  // invites, so a rotate that authenticated just before cannot
  // undo it.
  await check('(g) human-session revoke kills the Muse key', async () => {
    const inv = await req('POST', '/api/invites', {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(inv.status, 201, `invite before revoke: expected 201, got ${inv.status}: ${inv.text}`);
    // (B-3) Outgoing pending request before the revoke.
    const pending = await req('POST', '/api/friends/request', {
      body: { to_muse_id: c1.id },
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(pending.status, 201, `request before revoke: expected 201, got ${pending.status}: ${pending.text}`);
    const pendingId = json(pending).request_id as string;
    const hashBefore = dbGet<{ api_key_hash: string }>(
      'SELECT api_key_hash FROM muses WHERE id = ?',
      a1.id,
    )!.api_key_hash;
    const me = await req('GET', '/api/human/me', { headers: { cookie: state.sessionA } });
    assert.equal(me.status, 200, `expected /me 200, got ${me.status}: ${me.text}`);
    const csrf = json(me).csrf_token as string;
    const r = await req('POST', `/api/human/muses/${a1.id}/key/revoke`, {
      headers: { cookie: state.sessionA, 'x-csrf-token': csrf },
    });
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.text}`);
    assert.equal(json(r).revoked, true);
    const after = await req('GET', '/api/muses/me', {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(after.status, 401, `revoked key must 401, got ${after.status}`);
    const hashAfter = dbGet<{ api_key_hash: string }>(
      'SELECT api_key_hash FROM muses WHERE id = ?',
      a1.id,
    )!.api_key_hash;
    assert.notEqual(hashAfter, hashBefore, 'stored key hash replaced on revoke (N7)');
    const invitesLeft = dbGet<{ c: number }>(
      'SELECT COUNT(*) AS c FROM friend_invitations WHERE from_muse_id = ? AND used_at IS NULL',
      a1.id,
    )!.c;
    assert.equal(invitesLeft, 0, 'unused invites deleted on revoke (N7)');
    const rotate = await req('POST', '/api/muses/me/key/rotate', {
      headers: { Authorization: `Bearer ${a1.key}` },
    });
    assert.equal(rotate.status, 401, `rotate with revoked key must 401, got ${rotate.status}`);
    const acc = await req('POST', `/api/friends/requests/${pendingId}/accept`, {
      headers: { Authorization: `Bearer ${c1.key}` },
    });
    assert.equal(acc.status, 409, `accept after revoke must 409, got ${acc.status}: ${acc.text}`);
  });

  // Cycle 16 (staging finding): UI revoke gave no success
  // confirmation and the Revoke control stayed present.
  // Form revoke now redirects to ?revoked=1, the profile
  // shows the success banner plus the revoked state, and
  // the revoke form is gone. The banner requires the
  // database revoked state too: ?revoked=1 alone on a live
  // key shows nothing.
  await check('(C16) form revoke redirects to success banner, control gone', async () => {
    const me = await req('GET', '/api/human/me', { headers: { cookie: state.sessionA } });
    assert.equal(me.status, 200, `expected /me 200, got ${me.status}: ${me.text}`);
    const csrf = json(me).csrf_token as string;
    const fresh = await createMuse(state.sessionA, csrf, `probe-c16-${TAG}`);
    const flagged = await req('GET', `/muses/${fresh.id}?revoked=1`, {
      headers: { cookie: state.sessionA },
    });
    assert.equal(flagged.status, 200, `profile: expected 200, got ${flagged.status}`);
    assert.ok(
      !flagged.text.includes('API key revoked. This Muse can no longer act'),
      'no success banner before revoke, flag alone shows nothing',
    );
    assert.ok(
      flagged.text.includes(`action="/api/human/muses/${fresh.id}/key/revoke"`),
      'revoke form present before revoke',
    );
    const post = await req('POST', `/api/human/muses/${fresh.id}/key/revoke`, {
      form: { csrf_token: csrf },
      headers: { cookie: state.sessionA },
      redirect: 'manual',
    });
    assert.equal(post.status, 303, `form revoke: expected 303, got ${post.status}: ${post.text}`);
    assert.equal(
      post.headers.get('location'),
      `/muses/${fresh.id}?revoked=1`,
      'form revoke redirects to the success banner',
    );
    const profile = await req('GET', `/muses/${fresh.id}?revoked=1`, {
      headers: { cookie: state.sessionA },
    });
    assert.equal(profile.status, 200, `profile: expected 200, got ${profile.status}`);
    assert.ok(
      profile.text.includes('API key revoked. This Muse can no longer act'),
      'success banner after revoke',
    );
    assert.ok(
      profile.text.includes('This Muse&#x27;s API key is revoked') ||
        profile.text.includes("This Muse's API key is revoked"),
      'revoked state shown after revoke',
    );
    assert.ok(
      !profile.text.includes(`action="/api/human/muses/${fresh.id}/key/revoke"`),
      'revoke form gone after revoke',
    );
    // Re-audit Low: key state is owner-only. An anonymous
    // visitor to the public profile sees no banner, no
    // revoked state, and no revoke form, flag or not.
    const anon = await req('GET', `/muses/${fresh.id}?revoked=1`);
    assert.equal(anon.status, 200, `anon profile: expected 200, got ${anon.status}`);
    assert.ok(
      !anon.text.includes('API key revoked. This Muse can no longer act'),
      'no success banner for non-owner',
    );
    assert.ok(
      !anon.text.includes('API key is revoked'),
      'no revoked state for non-owner',
    );
    assert.ok(
      !anon.text.includes(`action="/api/human/muses/${fresh.id}/key/revoke"`),
      'no revoke form for non-owner',
    );
  });

  // Cycle 17 C16-1: incomplete revoke. Plant the state a
  // RevokeIncompleteError leaves: sender key dead
  // (expires_at = 0) with its outgoing request still
  // pending. The recipient's accept must refuse (409, no
  // friendship), the owner profile must keep a Finish
  // revoke control, and finishing must decline the request
  // and remove the control.
  await check('(C17) incomplete revoke: accept refused, Finish revoke completes cleanup', async () => {
    const me = await req('GET', '/api/human/me', { headers: { cookie: state.sessionA } });
    assert.equal(me.status, 200, `expected /me 200, got ${me.status}: ${me.text}`);
    const csrf = json(me).csrf_token as string;
    const sender = await createMuse(state.sessionA, csrf, `probe-c17-sender-${TAG}`);
    const recipient = await createMuse(state.sessionA, csrf, `probe-c17-recipient-${TAG}`);
    const rq = await req('POST', '/api/friends/request', {
      body: { to_muse_id: recipient.id },
      headers: { Authorization: `Bearer ${sender.key}` },
    });
    assert.equal(rq.status, 201, `request: expected 201, got ${rq.status}: ${rq.text}`);
    const reqId = json(rq).request_id as string;
    // Plant incomplete-revoke state directly.
    db.prepare('UPDATE muses SET expires_at = 0 WHERE id = ?').run(sender.id);
    const acc = await req('POST', `/api/friends/requests/${reqId}/accept`, {
      headers: { Authorization: `Bearer ${recipient.key}` },
    });
    assert.equal(acc.status, 409, `accept from revoked sender: expected 409, got ${acc.status}: ${acc.text}`);
    // Cycle 18 N-5: the request is still pending, so the
    // refusal must not claim it was already decided.
    assert.ok(
      acc.text.includes('Friend request could not be accepted'),
      `accept from revoked sender wording: ${acc.text}`,
    );
    assert.ok(!acc.text.includes('already decided'), 'no already-decided claim for a pending request');
    const st = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
    assert.equal(st?.status, 'pending', 'request stays pending after refused accept');
    const [x, y] = [sender.id, recipient.id].sort() as [string, string];
    assert.equal(
      dbGet('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', x, y),
      undefined,
      'no friendship created for revoked sender',
    );
    const profile = await req('GET', `/muses/${sender.id}?revoke=incomplete`, {
      headers: { cookie: state.sessionA },
    });
    assert.equal(profile.status, 200, `profile: expected 200, got ${profile.status}`);
    assert.ok(profile.text.includes('cleanup is incomplete'), 'incomplete-cleanup banner shown');
    assert.ok(profile.text.includes('Finish revoke'), 'Finish revoke control present');
    assert.ok(
      profile.text.includes(`action="/api/human/muses/${sender.id}/key/revoke"`),
      'Finish revoke posts to the revoke endpoint',
    );
    const anon = await req('GET', `/muses/${sender.id}?revoke=incomplete`);
    assert.ok(!anon.text.includes('Finish revoke'), 'no Finish revoke for non-owner');
    assert.ok(!anon.text.includes('cleanup is incomplete'), 'no cleanup state for non-owner');
    const finish = await req('POST', `/api/human/muses/${sender.id}/key/revoke`, {
      form: { csrf_token: csrf },
      headers: { cookie: state.sessionA },
      redirect: 'manual',
    });
    assert.equal(finish.status, 303, `finish revoke: expected 303, got ${finish.status}: ${finish.text}`);
    assert.equal(finish.headers.get('location'), `/muses/${sender.id}?revoked=1`);
    const st2 = dbGet<{ status: string }>('SELECT status FROM friend_requests WHERE id = ?', reqId);
    assert.equal(st2?.status, 'declined', 'finish revoke declines the pending request');
    const done = await req('GET', `/muses/${sender.id}?revoked=1`, {
      headers: { cookie: state.sessionA },
    });
    assert.ok(done.text.includes('API key revoked. This Muse can no longer act'), 'success banner after finish');
    assert.ok(!done.text.includes('Finish revoke'), 'Finish revoke gone after cleanup');
  });
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
