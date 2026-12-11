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
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const { ensureSchema } = await import('./lib/db');
  await ensureSchema();
}
