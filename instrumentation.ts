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
import { writeSync } from 'node:fs';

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

export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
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
  try {
    const { ensureSchema } = await import('./lib/db');
    await ensureSchema();
  } catch (err) {
    fatal(
      'HEYMUSE: startup schema/migration pass failed; exiting instead of serving 500s. ' +
        'Fix the database connection or schema and restart.',
      err,
    );
  }
}
