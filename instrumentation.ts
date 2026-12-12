// Next.js server startup hook: apply the schema (and migrations) once,
// before any request is served.
//
// R15: migrations used to run lazily on the first request of every
// route handler (await ensureSchema() at the top of each handler).
// That made the first request pay for the migration, and a migration
// failure surfaced as a user-facing 500 instead of failing the
// deploy. The schema now applies here, at startup; route handlers
// and pages no longer call ensureSchema(). The build phase is
// skipped: `next build` must not touch the database (all pages are
// force-dynamic, so nothing is prerendered from the DB).
//
// R15 cycle 2: production without DATABASE_URL exits the process.
// Cycle 1 threw from ensureSchema() and claimed the port never
// listens; in fact Next kept the process up, the port listened,
// and / and csrf answered 500. A misconfigured production deploy
// must die loudly so the platform restarts/alerts instead of
// serving 500s. The condition mirrors the backstop throw in
// lib/db.ts ensureSchema().
//
// R15 cycle 11 (Claude cycle-10 review, Medium): the same applies
// to every startup-pass failure, not just the missing-DATABASE_URL
// case. A broken database left a live process serving 500s, which
// a platform health check can mistake for a running instance. Any
// failure in the dynamic import or ensureSchema() now logs and
// exits 1, so the platform restarts or reports the instance. The
// build phase and non-Node runtimes above stay no-ops by design.
//
// R15 cycle 14 (Claude cycle-13 C13-1): the backfill
// advisory-lock wait can now take up to 15s (lib/db.ts), so
// the deadline below must cover that queue plus one backfill
// pass, with headroom for the bounded retry re-queueing
// after a timed-out wait. The 30s default stands (slowest
// fixed start Claude measured was about 14s at 16
// concurrent); a large database or many simultaneous starts
// should raise HEYMUSE_STARTUP_TIMEOUT_MS well above
// queue-plus-pass rather than have ordinary cold starts exit
// at the deadline and retry through the platform.
//
// R15 cycle 12 (Claude cycle-11 N-4/N-5): two more startup
// guards. (N-4) Production refuses to start unless
// HEYMUSE_TRUSTED_PROXY declares how the fronting proxy writes
// X-Forwarded-For (append / overwrite / none). Undeclared, every
// client shared one 'unknown' per-IP bucket, so five bad logins
// locked out every human for 15 minutes and the register cap was
// one global budget, discovered only from a log warning after
// deploy. An explicit 'none' keeps a legitimate direct
// single-instance deploy possible: the operator states they
// accept the shared bucket and its lockout, and startup logs
// that acceptance. (N-5) The import plus schema pass runs
// against a deadline (HEYMUSE_STARTUP_TIMEOUT_MS, default
// 30s): a hung database used to leave a listening, unresponsive
// process a health check could mistake for a running instance;
// now it exits 1 through the same fatal path.
import { writeSync } from 'node:fs';
import { trustedProxyDeclaration } from './lib/trusted-proxy';

// console.error to a pipe is asynchronous and process.exit can
// truncate it; write the fatal line synchronously so the one
// diagnostic survives container log capture (cycle-11 re-audit).
function fatal(message: string, err?: unknown): never {
  try {
    writeSync(2, `${message}\n`);
    if (err !== undefined) {
      writeSync(2, `${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    }
  } catch {
    // stderr itself is broken; exit code still carries the signal.
  }
  process.exit(1);
}

function startupTimeoutMs(): number {
  const raw = Number(process.env.HEYMUSE_STARTUP_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 30000;
  // Clamp to the largest delay setTimeout accepts: above
  // 2^31-1 Node clamps to 1ms, which would fatal-exit a
  // start the operator meant to give more time (cycle-12
  // re-audit L-4).
  return Math.min(Math.floor(raw), 2147483647);
}

export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  if (process.env.NODE_ENV === 'production') {
    const declaration = trustedProxyDeclaration();
    if (declaration === 'invalid') {
      fatal(
        'HEYMUSE: production requires HEYMUSE_TRUSTED_PROXY to declare ' +
          'how the fronting proxy writes X-Forwarded-For: append (proxy ' +
          'appends its observed peer; last entry trusted), overwrite ' +
          '(proxy strips/overwrites client-supplied X-Forwarded-For; ' +
          'first entry trusted), or none (no proxy; every client shares ' +
          'one per-IP rate-limit bucket, so five failed logins lock out ' +
          'every human for 15 minutes). Unset and other values, ' +
          'including the old legacy 1, are invalid. See the README ' +
          'deployment checklist.',
      );
    }
    if (declaration === 'none') {
      console.warn(
        '[heymuse-startup] HEYMUSE_TRUSTED_PROXY=none: no fronting ' +
          'proxy declared, so X-Forwarded-For is ignored and every ' +
          'client shares one per-IP rate-limit bucket. Five failed ' +
          'logins lock out every human for 15 minutes and the ' +
          'register cap is one global budget. This is the accepted ' +
          'cost of a direct single-instance deploy; declare append ' +
          'or overwrite behind a proxy instead.',
      );
    }
  }
  if (
    process.env.NODE_ENV === 'production' &&
    !process.env.DATABASE_URL &&
    process.env.HEYMUSE_ALLOW_SQLITE !== '1'
  ) {
    fatal(
      'HEYMUSE: production requires DATABASE_URL (Neon Postgres); SQLite is dev-only. ' +
        'Set HEYMUSE_ALLOW_SQLITE=1 only for local verification.',
    );
  }
  const timeoutMs = startupTimeoutMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        const { ensureSchema } = await import('./lib/db');
        await ensureSchema();
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `startup schema/migration pass did not finish within ${timeoutMs}ms ` +
                  '(HEYMUSE_STARTUP_TIMEOUT_MS); the database connection is ' +
                  'hung or unreachable',
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  } catch (err) {
    fatal(
      'HEYMUSE: startup schema/migration pass failed; exiting instead of serving 500s. ' +
        'Fix the database connection or schema and restart.',
      err,
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
