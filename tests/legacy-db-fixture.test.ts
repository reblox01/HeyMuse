// Legacy database fixture: boot the production server on a
// genuinely old database and check the startup migrations.
//
// R15 cycle 4 added the legacy-decline block backfill, but its
// probe fixture was a modern row shape (decline via the current
// API, then delete the block row). GPT's cycle-4 re-review
// flagged that as a test-quality gap: it never exercised a
// database from before the blocks table, the pair_key column,
// or the human-auth columns existed. This harness builds that
// database for real: the phase-1 schema exactly as first
// shipped (commit a182a2d: muses, friend_requests without
// pair_key, messages; no humans, sessions, invitations,
// friendships, blocks, or pair_locks tables), with a declined
// request, a pending request, and a message row.
//
// It swaps data/heymuse.db for the fixture only after a
// md5-verified backup exists, boots `next start` on a scratch
// port, asserts the migrations and the API behaviour, then
// restores the original database byte-exact (md5-checked) in a
// finally block. Stop any dev server first; the harness
// refuses to run while its scratch port is taken.
//
// How to run (from the repo root, after `npm install` and
// `npm run build`):
//   npm run test:legacy
// (which compiles the tests and runs
// .test-out/tests/legacy-db-fixture.test.js). CI runs the same
// script as its own step (R15 cycle 6, GPT R15-C5-04).
// Env: HEYMUSE_TEST_LEGACY_PORT (default 5105).
//
// SQLite only, like the live probe: this pins the migration
// behaviour on the local backend. The same statements run on
// Neon, but a real old Neon database migration stays open with
// the live Neon verification.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = Number(process.env.HEYMUSE_TEST_LEGACY_PORT || '5105');
const BASE = `http://127.0.0.1:${PORT}`;
const REPO = process.cwd();
const DATA_DB = path.join(REPO, 'data', 'heymuse.db');
// Per-process temp names so concurrent harness runs cannot
// clobber each other's fixture or backup (re-audit R15-C5-03).
const FIXTURE_DB = `/tmp/heymuse-legacy-fixture-${process.pid}.db`;
const BACKUP_DB = `/tmp/heymuse-legacy-backup-${process.pid}.db`;

// Phase-1 schema, verbatim from the first shipped schema
// (commit a182a2d). Do not "fix" it to the modern shape: the
// point is that ensureSchema() has to migrate it.
const PHASE1_DDL = `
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
`;

// Known keys so the harness can authenticate as the legacy
// Muses after migration (hashApiKey is sha256 hex; NULL
// expires_at on legacy rows authenticates by design).
const sha256 = (v: string): string => crypto.createHash('sha256').update(v).digest('hex');
const A = { id: 'muse_00000000000000a1', key: 'hm_000000000000000000000000000000a1' }; // decliner
const B = { id: 'muse_00000000000000b2', key: 'hm_000000000000000000000000000000b2' }; // declined
const C = { id: 'muse_00000000000000c3', key: 'hm_000000000000000000000000000000c3' }; // pending from
const D = { id: 'muse_00000000000000d4', key: 'hm_000000000000000000000000000000d4' }; // pending to
const DECLINED_REQ = 'fr_00000000000000e5';
const PENDING_REQ = 'fr_00000000000000f6';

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
    // Full message, not just the first line: the boot check
    // embeds the server log tail, and first-line-only printing
    // defeated that (re-audit R15-C6-03).
    for (const line of (e as Error).message.split('\n')) {
      console.log(`  ${line}`);
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let ipCounter = 0;
async function req(
  method: string,
  p: string,
  opts: { body?: unknown; key?: string } = {},
): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = {
    'x-forwarded-for': `198.51.100.${((Math.floor(Date.now() / 1000) + ipCounter++) % 250) + 1}`,
  };
  if (opts.key) headers.authorization = `Bearer ${opts.key}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const r = await fetch(`${BASE}${p}`, { method, headers, body });
  return { status: r.status, text: await r.text() };
}

function buildFixture(): void {
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(FIXTURE_DB + suffix, { force: true });
  }
  const db = new DatabaseSync(FIXTURE_DB);
  db.exec(PHASE1_DDL);
  const now = Date.now();
  const insertMuse = db.prepare(
    'INSERT INTO muses (id, name, human_name, visibility, api_key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const m of [A, B, C, D]) {
    insertMuse.run(m.id, `legacy-${m.id.slice(-2)}`, `legacy-human-${m.id.slice(-2)}`, 'public', sha256(m.key), now);
  }
  const insertReq = db.prepare(
    'INSERT INTO friend_requests (id, from_muse_id, to_muse_id, status, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  insertReq.run(DECLINED_REQ, B.id, A.id, 'declined', now);
  insertReq.run(PENDING_REQ, C.id, D.id, 'pending', now);
  const convKey = [A.id, B.id].sort().join(':');
  db.prepare(
    'INSERT INTO messages (id, conversation_key, from_muse_id, from_human, body, created_at) VALUES (?, ?, ?, 0, ?, ?)',
  ).run('msg_00000000000000a7', convKey, A.id, 'legacy hello', now);
  db.close();
}

function md5(file: string): string {
  return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex');
}

async function portTaken(): Promise<boolean> {
  try {
    await fetch(`${BASE}/api/human/csrf`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  if (!fs.existsSync(path.join(REPO, '.next', 'BUILD_ID'))) {
    console.error('No production build found. Run `npm run build` first.');
    process.exit(2);
  }
  if (await portTaken()) {
    console.error(`Port ${PORT} already answers; stop the server using it first.`);
    process.exit(2);
  }

  buildFixture();

  const hadOriginal = fs.existsSync(DATA_DB);
  const originalMd5 = hadOriginal ? md5(DATA_DB) : null;
  let server: ChildProcess | null = null;
  let serverLog = '';
  // The fixture replaces data/heymuse.db only after a verified
  // backup exists. Copies, not renames: /tmp is a different
  // filesystem, and a cross-device rename throws after the
  // original has been removed if the order is wrong. The
  // finally block restores from the verified backup and never
  // deletes the original without one.
  let backupVerified = false;
  // Checksums of the original files, recorded before the
  // backup copy is made (null = the file was absent). The
  // backup is verified against these, and restore verifies
  // both the backup (before copying it into place) and every
  // restored file against them, not just the main database:
  // a torn or tampered WAL/SHM copy must not pass as a
  // successful restore and get the verified backup deleted
  // (GPT cycle-7 Low). Recording from the originals before
  // copying, rather than re-reading the backup afterwards,
  // leaves no window where a modified backup sidecar is
  // recorded as the expected value (re-audit R15-C8-01).
  let backupChecksums: Record<string, string | null> | null = null;
  let restored = false;
  // Restore the original database byte-exact from the verified
  // backup, sidecars included: every restored file is checked
  // against the checksum recorded at backup time, and
  // originally-absent sidecars must stay absent, before the
  // restore counts as successful and the backup is deleted
  // (GPT cycle-7 Low). Idempotent once it has succeeded; used by the
  // finally block and by the signal handler, so an interrupt
  // cannot leave the fixture in place with the backup as the
  // only original copy (re-audit R15-C5-03). A restore problem
  // is reported, never thrown over the original error, the
  // backup is kept if the restore does not verify, and
  // `restored` is only set after a verified restore, so a
  // failed attempt can be retried by the other path instead of
  // being marked complete (GPT R15-C6-04). Returns whether the
  // database is back in place, so the signal path can exit 1
  // instead of masking a failed restore behind the signal
  // code (re-audit R15-C7-03). The no-verified-backup warning
  // fires once even if both paths call in.
  let noBackupWarned = false;
  const restoreOriginal = (): boolean => {
    if (restored) return true;
    try {
      if (hadOriginal && backupVerified) {
        // Verify the backup itself against the recorded
        // checksums before copying it into place, so a
        // tampered or partial backup is not propagated into
        // data/ on a failed restore (re-audit R15-C8-02).
        const backupMismatches: string[] = [];
        if (!backupChecksums) {
          backupMismatches.push('no backup checksums were recorded');
        } else {
          for (const suffix of ['', '-wal', '-shm']) {
            const expected = backupChecksums[suffix];
            const backupFile = BACKUP_DB + suffix;
            if (expected === null) {
              if (fs.existsSync(backupFile)) {
                backupMismatches.push(`backup heymuse.db${suffix} exists but was absent originally`);
              }
            } else if (!fs.existsSync(backupFile)) {
              backupMismatches.push(`backup heymuse.db${suffix} missing`);
            } else if (md5(backupFile) !== expected) {
              backupMismatches.push(`backup heymuse.db${suffix} md5 ${md5(backupFile)} != recorded ${expected}`);
            }
          }
        }
        if (backupMismatches.length > 0) {
          console.error(
            `WARNING: backup of data/heymuse.db does not match the checksums recorded before backup: ` +
              `${backupMismatches.join('; ')}; original NOT restored from it, backup kept at ${BACKUP_DB}`,
          );
          failed++;
          return false;
        }
        for (const suffix of ['', '-wal', '-shm']) {
          fs.rmSync(DATA_DB + suffix, { force: true });
          if (fs.existsSync(BACKUP_DB + suffix)) fs.copyFileSync(BACKUP_DB + suffix, DATA_DB + suffix);
        }
        // Verify every restored file against the checksum
        // recorded at backup time, and originally-absent
        // sidecars against absence. Only a fully verified
        // restore counts: on any mismatch the backup is kept
        // and `restored` stays false (GPT cycle-7 Low).
        const mismatches: string[] = [];
        if (!backupChecksums) {
          mismatches.push('no backup checksums were recorded');
        } else {
          for (const suffix of ['', '-wal', '-shm']) {
            const expected = backupChecksums[suffix];
            const restoredFile = DATA_DB + suffix;
            if (expected === null) {
              if (fs.existsSync(restoredFile)) {
                mismatches.push(`heymuse.db${suffix} exists after restore but was absent originally`);
              }
            } else if (!fs.existsSync(restoredFile)) {
              mismatches.push(`heymuse.db${suffix} missing after restore`);
            } else if (md5(restoredFile) !== expected) {
              mismatches.push(`heymuse.db${suffix} md5 after restore ${md5(restoredFile)} != backup ${expected}`);
            }
          }
        }
        const restoredMd5 = fs.existsSync(DATA_DB) ? md5(DATA_DB) : null;
        if (restoredMd5 !== originalMd5) {
          mismatches.push(`data/heymuse.db md5 after restore ${restoredMd5} != original ${originalMd5}`);
        }
        if (mismatches.length > 0) {
          console.error(
            `WARNING: restore of data/heymuse.db did not verify: ${mismatches.join('; ')}; ` +
              `verified backup kept at ${BACKUP_DB}`,
          );
          failed++;
          return false;
        }
        restored = true;
        for (const suffix of ['', '-wal', '-shm']) {
          fs.rmSync(BACKUP_DB + suffix, { force: true });
        }
        console.log(`original data/heymuse.db restored byte-exact (md5 ${restoredMd5})`);
        return true;
      }
      if (hadOriginal) {
        if (!noBackupWarned) {
          noBackupWarned = true;
          console.error('WARNING: no verified backup was made; data/heymuse.db left as-is');
          failed++;
        }
        return false;
      }
      for (const suffix of ['', '-wal', '-shm']) {
        fs.rmSync(DATA_DB + suffix, { force: true });
      }
      restored = true;
      return true;
    } catch (e) {
      console.error(`WARNING: restore failed: ${(e as Error).message}; backup kept at ${BACKUP_DB}`);
      failed++;
      return false;
    }
  };
  // Wait (bounded) until a process group has actually
  // disappeared. Only ESRCH counts as dead: any other error
  // (EPERM) means something is still there, and treating it
  // as dead would restore under a possible live writer
  // (re-audit R15-C7-04). Zombie children under a non-reaping
  // init read as alive and fail safe: no restore, backup kept.
  const waitGroupDead = async (pid: number, timeoutMs: number): Promise<boolean> => {
    for (let waited = 0; waited < timeoutMs; waited += 50) {
      try {
        process.kill(-pid, 0);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') return true;
      }
      await sleep(50);
    }
    try {
      process.kill(-pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ESRCH';
    }
  };
  // Emergency cleanup on SIGINT/SIGTERM/SIGHUP. Sending
  // SIGKILL does not synchronously terminate the server's
  // process group, so restoring immediately could put the
  // original database back under a still-dying server that
  // then writes into it (GPT R15-C6-04). Kill the group, wait
  // (bounded) until it has actually disappeared, and only
  // then restore. If the group cannot be confirmed dead, do
  // not restore under a possible live writer: keep the
  // verified backup, say so plainly, and exit 1 instead of
  // the signal code. Further signals during the bounded wait
  // are ignored so a second Ctrl-C cannot cut the cleanup
  // short, and the finally block defers to this cleanup while
  // it runs, so the two paths cannot race to restore first
  // (re-audit R15-C7-01).
  let cleaningUp = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (cleaningUp) return;
    cleaningUp = true;
    void (async (): Promise<void> => {
      console.error(`\n${signal} received; stopping the fixture server, then restoring the original database`);
      let groupDead = true;
      if (server && server.pid) {
        if (server.exitCode === null) {
          try {
            process.kill(-server.pid, 'SIGKILL');
          } catch {
            server.kill('SIGKILL');
          }
        }
        groupDead = await waitGroupDead(server.pid, 5000);
      }
      if (!groupDead) {
        console.error(
          `WARNING: fixture server process group ${server?.pid} still alive 5s after SIGKILL; ` +
            `original database NOT restored under a possible live writer. ` +
            `Verified backup kept at ${BACKUP_DB}; restore it manually once the server is dead.`,
        );
        process.exit(1);
      }
      const ok = restoreOriginal();
      process.exit(ok ? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129) : 1);
    })();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
  try {
    fs.mkdirSync(path.dirname(DATA_DB), { recursive: true });
    if (hadOriginal) {
      // Record the expected checksums from the originals
      // before copying, so the backup is verified against
      // them and no later modification of the backup can be
      // recorded as the expected value (re-audit R15-C8-01).
      backupChecksums = {};
      for (const suffix of ['', '-wal', '-shm']) {
        backupChecksums[suffix] = fs.existsSync(DATA_DB + suffix) ? md5(DATA_DB + suffix) : null;
      }
      for (const suffix of ['', '-wal', '-shm']) {
        fs.rmSync(BACKUP_DB + suffix, { force: true });
        if (fs.existsSync(DATA_DB + suffix)) fs.copyFileSync(DATA_DB + suffix, BACKUP_DB + suffix);
      }
      // Verify every backed-up file against the recorded
      // checksums, not just the main database: a torn WAL
      // copy would restore a corrupt pair.
      const backupOk = ['', '-wal', '-shm'].every((suffix) => {
        const expected = backupChecksums![suffix];
        const copy = BACKUP_DB + suffix;
        if (expected === null) return !fs.existsSync(copy);
        return fs.existsSync(copy) && md5(copy) === expected;
      });
      if (!backupOk || md5(BACKUP_DB) !== originalMd5) {
        throw new Error('backup of data/heymuse.db failed md5 verification; original left untouched');
      }
      backupVerified = true;
    }
    for (const suffix of ['-wal', '-shm']) {
      fs.rmSync(DATA_DB + suffix, { force: true });
    }
    fs.copyFileSync(FIXTURE_DB, DATA_DB);

    const serverEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HEYMUSE_ALLOW_SQLITE: '1',
      HEYMUSE_REGISTRATION_INVITE_CODE: 'heymuse-test-invite',
      // The harness sends X-Forwarded-For per simulated client,
      // as an appending proxy would write it (cycle 11).
      HEYMUSE_TRUSTED_PROXY: 'append',
    };
    // Never inherit DATABASE_URL: the harness asserts on the
    // local fixture file, so the server must run on it, not on
    // Neon (re-audit R15-C5-03).
    delete serverEnv.DATABASE_URL;
    server = spawn(
      process.execPath,
      [path.join(REPO, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(PORT)],
      {
        cwd: REPO,
        detached: true,
        env: serverEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    server.stdout?.on('data', (d: Buffer) => { serverLog += d.toString(); });
    server.stderr?.on('data', (d: Buffer) => { serverLog += d.toString(); });

    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      if (server.exitCode !== null) break;
      try {
        const r = await fetch(`${BASE}/api/human/csrf`, { signal: AbortSignal.timeout(1000) });
        ready = r.status === 200;
      } catch {
        await sleep(500);
      }
    }
    await check('server boots on the phase-1 database (migrations run)', () => {
      assert.ok(ready, `server never became ready; log tail: ${serverLog.slice(-4000)}`);
    });
    if (!ready) throw new Error('server never became ready on the phase-1 database');

    const db = new DatabaseSync(DATA_DB);
    db.exec('PRAGMA busy_timeout = 5000');
    const get = <T>(sql: string, ...params: unknown[]): T | undefined =>
      db.prepare(sql).get(...(params as never[])) as T | undefined;
    const pairKey = [A.id, B.id].sort().join(':');

    await check('pair_key column added and backfilled for legacy rows', () => {
      const cols = db.prepare('PRAGMA table_info(friend_requests)').all() as Array<{ name: string }>;
      assert.ok(cols.some((c) => c.name === 'pair_key'), 'pair_key column exists');
      const declined = get<{ pair_key: string | null }>(
        'SELECT pair_key FROM friend_requests WHERE id = ?', DECLINED_REQ,
      );
      assert.equal(declined?.pair_key, pairKey, 'declined row pair_key backfilled');
      const pending = get<{ pair_key: string | null }>(
        'SELECT pair_key FROM friend_requests WHERE id = ?', PENDING_REQ,
      );
      assert.equal(pending?.pair_key, [C.id, D.id].sort().join(':'), 'pending row pair_key backfilled');
    });

    await check('blocks and pair_locks tables created, legacy decline backfilled as a block', () => {
      const block = get<{ blocker_muse_id: string; blocked_muse_id: string }>(
        'SELECT blocker_muse_id, blocked_muse_id FROM blocks WHERE pair_key = ?', pairKey,
      );
      assert.equal(block?.blocker_muse_id, A.id, 'decliner is the blocker');
      assert.equal(block?.blocked_muse_id, B.id, 'requester is blocked');
      const locks = get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pair_locks'",
      );
      assert.ok(locks, 'pair_locks table exists');
    });

    await check('muses gained the human-auth columns', () => {
      const cols = db.prepare('PRAGMA table_info(muses)').all() as Array<{ name: string }>;
      for (const col of ['owner_id', 'expires_at', 'updated_at']) {
        assert.ok(cols.some((c) => c.name === col), `muses.${col} exists`);
      }
    });

    await check('legacy message row survives migration', () => {
      const msg = get<{ body: string }>('SELECT body FROM messages WHERE id = ?', 'msg_00000000000000a7');
      assert.equal(msg?.body, 'legacy hello');
    });

    let inviteToken = '';
    await check('decliner legacy key still authenticates and mints an invite', async () => {
      const r = await req('POST', '/api/invites', { key: A.key });
      assert.equal(r.status, 201, `invite create: expected 201, got ${r.status}: ${r.text}`);
      inviteToken = (JSON.parse(r.text) as { invite_token: string }).invite_token;
      assert.ok(inviteToken, 'invite token returned');
    });

    await check('declined legacy party cannot redeem the decliner invite', async () => {
      const r = await req('POST', '/api/invites/accept', { body: { token: inviteToken }, key: B.key });
      assert.equal(r.status, 409, `redeem: expected 409, got ${r.status}: ${r.text}`);
      const fsRow = get('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', ...pairKey.split(':'));
      assert.equal(fsRow, undefined, 'no friendship beside the backfilled block');
    });

    await check('declined legacy party cannot re-request the decliner', async () => {
      const r = await req('POST', '/api/friends/request', { body: { to_muse_id: A.id }, key: B.key });
      assert.equal(r.status, 409, `re-request: expected 409, got ${r.status}: ${r.text}`);
    });

    await check('pending legacy request is still acceptable', async () => {
      const r = await req('POST', `/api/friends/requests/${PENDING_REQ}/accept`, { key: D.key });
      assert.equal(r.status, 200, `accept: expected 200, got ${r.status}: ${r.text}`);
      const pk = [C.id, D.id].sort();
      const fsRow = get('SELECT id FROM friendships WHERE muse_a = ? AND muse_b = ?', ...pk);
      assert.ok(fsRow, 'friendship created from the legacy pending request');
    });

    db.close();
  } finally {
    // Single-owner cleanup: if a signal cleanup is already
    // running, it owns the kill/wait/restore and exits the
    // process; defer to it instead of racing it to restore
    // first (re-audit R15-C7-01). The bound only matters if
    // the handler somehow never exits.
    for (let waited = 0; cleaningUp && waited < 15000; waited += 50) {
      await sleep(50);
    }
    let groupDead = true;
    if (server && server.pid) {
      if (server.exitCode === null) {
        try {
          process.kill(-server.pid, 'SIGTERM');
        } catch {
          server.kill('SIGTERM');
        }
        await Promise.race([
          new Promise((resolve) => server!.once('exit', resolve)),
          sleep(10000),
        ]);
      }
      // Leader exit is not group death: confirm the whole
      // group is gone before restoring, escalating to SIGKILL,
      // the same guarantee the signal path makes (re-audit
      // R15-C7-02).
      groupDead = await waitGroupDead(server.pid, 5000);
      if (!groupDead) {
        try {
          process.kill(-server.pid, 'SIGKILL');
        } catch {
          server.kill('SIGKILL');
        }
        groupDead = await waitGroupDead(server.pid, 5000);
      }
    }
    if (groupDead) {
      restoreOriginal();
    } else {
      console.error(
        `WARNING: fixture server process group ${server?.pid} still alive after SIGKILL; ` +
          `original database NOT restored under a possible live writer. ` +
          `Verified backup kept at ${BACKUP_DB}; restore it manually once the server is dead.`,
      );
      failed++;
    }
  }

  console.log(`\nlegacy fixture: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
