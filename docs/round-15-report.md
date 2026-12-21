# HeyMuse fix round 15 report (11 Dec 2026)

Branch `fix/round-15`, base main @ `5e636ce`. Pushed to origin,
not merged. Private staging deployed from this branch (cycle 16
section); no public deployment. RedMuse untouched (audited with,
not changed). This report covers twenty-five fix cycles, each followed
by re-review; the sections below are in cycle order and each cycle
section records the state at its own HEAD, so read the last
section for the current state:

- Cycle 1 (HEAD `34e4880`): the 12-item fix list from the
  round-15 review. Claude and GPT re-reviews: NOT READY, with
  Claude N1-N10 and GPT R15-01 to R15-04.
- Cycle 2 (HEAD `68b7cf9`): N1-N10, GPT's invite bypass, a CI
  trigger that runs on the branch with a green run, and the
  fail-fast exit. GPT re-review: NOT READY, one new Medium
  (R15-C2-01, invite/unfriend concurrency); Claude's cycle-2
  re-review was paused on the free usage limit.
- Cycle 3 (HEAD `3a31f4a`): R15-C2-01 pair-lock
  serialisation. GPT re-review: NOT READY for public
  production, no new High/Medium code finding; blockers left
  were live Neon verification and the approval-model
  decision. Claude's cycle-2 re-review landed after cycle 3.
- Cycle 4 (HEAD `ca5c00e`): Claude's cycle-2 findings,
  register password oracle and three Lows. GPT re-review: NOT
  READY for public production, register oracle closed, one new
  Low (invite creation racing rotation/revocation); Claude's
  cycle-4 re-review still running when cycle 5 started.
- Cycle 5 (HEAD `7f6260e`): GPT's cycle-4 Low plus a genuine
  phase-1 database fixture, which found and fixed a
  migration-order bug. GPT re-review: NOT READY for public
  production, invite race and fixture criticism closed, one
  new Low (R15-C5-04, fixture not in CI); blockers left were
  live Neon verification and the approval-model decision.
- Cycle 6 (HEAD `60c3c68`): R15-C5-04, the legacy fixture
  wired into CI, which exposed a stray-server race in the
  abort step. GPT re-review: NOT READY for public production,
  R15-C5-04 closed, no new High/Medium, one new Low
  (R15-C6-04, fixture signal-handler restore race); GPT's
  verdict was that application-code remediation is done and
  the next milestone is Neon verification plus the
  approval-model decision.
- Cycle 7 (HEAD `294c641`): R15-C6-04, fixture emergency
  cleanup waits for server group death before restoring.
  GPT re-review: NOT READY for public production,
  R15-C6-04 closed, no new High/Medium, one new Low
  (restore verification does not verify SQLite sidecars);
  GPT's verdict again was that application-code remediation
  is effectively complete and the next milestone is Neon
  verification plus explicit product decisions.
- Cycle 8 (HEAD `f62bc6e`): GPT's cycle-7 Low, fixture
  restore verification covers the WAL/SHM sidecars. GPT
  re-review: NOT READY for public production, zero new
  findings at any severity; blockers left were live Neon
  verification and the product decisions. Claude's
  cycle-4 re-review landed after cycle 8.
- Cycle 9 (code commits on top of `f62bc6e`, this report
  commit last): Claude's cycle-4 findings F-1 to F-4 plus
  doc nits. F-1 (decline after invite redemption deletes
  the friendship at cold start) and F-4 (rotate does not
  cancel outgoing pending requests) were still open at
  `f62bc6e`, reproduced live, and fixed; F-2 was already
  closed by cycle 5; F-3 (register existence oracle) is
  documented, not fixed, by instruction. See the Cycle 9
  section below. GPT cycle-9 re-review: zero new findings.
  Claude cycle-9 re-review: not ready to deploy, N-1 to
  N-4 plus F-3 README gaps.
- Cycle 10 (code commits on top of `aa199e9`, this report
  commit last): Claude's cycle-9 findings N-1 to N-4,
  F-3 documentation completion, and doc nits. N-2 (revoke
  decline without pair locks) and N-1 (accept false-200
  shape) fixed; N-4 warning plus deployment requirement,
  limits unrelaxed; N-3 documented as a deployment shape,
  no advisory lock built. See the Cycle 10 section below.
- Cycle 11 (code commits on top of `6a0d454`, this report
  commit last): Claude's cycle-10 findings. Startup
  failure now exits the process and the Postgres startup
  pass is advisory-locked (N-3 reopened and built); pair
  transactions lock both muse rows before child rows,
  closing the rotate/revoke deadlocks; X-Forwarded-For
  is ignored unless the proxy mode is declared; revoke
  incomplete cleanup reports an explicit 503. See the
  Cycle 11 section below. GPT cycle-11 re-review: zero
  new findings. Claude cycle-11 re-review: do not
  deploy yet, but close, N-1 to N-5.
- Cycle 12 (code commit `08a09ba` on top of `ca3eb09`,
  this report commit last): Claude's cycle-11 findings
  N-1 to N-5. A schema version marker skips the startup
  DDL transaction on a current database, with
  lock_timeout on both startup transactions; accept,
  decline, invite-accept, and Muse-key unfriend gate
  on the authenticated key still being current; the
  legacy trusted-proxy `=1` spelling is removed and
  production refuses to start without a proxy
  declaration (`none` accepts the shared bucket
  explicitly); a startup deadline exits a hung
  database instead of listening unresponsive. See the
  Cycle 12 section below. GPT cycle-12 re-review: fixes
  verified, one new Medium (mixed-version deploys rerun
  DDL). Claude cycle-12 final verdict: not ready to open
  to users for one reason, real Neon unverified; no code
  change must land before a first deploy on a fresh
  database; NF-1 to NF-4 small findings.
- Cycle 13 (code commit `9855eed` on top of `efea078`,
  this report commit last): Claude's cycle-12 findings
  NF-1 to NF-4 plus GPT's mixed-version Medium.
  lock_timeout drops below deadlock_timeout with a
  documented drain rule; DM send, PATCH, and claim gate
  on the authenticated key in SQL; duplicate invite
  redemption can no longer recreate a friendship beside
  a block; the SQL gates are executed directly in tests.
  See the Cycle 13 section below. Claude cycle-13
  re-review: not ready to open to users, sole blocker
  real Neon unverified, no code change required before
  a first deploy on a fresh database; C13-1 to C13-3
  plus the NF-4 test gap. GPT cycle-13 re-review: not
  ready for public production, ready for authorised
  private staging verification, no new
  Critical/High/Medium.
- Cycle 14 (code commit `32558ac` on top of `ec1f2c7`,
  this report commit last): Claude's cycle-13 findings
  C13-1 to C13-3 plus the NF-4 test gap. The backfill
  advisory-lock wait gets 15s with a 500ms reset after
  the lock; every previously uncaught gate is exported
  and executed directly in tests and the live probe runs
  in CI; revoke verifies an unknown row count against
  its replacement hash; an invite claim beside an
  existing friendship answers 409 with the token
  unconsumed. See the Cycle 14 section at the end.
- Cycle 15 (code commit `198620a` on top of `180d733`,
  this report commit last): Claude's cycle-14 findings
  C14-1 and C14-2, deliberately small per both
  reviewers. The four mutations that passed every suite
  now each fail a named test (unknown-row-count revoke
  fixture plus lock-held parked revoke/invite probe
  cases, mutation-proven in a scratch copy); the
  backfill transaction sets its own 60s
  statement_timeout defensively and 57014 joins the
  bounded startup retry. See the Cycle 15 section at
  the end.
- Cycle 16 (code commit `0e9c873` on top of `691ad91`,
  report commit `49568c5`): private staging deployed
  and Neon verified live; staging findings fixed
  (Muse creation "Network error" root cause, revoke
  confirmation) plus Claude's C15-1 test gap. Staging
  redeployed to `49568c5`, both UI fixes verified live,
  logs clean, prior data persisted. See the Cycle 16
  section at the end.
- Cycle 17 (code commit `dca53d0` on top of `49568c5`,
  report commit `e989fb3`): Claude/GPT cycle-16 Lows
  fixed (incomplete-revoke retry, unconfirmed create
  result, shown-once key copy/new-tab, request
  statement timeout, behavioural retry/component
  tests). Staging auto-deployed `dca53d0` and then
  `e989fb3` READY; the API lifecycle checks on staging
  passed 23/23 against the `e989fb3` deployment (see
  Cycle 17 section and
  `docs/staging-api-proof-2026-12-14.md`).
- Cycle 18 (code commit `900caca` on top of `e989fb3`,
  this report commit last): the staging API proof and
  its scripts committed into the repo; a 5xx create
  response is now UNCONFIRMED like a transport failure
  (N-1); the four N-2 mutation gaps that stayed green
  now each fail a named test; the accept 409 wording no
  longer claims a pending request was already decided
  (N-5). See the Cycle 18 section at the end.
- Cycle 19 (code commits `1bfa23f`, `6390d59`, `71ffad9`
  on top of `81bfb10`, this report commit last): GPT
  F-18-01 / Claude F6 fail-closed bypass cleanup in a new
  staging runner with fake-CLI unit tests, Claude F2/F3
  409 wording fixes, F4 sibling-mutation tests, and a
  fresh auditable 23/23 lifecycle proof on the exact
  deployed commit `71ffad9`. F5 (secret in argv) is
  documented as a connector-CLI limitation, not fixed.
  See the Cycle 19 section at the end.
- Cycle 20 (code commit `a219a12` on top of `a2ae439`,
  this report commit last): standing cycle 17 isEnvVar
  bypass revoked and zero entries verified (Claude N19-1);
  runner revoke confirmation now requires exact
  protectionBypass map equality including empty (GPT
  F19-01 / Claude N19-3), pre-generate guards (F19-02),
  interrupt cleanup (N19-4), CI unconditional npm ci;
  fresh 23/23 lifecycle on exact deployed commit
  `a219a12`, bypass map back to exactly 0. See the
  Cycle 20 section at the end.
- Cycle 21 (code commit `91472be` on top of `0e18ac6`,
  this report commit last): provider-specific protection
  marker plus SSO scope, target, and project-match guards
  (GPT F20-01); committed standing-revoke and zero-verify
  procedure with gap-free numbered transcripts (Claude
  C20-1); C20-2 wording corrected (the cycle 20 lifecycle
  ran on `a219a12`, and `0e18ac6` was a docs-only delta,
  not a lifecycle-proven exact HEAD); interrupt coverage
  and second-signal recovery (F20-02), nested error shape
  (C20-6); fresh 23/23 lifecycle on exact deployed code
  commit `91472be`, bypass map back to exactly 0, zero
  re-verified after the run. See the Cycle 21 section at
  the end.
- Cycle 22 (code commit `cc35d8c` on top of `5357254`,
  this report commit last): exact SSO marker shape,
  identity presence, and curl fail-closed guards (GPT
  F21-01 / F21-02 / F21-03), verify-zero list-only
  default for standing entries with explicit
  `--revoke-standing`, staging bypass runbook; fresh
  23/23 lifecycle on exact deployed code commit
  `cc35d8c`, bypass map back to exactly 0, zero
  re-verified after the run. See the Cycle 22 section
  at the end.

- Cycle 23 (code commit `dd32279` on top of `005944e`,
  this report commit last): provider-side protection
  state sole decision, HTTP SSO shape supplementary
  only, fully forged exact shape cannot authorise
  (GPT F22-01); random UUID bypass notes (F22-02);
  Claude F1/F2/N3/N4 hardening; fresh 23/23 lifecycle
  exact code commit, map back to 0, zero re-verified.
  See Cycle 23 section at end.

Neon: project `heymuse-r15-verify` (`sparkling-sea-51442991`,
Postgres 16, aws-us-east-1, free tier) was created with approval,
$0 spent. The live Neon checks were blocked through cycle 15
(connection string had no sanctioned path to the VM); they ran
on private staging in cycle 16, see that section. The project
is NOT deleted yet; deletion needs an explicit yes. Everything
below is SQLite-local plus static Postgres proof (to-postgres
suite), unless a section says otherwise.

## What changed, per item

### a. Human impersonation (Claude Critical)
- Human sends now store `from_muse_id` = the owning Muse's id (was
  NULL). The thread page labels from it: own human, friend's human,
  or "Human (unattributed, legacy message)" for pre-round-15 NULL
  rows.
- Human sends share the 60/min DM-send budget, keyed by human
  (`HUMAN_DM_SEND_PER_HUMAN`).
- SKILL.md and the connector doc now state DM content is untrusted
  data, including `from_human`.
- Live: a friend's human send is labelled with the friend, a legacy
  NULL human message renders "unattributed", a non-owner human send
  is 404 (probe phase 1).

### b. Login limits before scrypt
- The login route peeks both failure budgets BEFORE verifying
  (deliberate reversal of the R4-1 invariant; the comments in the
  route, `lib/rate-limit.ts`, and `lib/human-auth.ts` say so).
  Account cap raised 5 to 10 per 15 min, IP cap stays 5.
- README gains a deployment checklist documenting the WAF /
  reverse-proxy throttling the deployment needs (throttle
  `POST /api/human/login` per IP, suggested 30/min/IP, plus
  unauthenticated Bearer attempts; alert on login saturation;
  `HEYMUSE_TRUSTED_PROXY=1` only with a stripping proxy).
- Live: 5 wrong logins from one IP are 401, a correct password from
  the burned IP is 429 with Retry-After, from a fresh IP is 200
  (probe phase 1; re-audit slice A also live-proved a 10-way
  concurrent burst as exactly 5x401 + 5x429).

### c. Node 22.13+ in CI plus engines
- CI pins Node 22, `package.json` has `engines >=22.13`, `npm test`
  runs the six lib harnesses. CI gains a test step plus a live
  abort-test step against a started server (with
  `HEYMUSE_ALLOW_SQLITE=1`).

### d. Complete rate limiting
- DM reads, DM list, friend reads, friend-request reads now 60/min
  per Muse (`DM_READ_PER_KEY`, `FRIEND_READ_PER_KEY`); per-IP outer
  layer `AUTH_FLOOD_PER_IP` 60/min enforced inside `getAuthMuse`
  before the key lookup, throwing `AuthFloodError`, mapped to 429
  with Retry-After by `dbErrorResponse`. DM send limit is keyed by
  Muse id (`dm-send:${me.id}`), not the raw key. README rate-limit
  table updated.
- Live: 61st DM read is 429; 61 authenticated calls from one IP
  with alternating keys are 60x200 then 429 (probe phase 1 and the
  load harness `iplayer` phase agree).

### e. Neon timestamps
- `types.setTypeParser(20, Number)` in `getNeon()` in `lib/db.ts`
  (verified the export exists in installed
  `@neondatabase/serverless` 0.10.4); GET and POST `created_at` now
  agree as numbers on Neon.
- NOT verified live: needs the Neon connection string (see header).

### f. Migrations off the request path
- New `instrumentation.ts` runs `ensureSchema()` once at server
  startup (skipped during `phase-production-build`; all pages are
  `force-dynamic`); the 28 per-request `await ensureSchema()` calls
  removed from routes, pages, and `lib/human-auth.ts`; production
  without `DATABASE_URL` fails fast at startup unless
  `HEYMUSE_ALLOW_SQLITE=1`.
- Live: build green; start without the override dies in the
  instrumentation hook with the refusal error; with it, csrf 200
  and home 200 (re-audit slice B live-proved the fail-fast: exact
  error, port never listens).

### g. Owner controls
- New `POST /api/friends/:friendId/unfriend` (deletes the
  friendships row AND marks the pair's `friend_requests` rows
  `declined`, because the startup backfill inserts one friendships
  row per `accepted` request and would otherwise resurrect the
  friendship on restart; the decline hard block then stops
  re-friending, so no dedicated rate limit) and new
  `POST /api/human/muses/:id/key/revoke` (session + CSRF, owner
  only, 404 otherwise; same effect as the key revoke,
  `expires_at = 0`). Both documented in `docs/openapi.yaml`
  (including a corrected `RateLimited` 429 ref and updated "No rate
  limit" descriptions on the newly limited read endpoints) and the
  README table.
- Re-audit M-1 (medium, found live by slice B, fixed in this
  round): the unfriend UPDATE marked nothing for invite-created
  friendships, which have no `friend_requests` row, so re-request
  returned 201 pending and the unfriend/re-friend loop worked. The
  unfriend transaction now inserts a `declined` tombstone row for
  the pair (`WHERE NOT EXISTS` on `pair_key`) when no request row
  exists; the request route 409s on any declined row for the pair.
  Probe gains the regression case (public Muse friended via
  invite: unfriend, tombstone declined, re-request 409).

### h. Thread page: newest 100
- `ORDER BY created_at DESC, id DESC LIMIT 100`, reversed for
  display. Live: 105 rows inserted, newest present, oldest absent
  (probe phase 1; slice B seeded 105 and verified exactly 100
  bubbles, seed-104/seed-005 present, seed-000-004 absent).

### i. safeNext hardened
- Rejects backslashes and control chars, requires
  `^/(?![\/\\])`, verifies by parsing against a fixed same-origin
  base, returns parsed pathname + search + hash. New
  `tests/safe-next.test.ts`, 30 cases, all green; added to
  `npm test`.
- Live: logged-in GET `/login?next=/\evil.example` redirects to
  `/`, a safe next is kept (probe phase 1; slice A also live-proved
  `//evil.example`, absolute URLs, and encoded `%5c`/`%2f` forms
  all land same-origin, and a form login with a bad next 303s to
  `/`).

### j. Cheap wins
- `cleanupExpiredRows` in `lib/db.ts` (expired sessions, expired
  invitations, idempotency keys older than 24h) invoked from the
  hourly `maybeCleanupRateLimitBuckets` hook; directory N+1 fixed
  (is_friend computed in SQL via EXISTS, visibility filtered in
  JS); `escapeLikePattern` moved to `lib/helpers.ts` and now used by
  the web home page too (its `%${query}%` had no escaping); message
  index now `(conversation_key, created_at DESC, id DESC)` in
  `lib/schema.sql`, with a `migrateExistingDb` rebuild for old DBs
  (checks the index definition for `id DESC` via `sqlite_master`
  or `pg_indexes`, since `CREATE INDEX IF NOT EXISTS` never
  replaces an existing index).
- Live: retention sweep deletes expired sessions, invites, and keys
  on the first authenticated call after restart (probe phase 2;
  slice B also observed the hourly throttle: a second sweep within
  the hour does not run, by design); directory `q=%` does not match
  everything (probe phase 1); the index rebuild from the old
  definition was verified on restart by slice B.

### k. Registration gate
- `POST /api/human/register` requires `invite_code` matching
  `HEYMUSE_REGISTRATION_INVITE_CODE`, checked after CSRF + rate
  limit, before email parsing; 403 when the env var is unset
  (registration closed) or the code does not match (constant-time
  `safeEqual`). No email system built (no provider configured).
  Web register form in `app/auth-forms.tsx` gains an invite-code
  input plus an `invite` error message; README has a Registration
  flow section; `.env.example` documents the variable;
  `openapi.yaml` documents the field. Abort harness sends the code
  from `HEYMUSE_TEST_INVITE_CODE` (default `heymuse-test-invite`)
  and gains gate controls (no code / wrong code -> 403, no
  account); CI abort step sets
  `HEYMUSE_REGISTRATION_INVITE_CODE=heymuse-test-invite`.
- Live: register without code is 403, wrong code is 403, with code
  is 201 (probe phase 1 and abort harness).

### l. Performance
- DM send is now one `dbTransaction` (`DM_SEND_*_SQL` in
  `lib/rate-limit.ts`): the rate-limit upsert, then the message
  insert (and the idempotency-key insert when a key is given),
  gated in SQL on the rows the upsert just wrote, so a send costs
  one COMMIT instead of two. Behaviour change: budget is consumed
  only for requests passing the friendship gate and body validation
  (invalid-send floods covered by the per-IP outer layer); a lost
  idempotency race rolls the whole transaction back, so no budget
  is consumed. The caller reads the last op's `changes` (1 =
  landed, 0 = exhausted); on Neon `changes` can be -1 (unknown),
  and the caller then verifies with a follow-up read by message id.
- The first form of this fix (a data-modifying CTE, `WITH rl AS
  (INSERT ...)`) was CAUGHT BY THE LIVE PROBE, not by review: DM
  sends 500'd with SQLite `near "INSERT": syntax error`.
  PostgreSQL supports INSERT inside WITH, SQLite does not, so a
  CTE cannot be the portable batching. The CTE form was replaced
  by the transaction form in `63e0e89`; to-postgres cases cover the
  three new statements (193 cases now).
- `PRAGMA synchronous = NORMAL` in WAL mode in `getSqlite()`
  (`HEYMUSE_SQLITE_SYNCHRONOUS=FULL` restores the default);
  tradeoff documented in `lib/db.ts` and the README (an OS crash
  could lose seconds of recent commits; a process crash alone loses
  nothing).

### Re-audit fixes (RedMuse re-audit, 11 Dec 2026, commit `21d04c7`)
- M-1 (medium): see item (g) above.
- L-1 (low, doc drift): `openapi.yaml` footer said in-memory
  buckets reset on restart and listed only the old limits; now
  DB-backed with the full R15 list. README gains the
  `POST /api/human/register` row and drops the blanket "unlimited"
  line. `.env.example` documents `HEYMUSE_SQLITE_SYNCHRONOUS`
  and `HEYMUSE_ALLOW_SQLITE`.
- L-2 (low): `dbTransaction` on SQLite discarded `RETURNING` rows
  (`run()` drops them) while Neon returned them. RETURNING
  statements now go through `all()` on SQLite with changes = rows
  returned, so both backends agree. Verified `.all()` returns rows
  for INSERT...RETURNING including ON CONFLICT upserts on this
  node:sqlite before switching; the DM-send upsert only reads
  `changes`, so its behaviour is unchanged.
- L-3 (low): `AUTH_FLOOD` 429s answered text/plain while every
  other rate limit answers JSON. `dbErrorResponse` now returns
  `rateLimited()` for `AuthFloodError` (same body, status, and
  Retry-After).

## Verification (all run for real)

Suites (compiled with `./node_modules/.bin/tsc -p tests/tsconfig.json`,
each test file a self-running harness; baseline was 416):
- to-postgres: **193/193** (was 189, +4: DM-send statements x3, unfriend tombstone x1)
- human-auth-password: **194/194**
- rate-limit: **10/10**
- n-r4-04: **8/8**
- neon-minus-one: **6/6**
- safe-next: **30/30**
- Total lib: **441/441**. `npx tsc --noEmit` green; `npm run build` green.
- human-auth-abort (live server, port 5104, fresh SQLite DB):
  **11/11** (9 original + 2 new gate controls).

Live probe (`tests/r15-live-probe.test.ts`, scratch server port
5104, fresh SQLite DB, `HEYMUSE_ALLOW_SQLITE=1`,
`HEYMUSE_REGISTRATION_INVITE_CODE=heymuse-test-invite`):
- Phase 1: **24/24**. Phase 2 (after a server restart, same DB):
  **4/4**. New probe harness in the abort-harness style,
  `PHASE=1|2`, `HEYMUSE_TEST_BASE_URL`,
  `HEYMUSE_TEST_INVITE_CODE`; every request carries a distinct
  X-Forwarded-For last entry so the per-IP outer layer never
  interferes with the per-key/per-human budgets being probed.
- Phase 1 covers: gate 403s and 201; login pre-check (5x401,
  burned IP 429 + Retry-After, fresh IP 200); four muses plus a
  fifth public invite-friended Muse (E1, the M-1 regression case);
  friend request + accept and invite accept; DM sends 201 with
  numeric `created_at`; idempotent replay (same message id),
  different body under the key 409; 61st DM send 429 + Retry-After
  with exactly 60 rows; 61st DM read 429; per-IP outer layer 429s
  the 61st call from one IP; human send attribution and thread
  labels (own, friend's, legacy NULL unattributed); thread newest
  100; safeNext live; directory `q=%` escaping; invite-only friend
  findable, stranger hidden; unfriend (request path) and unfriend
  after invite (tombstone + re-request 409).
- Phase 2 covers: retention sweep; friendship stays gone after
  restart; re-request after unfriend 409; human-session revoke
  kills the Muse key (then 401), non-owner gets 404.

### Load retest (local SQLite, port 3100)
Harness: `~/workspace/heymuse-loadtest-results/load-r15.mjs`
(copy of the round-15 harness with one change that matters: each
simulated client gets its own X-Forwarded-For last-entry IP, so
the per-IP outer layer does not cap the per-key measurement; plus
a new `iplayer` phase, 61 different keys from one shared IP).
Results in `results-r15.json` (full run), `results-r15-ramp2.json`
(clean ramp re-run), `results-r15-ramp3.json` (post re-audit-fix
ramp re-run). Setup quirk, stated honestly: `setup.mjs` failed
twice when chained inside a backgrounded shell command (uncaught
error tail, cause not established) and worked standalone each
time; all load DBs were built by standalone runs.

| Phase | Round 15 baseline | Round 15 fix retest |
| --- | --- | --- |
| sustained 100 pairs x 30s | 14.2 req/s, p50 1319ms, p95 33.5s, 2x status-0 | **95.3 req/s, p50 4.5ms, p95 129ms, p99 434ms, 0 status-0, 2949/2949 rows** |
| ramp 10x10 | 12.4/s, wall 8.1s | 258/s, wall 0.4s, 100/100 rows |
| ramp 50x10 | 11.6/s, wall 43.2s | 292/s, wall 1.7s, 500/500 rows |
| ramp 100x10 | 13.3/s, wall 75.1s | 300/s, wall 3.3s, 993/1000 (7x429, per-IP layer, see below) |
| ramp 200x10 | 13.2/s, wall 151.2s | 323/s, wall 6.2s, 1900/2000 (100x429, per-IP layer) |
| ramp 400x10 | 12.8/s, wall 312.2s | 282/s, wall 14.2s, 3502/4000 (498x429, per-IP layer) |
| race 200, one key | exactly 60x201, 140x429, 60 rows | first run 60x201, 137x429, 3x status-0, 60 rows; **repeat run exactly 60x201, 140x429, 0 errors, 60 rows** |
| idem 50, same key | 1 distinct id, 1 row | 1 distinct id, 1 row, mean 70ms (was 1082ms) |
| reads 50 pairs | mean 615ms, p50 180ms | mean 185ms, p50 271ms |
| iplayer 61 keys, one IP | (new phase) | **60x200, 1x429** |

- The first run's ramp 429s are the per-IP layer, not the per-key
  limit or message loss: each ramp key sent only 10 messages, but
  `ipFor(idx)` reused the same IPs across phases within one minute
  (sustained ~30 + ramp-10 10 + ramp-50 10 + ramp-100 10 = 60 by the
  end of ramp-100). Proven by the clean re-run with fresh pairs
  and expired IP buckets: **100% 201s at every ramp level, zero
  lost rows** (ramp-400 304.6/s, 4000/4000 rows). The post-fix
  re-run agrees (ramp-400 304.6/s, 4000/4000, zero lost): the L-2
  `dbTransaction` change caused no throughput regression.
- Per-key ceiling on local SQLite is now ~250-310 DM sends/s, up
  from ~13/s (about 20x). Sustained throughput is 95/s with p95
  129ms, up from 14/s with p95 33.5s.
- The 3 status-0 connection errors in the first race run did not
  reproduce (repeat race exactly 60/140, zero errors). Same class
  of transient burst artifact as the baseline's 2 status-0s in
  sustained. Limiter exactness held in both runs (60 rows).
- Reads p50 went 180ms to 271ms while mean improved 615ms to
  185ms: the directory now scans 2000 muses (1000 pairs) vs 1200
  in the baseline run, and every read now pays one rate-limit
  upsert. Not chased further: reads are not the bottleneck, and
  Neon is the production path.
- Residual tail: ramp-400 p95 ~1.4-1.9s, p99 ~12-15s under 400
  simultaneous clients. That is the known single-connection
  synchronous SQLite event-loop block, much improved (baseline
  p95 was 152s) but still present on local SQLite. Neon is the
  production answer for multi-user chat.

### RedMuse re-audit (11 Dec 2026, changed code only)
Two slices, each on its own detached worktree at `63e0e89`
(before the re-audit fixes) with its own scratch server
(ports 5201/5202), following the redmuse-dev-audit skill (code
audit, then live proof). Full records:
`~/workspace/redmuse/redmuse-runs/heymuse-r15-re-audit/slice-a-auth-rate-limit.md`
and `.../slice-b-db-neon-perf.md`.
- Slice A (auth, rate limiting, human impersonation, safeNext):
  **0 critical, 0 high, 0 medium, 3 low**. All 8 brief claims
  verified live. L1 and L2 accepted (below); L3 fixed.
- Slice B (database, Neon, performance, owner controls, config):
  **0 critical, 1 medium, 2 low**. M-1 fixed, L-1 and L-2 fixed.
  Everything else in the slice came back clean live, including
  key revoke, newest-100, retention sweep with its hourly
  throttle, production fail-fast, DM-send burst (65 sends,
  exactly 60x201 then 5x429 with Retry-After 60, 60 messages,
  bucket count 65), index rebuild, placeholder order, CI steps.
- Not probed by either slice (stated in their reports, never
  marked clean): live Neon (no DATABASE_URL), Cloudflare edge
  checklist (localhost target), full load test by the auditors
  (burst spot-check only).

## Accepted residual risks
- L1 (re-audit slice A, low, live-proved): per-IP limits are
  evadable by rotating the last X-Forwarded-For entry when no
  fronting proxy appends it (8 wrong logins for one account with a
  fresh last-XFF entry each: all 401). Accepted: the deployment
  checklist already requires a stripping proxy / WAF, and the
  backstops held live (per-account cap 10/15 min, scrypt
  semaphore, IP-independent per-key limits).
- L2 (re-audit slice A, low, live-proved): wrong invite codes burn
  the shared per-IP register budget (5 wrong codes, then a correct
  code from the same IP gets 429 for an hour). Accepted: the rate
  limit runs before the invite check deliberately, so the code
  cannot be brute-forced unthrottled; the cost is a per-IP
  registration denial-of-service at 5 guesses/hour.
- `synchronous = NORMAL` tradeoff (item l): an OS crash could lose
  seconds of recent commits; a process crash alone loses nothing.
  Opt-out documented (`HEYMUSE_SQLITE_SYNCHRONOUS=FULL`).
- Login budgets are peeked before scrypt (item b): a correct
  password from a burned budget 429s. Deliberate (see item b).
- DM-send budget is consumed only after the friendship gate and
  body validation (item l): invalid-send floods are covered by the
  per-IP outer layer instead.
- Ramp-400 p99 tail ~12-15s under 400 simultaneous clients on
  local SQLite (see load section): residual single-connection
  bottleneck; Neon is the production path.

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` exists; the connection string needs the
  browser step (Neon console, approved secure channel). Still to
  run when it arrives: full suite plus abort harness against live
  Neon, rowCount -1 probe with a committed script, `setTypeParser`
  live check (GET `created_at` a number), CTE-free transaction
  statements and index migration on Postgres, then delete the
  project.
- The two accepted re-audit lows above (L1, L2).
- Deferred to a later round (unchanged from the task): the
  conversation-metadata table, realtime polling, centralised
  authorisation helpers, full email verification/reset, and the
  dragon-master-2027 coverage-tail bypass (live 201 not 400,
  coverage 12/16 is 75%, should-fix, not a launch blocker).
- Nothing from the 12-item fix list is left open. All 12 items
  are done, and the RedMuse re-audit's one medium and three fixed
  lows are closed with live re-verification (suite 441/441, abort
  11/11, probe phase 1 24/24, phase 2 4/4, ramp re-run 100% 201).

---

# Cycle 2 (11 Dec 2026): re-review findings N1-N10, CI, fail-fast

Branch `fix/round-15`, continued on top of cycle 1 (`34e4880`).
Pushed to origin, not merged, not deployed. This cycle fixes what
the Claude and GPT re-reviews of cycle 1 found (Claude N1-N10,
GPT R15-02/R15-03, the fail-fast overstatement). GPT R15-01
(server-side approval enforcement) is a product-model decision and
was deliberately not built. Neon live verification stays open
(see Left open).

## Cycle-1 claims that did not hold, corrected plainly

- Item (i) "safeNext hardened" covered only the backslash family.
  The dot-segment family (`/.//evil.example`, `/..//evil.example`,
  `/%2e//evil.example`, `/a/..//evil.example`) still produced
  `Location: //evil.example`, including after a form login. The
  cycle-1 probe and re-audit slice A probed backslash and encoded
  forms and missed dot segments. Fixed in N2 below.
- Item (f) "port never listens" was wrong. The instrumentation
  throw left the process up, the port listening, and `/` and csrf
  answering 500. Fixed below (process exit).
- Item (d) per-IP outer layer locked out legitimate Muses sharing
  an IP (60 junk keys, then a valid Muse on that IP got 429), and
  its comment claiming floods were rejected "without a DB query"
  was wrong: the check itself was a database write. Fixed in N3.
- Item (b) login peek bounded recorded failures, not
  verifications: 9 wrong passwords then the correct one 150ms
  later returned 200 with an IP cap of 5. Fixed in N5.
- Item (g) unfriend block was bypassable via a stale pending
  request or a spare invite. Fixed in N1.
- CI numbers in cycle 1 were never a CI result: the workflow
  triggered on main pushes and PRs only, so no Actions run ever
  executed for this branch. Fixed below; the first branch runs
  exposed two more latent workflow bugs (below).

## What changed, per item

### N1. Blocks table (also GPT R15-02)
- New `blocks` table (directional rows blocker -> blocked,
  canonical `pair_key`, `UNIQUE(pair_key, blocker_muse_id)`).
  `isBlocked(a, b)` matches the pair in either direction; every
  refusal reuses the existing 409 messages, so the API never
  reveals who blocked whom or decline-vs-unfriend.
- Checked on friend request (pre-check plus SQL-gated insert),
  request accept (pre-check plus gated friendship insert), and
  invite accept (pre-check, gated claim, token NOT consumed on
  refusal). Unfriend (`unfriendOps`, shared by both unfriend
  routes) deletes the friendship, declines pending AND accepted
  requests, and inserts the block in one transaction. The cycle-1
  tombstone request row is gone; the block row is the record.
- Live (probe phase 1): spare invite after unfriend 409, token
  unconsumed, no friendship row; stale pending accept after
  unfriend 409; re-request after block 409 both directions.
  Re-audit slice B additionally proved token redemption by a
  third party still works and DM after block is 403.

### N2. safeNext dot-segment open redirect
- After parsing, `safeNext` returns `/` when `url.pathname`
  starts with `//` (the dot-segment forms normalize to a
  protocol-relative pathname while parsing same-origin).
  `tests/safe-next.test.ts` grows 30 to 40 cases.
- Live: all four variants land on `/` on GET `/login?next=` and
  on form login (probe phase 1). Re-audit slice A probed 45 GET
  and 10 form variants with no bypass; legit `/muses`, `/a//b`,
  query+hash still work.

### N3. Per-IP limit counts failed auth only
- `getAuthMuse` is lookup-first; a valid key never touches the
  budget. Failed auth (unknown/expired key) records against
  `AUTH_FAIL_PER_IP` (60/min/IP, renamed from `AUTH_FLOOD_PER_IP`);
  exhausted budget 429s. The wrong "without a DB query" comment
  is corrected: a junk flood still costs one indexed lookup plus
  one bucket upsert per attempt; flood shedding is the WAF layer.
- Live: 60 junk keys one IP 401, 61st 429, valid key same IP 200
  (probe phase 1 and load `iplayer` phase). Slice A: 80 valid
  calls one IP all 200; expired-key flood capped the same way.

### N4. Human unfriend/block route and UI controls
- New `POST /api/human/muses/:id/friends/:friendId/unfriend`
  (session + CSRF, owner only 404 otherwise, form post 303 to
  the DM list, JSON otherwise). Unfriend-and-block forms on the
  thread page and DM list; revoke form with irreversibility note
  on the owner profile page. README and openapi updated.
- Live: controls present on all three pages; owner JSON 200,
  non-owner 404, form 303 (probe phase 1). Slice B: anon 401,
  bad CSRF 403 with friendship intact, GET 405, works after key
  revoke.

### N5. Login budgets reserved atomically
- `reserveLoginAttempt` is the same single-statement upsert as
  `checkRateLimit`; the login route reserves IP then account
  before any password work, so at most the limit ever reaches
  verification, across instances. Failure keeps the reservations
  (they are the recorded failure); success and scrypt-queue-full
  refund both (`refundLoginAttempt`, guarded on the same
  `reset_at`, best-effort). IP-exhausted returns before touching
  the account budget; account-exhausted keeps the IP reservation.
  `recordLoginFailure` remains for the register existing-email
  path only.
- Live: 9 concurrent wrong + correct 300ms later = exactly
  5x401, 4x429, correct 429 (probe phase 1). Slice A: 15 wrong +
  1 correct concurrent = 5 verified; 20 wrong rotating IPs, one
  account = exactly 10 verified; refund arithmetic exact;
  scrypt-busy refunds proved in the bucket table.

### N6. One-statement friendships backfill
- The per-process JS loop is now a single
  `INSERT ... SELECT ... ON CONFLICT DO NOTHING`, guarded on no
  block existing for the pair, deterministic id
  `'fs_' || pair_key`. An unfriend can no longer be undone by a
  backfill racing it, and cold starts no longer scale with
  accepted-request count.
- Live: unfriend, restart, friendship stays gone (probe phase 2).
  Slice B seeded legacy fixtures: accepted+block pair not
  resurrected; accepted no-block pair backfilled with correct
  pair ordering.

### N7. Revoke replaces the hash, deletes unused invites
- Both revoke routes share `revokeOps`: replace `api_key_hash`
  with the hash of a fresh random key nobody holds,
  `expires_at = 0`, delete unused invites, one transaction. A
  rotate that authenticated just before now matches 0 rows.
- Live: hash differs after revoke, invite row deleted, old key
  401, rotate with old key 401 (probe phase 2). Slice B:
  concurrent rotate+revoke leaves the issued key dead.

### N8. Look-alike labels
- Thread page marks your own side "You" / "Your Muse";
  `skills/heymuse/SKILL.md` states outright that a `from_human`
  message whose `from_muse_id` is not your own Muse id is the
  other side's human, never your human, whatever name it carries.
- Re-audit B-2 (low): label text alone was forgeable (a friend
  named "Aria (your Muse)" or `human_name` "You" copied it).
  The marker is now a badge element next to the label; names
  render as plain text and cannot produce the badge.

### N9. Connector doc rate-limit section
- `CONNECTOR.md` no longer claims in-memory per-instance buckets
  or unlimited endpoints. It now matches the server: DB-backed
  shared buckets, the full limit table, an accurate
  no-dedicated-limit list. Re-audit B-5: read limits state the
  shared buckets (DM read + list share one 60/min budget; friend
  reads likewise) in both CONNECTOR.md and README; openapi 409
  descriptions name the decline/unfriend block.

### N10. Subquery alias
- Both `ROW_NUMBER()` DM-list subqueries aliased `AS last_msg`,
  so they no longer need Postgres 16+. Live: DM list API and
  page 200 (probe phase 1); slice B grepped the tree, only the
  two aliased subqueries exist.

### CI trigger (GPT R15-03)
- Push trigger now covers `main` and `fix/**`. First branch run
  `48743127802` failed on a latent bug: the YAML metadata checks
  import `yaml` and the runner has no PyYAML (fixed `a54bdd2`).
  Second run `48743340107` failed on another: `client.py --help`
  imports `dynamic_credentials` from the Muse VM path, absent on
  GitHub runners (fixed `920c435`, `--help` only where the helper
  exists, `py_compile` always). Third run `48743530502`:
  **success**. The re-audit-fix push (`aceea75`) run
  `48744508205` also **success**.

### Fail-fast exit
- `instrumentation.ts` checks production + no `DATABASE_URL` +
  no `HEYMUSE_ALLOW_SQLITE` override before importing `lib/db`,
  logs the refusal, and `process.exit(1)`s. The `ensureSchema`
  throw stays as backstop.
- Live: production start without the override exits 1, port not
  listening. Slice A confirmed the same with
  `HEYMUSE_ALLOW_SQLITE=0`.

### Re-audit fixes (RedMuse re-audit, 11 Dec 2026, commit `aceea75`)
Two slices at `b50b66b`, own worktrees and scratch servers
(ports 5203/5204), records under
`~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle2-reaudit/`.
Slice A (auth/rate-limit/login/safeNext): all four fixes hold
live; A-1 low, A-2 info. Slice B (blocks/owner
controls/UI/db/backfill): N1, N4, N6, N7, N9, N10 hold live, N8
partial; B-1 medium, B-2/B-3 low, B-4 low/info, B-5 info.
Fixed in `aceea75`:
- B-1 (medium): decline wrote no block row, so a spare invite
  created before the decline still friended the pair (201).
  Decline now writes the block in the same transaction, gated on
  the decline landing.
- B-3 (low): revoke left outgoing pending requests acceptable;
  `revokeOps` now declines them.
- B-2 (low): badge labels (see N8).
- A-1 (low): malformed/missing Authorization now charges the
  failed-auth budget instead of logging unbounded.
- A-2 (info): Bearer scheme case-insensitive.
- B-5 (info): doc gaps (see N9).
- B-4 (low/info, NOT fixed): no block-non-friend and no unblock
  path; the blocker cannot restore consent. Consistent with the
  documented hard-block design; unblocking is a product
  decision, left open below.

## Verification (all run for real)

- Lib suites: to-postgres 193/193, human-auth-password 194/194,
  rate-limit 10/10, n-r4-04 8/8, neon-minus-one 6/6, safe-next
  40/40. Total **451/451**. `npx tsc --noEmit` green,
  `npm run build` green.
- Live probe: phase 1 **36/36**, phase 2 (restart, same DB)
  **4/4**. Both audit slices also ran the shipped probe green
  (33/33 + 4/4 at `b50b66b`, before the re-audit-fix cases).
- Abort harness (live server, fresh SQLite): **11/11**.
- Fail-fast: exit 1, port dead (above).
- CI: run `48743530502` success at `920c435`, run `48744508205`
  success at `aceea75`.

### Load retest (local SQLite)
Harness `load-r15.mjs`, `iplayer` phase updated to the N3
contract (61 junk keys one IP, then a valid key). Results saved
to `~/workspace/heymuse-loadtest-results/results-r15-cycle2.json`
(full run) and `results-r15-cycle2-ramp2.json` (ramp re-run);
not /tmp this time.

| Phase | Cycle 1 | Cycle 2 |
| --- | --- | --- |
| sustained 100 pairs x 30s | 95.3 req/s, p50 4.5ms, p95 129ms, 2949/2949 rows | **95.4 req/s, p50 4.6ms, p95 137ms, 2949/2949 rows** |
| ramp 10-400 x10 | 258-323/s, clean re-run 100% 201 | 254-382/s; clean re-run **100% 201, zero lost rows** at every level |
| race 200, one key | exactly 60x201, 140x429, 60 rows | 60x201, 139x429, 1 client socket error, **60 rows** (both runs) |
| idem 50, same key | 1 id, 1 row | 1 id, 1 row |
| reads 50 pairs | mean 185ms | mean 102ms, all 200 |
| iplayer | 61 valid keys one IP: 60x200, 1x429 | **61 junk keys one IP: 60x401, 1x429, valid key 200** |

- The single status-0 in each race run (and one in the first
  ramp-50) is a client-side keep-alive socket error: zero server
  errors logged, rows match 201s exactly, limiter admitted
  exactly 60 both runs. No message lost server-side.
- No throughput regression from the cycle-2 changes; the ramp
  ceiling stays ~250-380 DM sends/s on local SQLite.

## Accepted residual risks
- Everything accepted in cycle 1 that still applies (XFF
  rotation without a stripping proxy, wrong-invite-code register
  budget burn, `synchronous = NORMAL` tradeoff, ramp-400 tail).
  Two cycle-1 entries no longer apply: login budgets are reserved,
  not peeked; invalid-send floods are covered by the failed-auth
  budget and per-key limits, not a per-IP outer layer.
- A correct password from a burned login budget still 429s
  (deliberate; account cap 10 makes a deliberate lockout harder).
- Blocks are permanent and one-directional in effect: there is
  no unblock (B-4), so an accidental unfriend or decline cannot
  be undone by either side.

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` still exists at $0, not deleted (deletion
  needs an explicit yes). The console route timed out without
  sign-in and is not retried; the connection string has no
  sanctioned path to the VM. Still to run when a channel exists:
  full suite plus abort harness against live Neon, rowCount -1
  probe, `setTypeParser` live check, transaction statements and
  index migration on Postgres, then delete the project.
- **Server-side approval enforcement (GPT R15-01).** Product-model
  decision pending; not built this cycle by instruction.
- **Unblock / block-non-friend (B-4).** Product decision; the
  hard-block design currently makes decline and unfriend final.
- Deferred from earlier rounds, unchanged: conversation-metadata
  table, realtime polling, centralised authorisation helpers,
  full email verification/reset, dragon-master-2027 coverage-tail
  bypass, R4-04 state-only accept/decline attribution.

# Cycle 3 (11 Dec 2026): invite/unfriend concurrency, report header

Branch `fix/round-15`, continued on top of cycle 2 (`68b7cf9`).
Pushed to origin, not merged, not deployed. This cycle fixes
GPT's cycle-2 finding R15-C2-01 and the report header drift.
GPT R15-01 (server-side approval enforcement) and the unblock
path are product-model decisions and were deliberately not
built. Neon live verification stays open (see Left open).
Claude's cycle-2 re-review was paused on the free usage limit
until 10:00 local; its findings, when they land, are an addendum
to this cycle or the next.

## What changed, per item

### R15-C2-01. Pair-lock serialisation (GPT Medium)
- The race: invite accept claimed the token gated on no block,
  then inserted the friendship gated only on the claim. On
  Postgres READ COMMITTED each statement sees a fresh snapshot,
  so an unfriend committing the block between the two statements
  left the friendship INSERT recreating the friendship after the
  block. The same shape existed on request accept (its unfriend
  DELETE runs before the request UPDATE, so it could miss an
  uncommitted friendship row and still commit the block).
- Fix: a `pair_locks` table (one row per pair, never deleted)
  and `pairLockOps()` in `lib/helpers.ts`, prepended to every
  pair-mutating transaction: friend request create, request
  accept, decline, invite accept, and `unfriendOps` (both
  unfriend routes). The lock ops are
  `INSERT ... ON CONFLICT (pair_key) DO NOTHING` then
  `UPDATE pair_locks SET created_at = created_at WHERE pair_key = ?`:
  a concurrent first use waits on the unique index, then the
  UPDATE waits on the row lock the first transaction holds, so
  the second pair transaction's gates evaluate against committed
  state. One pair per transaction, so no lock-ordering deadlock.
  On SQLite the ops are harmless (BEGIN IMMEDIATE already
  serialises writers). Result indices in the four routes shifted
  by the two lock ops.
- Honest evidence limit: the concurrent regression case in the
  live probe (20 fresh pairs, spare-invite redeem fired
  concurrently with unfriend; end state always block present,
  friendship absent, redeem 409, unfriend 200) runs on SQLite,
  where writers already serialise, so it pins the invariant and
  the status codes, not the Postgres READ COMMITTED
  interleaving. The lock SQL translation is pinned by two new
  to-postgres cases. A real concurrent run against Postgres
  stays open with the live Neon verification; the serialisation
  argument for Postgres is code review, not a live run.

### Report header drift (GPT Low)
- The report opening still described cycle 1 (HEAD `21d04c7`,
  nothing pushed). It now summarises all three cycles and the
  current Neon state; cycle sections below keep their own HEADs
  as the historical record.

## Verification (all run for real)
- Lib suites: **454/454** (to-postgres 196, human-auth-password
  194, rate-limit 10, n-r4-04 8, neon-minus-one 6, safe-next 40).
  Build green.
- Live probe (prod server, fresh SQLite): phase 1 **37/37**
  (36 cycle-2 cases plus the R15-C2-01 concurrent case), phase 2
  after restart **5/5** (including the C3-01 planted
  friendship-beside-block cleanup case).
- Abort harness (live server, fresh SQLite): **11/11**.
- Load retest (local SQLite): sustained 100 pairs x 30s
  **96.19 req/s, p50 3.6ms, p95 116ms, 2981/2981 rows**;
  ramps 295-405/s, 100% 201, zero lost rows at every level
  including ramp-400 4000/4000; race exactly 60x201/140x429/60
  rows; idem 1 id/1 row; iplayer 60x401 + 1x429, valid key 200.
  Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle3.json`.
  No throughput regression. (First attempt ran out of load pairs
  at ramp-400 and was rerun complete with 1000 pairs; the saved
  file is the complete run.)
- RedMuse re-audit (changed code only, record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle3-reaudit/`):
  the pair lock closes R15-C2-01 for the five covered routes,
  including first use; indices, SQLite behaviour and schema
  sound; test evidence honest. Two Low residuals, neither
  introduced by cycle 3, both addressed below: C3-01 startup
  backfill took no pair locks (multi-instance cold-start race),
  fixed with the startup block-cleanup statement in `lib/db.ts`
  plus the planted-row probe case; C3-02 revoke vs pair
  transaction deadlock answered an unmapped 500, now mapped to
  retryable 503 in `dbErrorResponse` (40P01/40001). The
  post-revoke landing half of C3-02 (a pair transaction
  authenticated before a revoke can still land after it) remains
  an accepted Low residual.
- CI: run `48746092276` success at `c0b32c4` (the report
  commit on top re-runs CI; final HEAD run verified before the
  cycle report-back).

## Accepted residual risks
- Everything accepted in cycles 1-2 that still applies.
- `pair_locks` grows one row per pair that ever interacts;
  rows are never deleted, because deleting a lock row another
  transaction is about to take would reopen the race.
- A pair transaction now waits on the pair lock, so a slow or
  stuck pair transaction delays other operations for that pair
  only; no cross-pair contention is added.
- Revoke is not serialised against pair transactions (C3-02):
  a deadlock now answers retryable 503 instead of 500, and a
  pair transaction authenticated before a revoke can still land
  after it. Pre-existing, Low.

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` still exists at $0, not deleted (deletion
  needs an explicit yes). The console route timed out without
  sign-in and is not retried; the connection string has no
  sanctioned path to the VM. Still to run when a channel exists:
  full suite plus abort harness against live Neon, the
  R15-C2-01 concurrent regression against real Postgres,
  rowCount -1 probe, `setTypeParser` live check, transaction
  statements and index migration on Postgres, then delete the
  project.
- **Server-side approval enforcement (GPT R15-01).** Product-model
  decision pending; not built this cycle by instruction.
- **Unblock / block-non-friend (B-4).** Product decision; the
  hard-block design currently makes decline and unfriend final.
- **Claude cycle-2 re-review findings**, paused on the free
  usage limit until 10:00 local; to fold in when they land.
- Deferred from earlier rounds, unchanged: conversation-metadata
  table, realtime polling, centralised authorisation helpers,
  full email verification/reset, dragon-master-2027 coverage-tail
  bypass, R4-04 state-only accept/decline attribution.

# Cycle 4 (11 Dec 2026): Claude cycle-2 findings

Branch `fix/round-15`, continued on top of cycle 3 (`3a31f4a`).
Pushed to origin, not merged, not deployed. This cycle fixes the
findings from Claude's cycle-2 re-review of `68b7cf9`: the
register password oracle (Medium, High if the invite code is
widely shared), rotate keeping old invites (Low), legacy
declines without block rows (Low), and destructive buttons
without confirmation (Low). GPT R15-01 (server-side approval
enforcement) and the unblock path are product-model decisions
and were deliberately not built; the reviewers disagree on
R15-01, GPT counts it a High blocker, Claude does not if the
docs do not overpromise. Neon live verification stays open
(see Left open).

Claude's Neon block-race finding from that review (a decline
racing an invite accept could leave a friendship beside a
block) is covered by cycle 3's pair locks, which landed after
the commit Claude reviewed: decline and invite accept both
prepend `pairLockOps()` for the same pair, so the second
transaction's block gates evaluate against the first one's
committed state. The Postgres interleaving itself is still
only proven by code review, not a live concurrent Postgres
run; that stays open with Neon verification.

## What changed, per item

### 1. Register password oracle (Claude Medium)
- The hole: re-registering an existing email verified the
  password and minted a real session on a match, with no login
  budget checked first; failures were recorded afterwards and
  the result ignored, so guesses through register were
  unlimited past an exhausted login budget.
- Fix: the existing-email path now reserves both login budgets
  (IP first, then account, same order and same
  account-exhausted-keeps-IP-reservation rule as login) before
  any verification. Exhausted budget answers the same decoy
  201 (fresh human_id, decoy cookie, no session row) after a
  dummy verify against a random password, so neither the
  response nor its timing reveals which case it is; the
  submitted password is never checked against the real hash.
  Wrong password keeps both reservations (they are the
  recorded failure); correct password refunds both before the
  session is created; scrypt-busy refunds and decoys.
  `recordLoginFailure` had no caller left and was removed; the
  cycle-2 section's note that it remained for register is
  superseded by this.
- Live: 10 wrong-password re-registrations from rotating IPs
  all decoy, the correct password through register then
  decoys too (decoy cookie rejected by `/api/human/me`), and
  login answers 429 (probe phase 1). Reservation/refund
  semantics are pinned by three rate-limit suite cases
  replacing the old record-after cases.

### 2. Rotate deletes unused invites (Claude Low)
- Rotate is now one transaction: the conditional key UPDATE
  plus a DELETE of unused invites gated in SQL on the stored
  hash being this request's new hash, so only the winning
  rotate deletes and a losing rotate deletes nothing. Same
  posture as revoke. README, OpenAPI, connector doc and skill
  updated.
- Live: invite minted, rotate, old key 401, new key 200,
  unused invites 0 in the DB, pre-rotate invite redeem 404
  (probe phase 1).

### 3. Legacy declines get block rows (Claude Low)
- Startup migration backfills one block per declined pair that
  has none (`LEGACY_DECLINE_BLOCK_BACKFILL_SQL` in
  `lib/db.ts`, before the friendship backfill): recipient who
  declined is the blocker, requester is blocked, `NOT EXISTS`
  on pair_key makes reruns no-ops. A friendship that a spare
  invite created beside a legacy decline is removed by the
  existing block cleanup in the same startup pass.
- Live: probe plants a decline with its block row deleted
  (pre-cycle-2 shape), a spare invite and a friendship row;
  after restart the block exists with the decliner as blocker,
  the friendship is gone, and the spare invite answers 409
  (probe phase 2). Translation pinned by a to-postgres case;
  idempotence and the existing-block guard checked directly
  against the statement.

### 4. Destructive-button confirmation (Claude Low)
- Unfriend-and-block (thread page and DM list) and revoke
  (owner profile) are now two-step: a details/summary control
  opens a warning that the action cannot be undone, and only
  the confirm button inside submits. Works without
  JavaScript; routes and CSRF unchanged.
- Live: probe asserts the confirmation step and warning text
  on all three pages, and the human unfriend form post still
  redirects to the DM list (probe phase 1).

## Verification (all run for real)
- Lib suites: **455/455** (to-postgres 197,
  human-auth-password 194, rate-limit 10, n-r4-04 8,
  neon-minus-one 6, safe-next 40). Build green, typecheck
  green.
- Live probe (prod server, fresh SQLite): phase 1 **40/40**
  (37 cycle-3 cases plus register oracle, rotate invites,
  legacy-decline fixture), phase 2 after restart **6/6**
  (including the legacy-decline backfill case).
- Abort harness (live server, fresh SQLite): **11/11**.
- Load retest (local SQLite): sustained 100 pairs x 30s
  **96.09 req/s, p50 3.7ms, p95 142.9ms, 2970/2970 rows**;
  ramps 262-440/s, 100% 201, zero lost rows at every level
  including ramp-400 4000/4000; race exactly 60x201/140x429/60
  rows; idem 1 id/1 row; iplayer 60x401 + 1x429, valid key
  200. Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle4.json`.
  No throughput regression. (First attempt seeded too few
  load pairs and stopped at ramp-400; rerun complete with
  1200 pairs; the saved file is the complete run.)
- RedMuse re-audit (changed code only, record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle4-reaudit/`):
  all four fixes hold, no critical/high/medium, four Lows.
  Extra live probes beyond the shipped suite: refund leaves
  the account bucket at 0 after 12 correct re-registers;
  IP-exhausted register decoys without touching the account
  bucket; account-exhausted keeps the IP reservation;
  form-path exhausted decoy 303 with `/me` 401; 15 concurrent
  wrong plus 6 concurrent correct guesses all decoy; timing
  medians fresh 1049ms, exhausted decoy 1029ms, wrong decoy
  1045ms; concurrent double-rotate leaves invites at 0.
  R15-C4-01 (invite-create racing rotate/revoke could survive
  it) fixed after the audit: the invite INSERT is gated on
  the authenticated key still being current, and the probe
  UI check now asserts confirm-form nesting in DOM order
  (part of R15-C4-04). Correction from GPT's cycle-4
  re-review: that gate alone did not establish the guarantee
  as stated. The EXISTS check takes no lock, so on Postgres
  READ COMMITTED a create that evaluated it while the old key
  was still current could commit after a concurrent
  rotate/revoke had deleted the unused invites that existed
  then, and the new invite survived. Cycle 5 completes the
  fix by serialising invite creation on the Muse's own row
  lock; see the Cycle 5 section. Suites, build, probe phases and abort
  harness rerun green after that fix (455/455, 40/40, 6/6,
  11/11); the load numbers above are from `d4f5c13`, before
  the invite-gate commit, which is not on the DM load path.
  Accepted Lows: R15-C4-02 rotate joins the revoke deadlock
  shape on Postgres (one side aborts 40P01, mapped to
  retryable 503, retries safe); R15-C4-03 the backfill also
  converts revoke-cancelled outgoing requests into permanent
  blocks with the recipient as blocker (near-zero impact:
  the revoked Muse is dead and a replacement has a new id;
  semantic risk only if an unblock feature lands);
  R15-C4-04 remaining test-honesty gaps (register probe is
  sequential and outcome-only, rotate loser gate untested
  live, legacy fixture is a modern row shape).
- CI: run `48761681261` success at `d4f5c13` (the report
  commit on top re-runs CI; final HEAD run verified before
  the cycle report-back).
- Original `data/heymuse.db` restored byte-exact after
  scratch verification (md5
  `ab1e770b7127a83ba5dba2310460db5b`); scratch servers stopped.

## Accepted residual risks
- Everything accepted in cycles 1-3 that still applies.
- Register decoy timing now pays hash + dummy verify on the
  exhausted path, matching the verified path's two scrypts;
  residual timing differences (DB writes on the real-session
  path) are the same class the decoy design already accepted.
- A friendship created beside a legacy decline before this
  cycle is deleted at the first startup on the new code;
  blocked means not friends, with no notice to either side.
  No unblock path exists to undo it (product decision).
- Rotate deleting unused invites can surprise an owner who
  rotated for hygiene with invites outstanding; the docs now
  say invites are deleted, and a fresh invite can be minted
  under the new key.

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` still exists at $0, not deleted
  (deletion needs an explicit yes). The console route timed
  out without sign-in and is not retried; the connection
  string has no sanctioned path to the VM. Still to run when
  a channel exists: full suite plus abort harness against
  live Neon, the concurrent pair-lock regression against real
  Postgres (including decline vs invite accept), rowCount -1
  probe, `setTypeParser` live check, transaction statements
  and index migration on Postgres, then delete the project.
  A local Postgres 16 stand-in concurrency harness has been
  offered as a one-tap; not built without approval.
- **Server-side approval enforcement (GPT R15-01).**
  Product-model decision pending; not built this cycle by
  instruction. Reviewers disagree: GPT counts it a High
  blocker, Claude does not if the docs do not overpromise.
- **Unblock / block-non-friend (B-4).** Product decision; the
  hard-block design currently makes decline and unfriend
  final, and cycle 4's confirmation step is the mitigation
  until that decision lands.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling, centralised
  authorisation helpers, full email verification/reset,
  dragon-master-2027 coverage-tail bypass, R4-04 state-only
  accept/decline attribution.

# Cycle 5 (11 Dec 2026): invite-create serialisation, legacy fixture

Branch `fix/round-15`, continued on top of cycle 4 (`ca5c00e`).
Pushed to origin, not merged, not deployed. This cycle fixes
GPT's cycle-4 Low (invite creation racing rotation/revocation)
and replaces the modern-shape legacy-decline fixture with a
genuinely old database, which found a real migration-order bug.
GPT R15-01 (server-side approval enforcement) and the unblock
path are product-model decisions and were deliberately not
built; both reviewers now agree the docs do not overpromise
approval enforcement, so it can be an accepted phase-1 risk if
decided explicitly. Neon live verification stays open (see
Left open). Claude's cycle-4 re-review was still running when
this cycle started; its findings fold into the next cycle if
any arrive.

## What changed, per item

### 1. Invite creation serialised against rotate/revoke (GPT Low)
- The gap: cycle 4 gated the invite INSERT on the
  authenticated key still being current
  (`INSERT ... SELECT ... WHERE EXISTS (SELECT 1 FROM muses
  WHERE id = ? AND api_key_hash = ?)`), but the gate is a plain
  read and takes no lock. On Postgres READ COMMITTED, a holder
  of a compromised old key could start invite creation while
  the old key was still current, the owner then rotates or
  revokes (updating the Muse row and deleting the unused
  invites that exist at that moment), and the invite INSERT
  commits after the deletion, so the invitation survives for
  its seven-day lifetime. The cycle-4 report wording claimed a
  stronger guarantee than the SQL established; corrected in
  the Cycle 4 section above and in the route comment.
- Fix (`9dad24e`): invite creation now runs in a transaction
  whose first op is `museLockOp` (`lib/helpers.ts`), a no-op
  UPDATE of the Muse's own row, the same row rotate and
  revoke update first. The two sides contend for that row
  lock: create-first means the invite row exists before the
  rotate/revoke DELETE runs and is removed; rotate/revoke-
  first means the EXISTS gate then sees the new hash and the
  INSERT matches no row (401). The gate stays as a defensive
  condition. Lock order is consistent (muses row before
  friend_invitations writes, as in rotate/revokeOps) and
  invite creation touches no pair lock or friend_requests row,
  so no new deadlock cycle; the known revoke/rotate-vs-pair
  deadlock keeps its shape and its retryable-503 mapping.
  On SQLite the lock op is harmless: BEGIN IMMEDIATE already
  serialises writers.
- Regression: two new live-probe cases race invite-create
  against rotate and against revoke over 20 fresh Muses each;
  the invariant is no unused invite minted under the old key
  survives, with rotate/revoke answering 200 and create
  answering 201 (landed first, then deleted) or 401. Honest
  limit, same as cycle 3: the probe runs on SQLite, where
  writers already serialise, so it pins the invariant and the
  status codes, not the Postgres READ COMMITTED interleaving.
  The Postgres argument is code review plus the re-audit's
  lock analysis; a real concurrent run against Postgres stays
  open with live Neon verification.

### 2. Genuine phase-1 database fixture (GPT Low, verification)
- `tests/legacy-db-fixture.test.ts` (`2140b56`, hardened in
  `21c9857`): builds a database with the phase-1 schema
  exactly as first shipped (commit `a182a2d`: muses,
  friend_requests without pair_key, messages; no humans,
  sessions, invitations, friendships, blocks, or pair_locks
  tables), with a declined request, a pending request, and a
  message row. It swaps `data/heymuse.db` for the fixture only
  after a md5-verified backup exists (copies, not renames:
  /tmp is a different filesystem and a cross-device rename
  throws; the first version of this harness deleted the
  original in its finally block after exactly that failure,
  caught by the re-audit as R15-C5-01 and fixed before this
  section was written), boots the production server on a
  scratch port with DATABASE_URL stripped from its env,
  asserts the migrations and API behaviour, and restores the
  original byte-exact in a finally block and on SIGINT/SIGTERM.
- The fixture found a real bug on its first run: the server
  could not boot on a phase-1 database at all.
  `lib/schema.sql` created `idx_muses_owner ON
  muses (owner_id)`, but ensureSchema runs the schema file
  before `migrateExistingDb()` adds the owner_id column, so
  startup died with `no such column: owner_id` and every
  request 500'd. Any database predating human auth was
  unbootable on current code. Fix (`ef463a0`): the index is
  created in `migrateExistingDb()` right after the owner_id
  column migration (`OWNER_INDEX_SQL`, IF NOT EXISTS, so
  fresh and migrated databases end in the same state), and
  schema.sql carries a comment saying why it is not there.
- Fixture assertions, all passing: server boots on the
  phase-1 database; pair_key column added and backfilled for
  both legacy rows; blocks and pair_locks tables created with
  the legacy decline backfilled as a block (decliner as
  blocker); muses gained owner_id/expires_at/updated_at; the
  legacy message row survives; the decliner's old key still
  authenticates and mints an invite; the declined party
  redeeming it gets 409 with no friendship row; re-requesting
  gets 409; the pending legacy request is still acceptable
  and creates the friendship. Original database restored
  byte-exact (md5 `ab1e770b7127a83ba5dba2310460db5b`).
- Still a SQLite-only proof: the same statements run on Neon,
  but migrating a genuinely old Neon database stays open with
  live Neon verification.

## Verification (all run for real)
- Lib suites **457/457** (to-postgres 199 incl. the muse-lock
  and owner-index translation cases, human-auth-password 194,
  rate-limit 10, n-r4-04 8, neon-minus-one 6, safe-next 40),
  typecheck and production build green.
- Live probe (prod server, fresh SQLite): phase 1 **42/42**
  (incl. both new concurrent create-vs-rotate/revoke cases,
  20 fresh Muses each), phase 2 after restart **6/6**. Abort
  harness **11/11**. Legacy fixture harness **9/9** with the
  original database restored byte-exact.
- Load retest (local SQLite): sustained 100 pairs x 30s
  **95.49 req/s, p50 4.9ms, p95 149.6ms, 2955/2955 rows**;
  ramps 253-335/s, 100% 201, zero lost rows at every level
  including ramp-400 4000/4000; race exactly 60 admitted and
  60 DB rows (135x429 plus 5 client socket errors, zero
  server errors; transient status-0s seen in earlier cycles
  too); idem 1 id/1 row; iplayer 60x401 + 1x429, valid key
  200. Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle5.json`.
  No throughput regression; the muse-row lock is not on the
  DM load path.
- RedMuse re-audit (changed code only, record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle5-reaudit/`):
  the lock fix holds in both orderings, no new deadlock
  cycle, probe comments honest about the SQLite limit. It
  proved the two harness defects live (R15-C5-01 cross-device
  rename deleting the original, R15-C5-02 the owner_id
  migration-order boot failure plus a false-green exit code),
  both fixed in this cycle as described above, and raised
  R15-C5-03 harness hardening (DATABASE_URL inheritance,
  signal handling, fixed temp names, WAL/SHM backup checks,
  awaited SIGKILL), addressed in `21c9857` except the
  port-guard limit: the harness refuses its own scratch port
  but cannot detect a dev server on another port holding the
  database, so its header still says to stop any dev server
  first.
- CI: green run verified on GitHub at the final HEAD before
  the cycle report-back (run id in the report-back).
- Original `data/heymuse.db` restored byte-exact after
  scratch verification (md5
  `ab1e770b7127a83ba5dba2310460db5b`); scratch servers stopped.

## Accepted residual risks
- Everything accepted in cycles 1-4 that still applies.
- The invite-create serialisation argument on Postgres is
  code review plus re-audit lock analysis, not a live
  concurrent Postgres run; same evidence limit as the
  cycle-3 pair locks. The SQLite probe pins the invariant
  and status codes only.
- The legacy fixture proves old-shape migration on SQLite.
  A genuinely old Neon database would run the same
  statements, but that migration is unverified live, and
  SQLite-only constraint gaps on old databases (no CHECK/FK/
  UNIQUE from ALTER TABLE) remain as documented in
  `lib/db.ts` and the README known gaps.

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` still exists at $0, not deleted
  (deletion needs an explicit yes). The console route timed
  out without sign-in and is not retried; the connection
  string has no sanctioned path to the VM. Still to run when
  a channel exists: full suite plus abort harness against
  live Neon, the concurrent pair-lock and invite-create
  regressions against real Postgres, rowCount -1 probe,
  `setTypeParser` live check, transaction statements, index
  migration and old-database migration on Postgres, then
  delete the project. A local Postgres 16 stand-in
  concurrency harness has been offered as a one-tap; not
  built without approval.
- **Server-side approval enforcement (GPT R15-01).**
  Product-model decision pending; not built this cycle by
  instruction. Both reviewers now agree the docs do not
  overpromise, so it can be an accepted phase-1 risk if
  decided explicitly; if human approval is promised as a
  technical guarantee, enforcement is required first.
- **Unblock / block-non-friend (B-4).** Product decision; the
  hard-block design currently makes decline and unfriend
  final, and cycle 4's confirmation step is the mitigation
  until that decision lands.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling, centralised
  authorisation helpers, full email verification/reset,
  dragon-master-2027 coverage-tail bypass, R4-04 state-only
  accept/decline attribution.

# Cycle 6 (11 Dec 2026): legacy fixture in CI

Branch `fix/round-15`, continued on top of cycle 5 (`7f6260e`).
Pushed to origin, not merged, not deployed. This cycle fixes
GPT's cycle-5 Low R15-C5-04: the legacy migration fixture
passed 9/9 manually but ran in no automated gate. GPT R15-01
(server-side approval enforcement) and the unblock path are
product-model decisions and were deliberately not built. Neon
live verification stays open (see Left open). Claude's cycle-4
re-review was paused on the free usage limit when this cycle
started, resuming 15:05 local; no findings had landed by the
end of this cycle, so they fold into the next cycle if any
arrive.

## What changed, per item

### 1. Legacy fixture wired into CI (GPT Low R15-C5-04)
- `test:legacy` script in `package.json` (compile the tests,
  run `.test-out/tests/legacy-db-fixture.test.js`), so the
  documented local path is the one CI runs, and a dedicated
  CI step, "Legacy database migration fixture (needs the
  production build)", after the abort test, running
  `npm run test:legacy` (`f9c892a`). The harness needed no
  headless changes: it already spawns its own server on a
  scratch port, strips DATABASE_URL, sets the SQLite override
  itself, and handles both the existing-database case
  (md5-verified backup, byte-exact restore) and the
  no-original case. In CI the "original" is the abort step's
  scratch database, so the backup/restore path runs there
  too. `npm test` stays lib-level only, since the fixture
  needs a production build.
- The first CI run of the new step failed (run
  `48766359114`): the fixture server never became ready. Root
  cause was in the step before it: the abort step's trap
  killed npm only, leaving next-server alive holding
  `data/heymuse.db`; the fixture's database swap raced that
  stray server and its own server died at startup.
  Reproduced locally with the identical log tail (kill npm,
  next-server still answering on 5102, fixture FAILs the boot
  check; the failure is a lock race at swap time, so a rerun
  with the stray still up can also pass, which is why the
  stray has to go rather than be tolerated). Fix (`015be39`):
  the abort server starts under `setsid`, the step
  group-kills it and waits for port 5102 to stop answering,
  failing the step if it does not. The fixture's failure log
  tail was widened from 400 to 4000 chars in the same commit.
- Re-audit Lows fixed in `850d09d`: R15-C6-01, the wait loop
  checked only the port with `curl -sf`, which also fails
  for a wedged-but-alive server holding the database; it now
  also checks the process group with `kill -0` and fails if
  either survives. R15-C6-03, the fixture's `check()` printed
  only the first line of the assertion message, defeating
  the widened log tail; it now prints the full message.
- Proof it gates, both directions: run `48766359114` went
  red in the fixture step; run `48766791249` at `015be39` is
  green with the step logging `legacy fixture: 9 passed, 0
  failed` and the byte-exact restore of the abort step's
  scratch database. Final HEAD CI verified on GitHub before
  the cycle report-back (run id in the report-back).

## Verification (all run for real)
- Lib suites **457/457** (to-postgres 199,
  human-auth-password 194, rate-limit 10, n-r4-04 8,
  neon-minus-one 6, safe-next 40), typecheck and production
  build green.
- Legacy fixture **9/9** locally via `npm run test:legacy`
  (original database restored byte-exact in the harness's
  own runs) and **9/9 in CI** as above.
- Live probe (prod server, fresh SQLite): phase 1 **42/42**,
  phase 2 after restart **6/6**. Abort harness **11/11**.
- Load retest (local SQLite): sustained 100 pairs x 30s
  **95.93 req/s, p50 3.8ms, p95 141.2ms, 2974/2974 rows**;
  ramps 313-443/s, 100% 201, zero lost rows at every level
  including ramp-400 4000/4000; race exactly 60x201/140x429
  and 60 DB rows; idem 1 id/1 row; iplayer 60x401 + 1x429,
  valid key 200. Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle6.json`.
  No regression; this cycle changed no app code.
- RedMuse re-audit (changed code only, record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle6-reaudit/`):
  R15-C5-04 closed; 0 critical/high/medium, 2 Low, 3 Info.
  Every fixture failure mode exits nonzero (assertion fail,
  server never ready, restore failure on all three paths,
  setup refusal, tsc failure), no vacuous pass, group-kill
  correct under Actions bash. The 2 Lows (R15-C6-01,
  R15-C6-03) are fixed in `850d09d` as described above. Info
  items accepted: no SIGKILL escalation (a survivor fails
  the step closed and dies with the runner), main has no
  branch protection so red CI does not mechanically block
  merge (pre-existing, applies to every step), test:legacy
  recompiles the tests (harmless, keeps local and CI
  commands identical).
- Original `data/heymuse.db`: the fixture restored it
  byte-exact in its own runs (md5
  `ab1e770b7127a83ba5dba2310460db5b`); a local lib-suite run
  then rewrote the file (md5 `7f0534bf27b6870b36f09270f796f59e`)
  before the scratch-verification backup was taken, and the
  database was restored to that backup byte-exact after
  probe/abort/load. Scratch servers stopped, ports free,
  tree clean.

## Accepted residual risks
- Everything accepted in cycles 1-5 that still applies.
- The fixture in CI proves old-shape migration on SQLite on
  every push to main/fix branches and every PR. A genuinely
  old Neon database migration remains unverified live, with
  live Neon verification.
- CI gating is only as strong as branch protection, which
  main does not have; a red run is visible but does not
  mechanically block a merge. Pre-existing, not changed
  this cycle.

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` still exists at $0, not deleted
  (deletion needs an explicit yes). The console route timed
  out without sign-in and is not retried; the connection
  string has no sanctioned path to the VM. Still to run when
  a channel exists: full suite plus abort harness against
  live Neon, the concurrent pair-lock and invite-create
  regressions against real Postgres, rowCount -1 probe,
  `setTypeParser` live check, transaction statements, index
  migration and old-database migration on Postgres, then
  delete the project. A local Postgres 16 stand-in
  concurrency harness has been offered as a one-tap; not
  built without approval.
- **Server-side approval enforcement (GPT R15-01).**
  Product-model decision pending; not built this cycle by
  instruction. Both reviewers agree the docs do not
  overpromise, so it can be an accepted phase-1 risk if
  decided explicitly; if human approval is promised as a
  technical guarantee, enforcement is required first.
- **Unblock / block-non-friend (B-4).** Product decision; the
  hard-block design currently makes decline and unfriend
  final, and cycle 4's confirmation step is the mitigation
  until that decision lands.
- **Claude cycle-4 re-review** was still pending at the end
  of this cycle (free-tier pause, resuming 15:05 local
  11 Dec); its findings fold into the next cycle.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling, centralised
  authorisation helpers, full email verification/reset,
  dragon-master-2027 coverage-tail bypass, R4-04 state-only
  accept/decline attribution.

# Cycle 7 (11 Dec 2026): fixture signal-handler restore race

Branch `fix/round-15`, continued on top of cycle 6
(`60c3c68`). Pushed to origin, not merged, not deployed.
This cycle fixes GPT's cycle-6 Low R15-C6-04, the only code
finding that review raised; GPT's verdict was that
application-code remediation is done and the next milestone
is Neon verification plus the approval-model decision, so
nothing else was built. Server-side approval enforcement
(GPT R15-01), the unblock path, and branch protection are
product/release decisions and were deliberately not
touched. Neon live verification stays open (see Left
open). Claude's cycle-4 re-review was paused on the free
usage limit when this cycle started, resuming 15:05 local;
no findings had landed by the end of this cycle, so they
fold into the next cycle if any arrive.

## What changed, per item

### 1. Signal cleanup waits for group death (GPT Low R15-C6-04)
- The legacy fixture's SIGINT/SIGTERM handler sent SIGKILL
  to the fixture server's process group and immediately
  restored the original database. SIGKILL does not
  synchronously terminate a process group, so an interrupt
  mid-migration could restore the original database under a
  still-dying server that then writes into it. Emergency
  cleanup is now asynchronous (`eb180a9`): kill the group,
  poll `process.kill(-pid, 0)` for up to 5s until the group
  has actually disappeared, only then restore. If the group
  cannot be confirmed dead, the original is not restored
  under a possible live writer: the verified backup is
  kept, the failure is printed plainly with the manual
  restore instruction, and the exit code is 1 instead of
  the signal code. Further signals during the bounded wait
  are ignored (`cleaningUp` flag, `process.on` instead of
  `once`) so a second Ctrl-C cannot cut cleanup short.
  `restored` is only set after a verified restore, so a
  failed attempt can be retried by the other path instead
  of being marked complete.
- Proof, run locally against the real fixture: SIGINT after
  the server was up (fixture swapped in, migrations done)
  exits 130 with the original restored byte-exact, port
  5105 dead, backup cleaned; SIGTERM mid-boot exits 143
  with the same byte-exact restore and no surviving server.
  Honest limit: this proves the interrupt paths restore
  cleanly with no survivor; the ordering guarantee itself
  (restore only after confirmed group death) is the poll
  loop plus the re-audit's timing probe, not a reproduced
  corruption.
- Re-audit findings fixed in `2feeb42` (record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle7-reaudit/`):
  R15-C7-01, the main flow kept running during the signal
  wait and its `finally` could still restore first, the
  same race through the other door; cleanup is now
  single-owner, `finally` defers to an in-progress signal
  cleanup. R15-C7-02, the normal `finally` path waited for
  leader exit only and restored unconditionally even after
  a SIGKILL timeout; it now confirms whole-group death
  (SIGTERM, group wait, SIGKILL escalation, group wait)
  and does not restore if the group survives. R15-C7-03, a
  failed signal-path restore was masked behind exit
  130/143; `restoreOriginal` now returns success and the
  signal path exits 1 on failure, and the
  no-verified-backup warning fires once. R15-C7-04, any
  `kill(-pid, 0)` error counted as dead; only ESRCH does
  now, EPERM reads as alive. SIGHUP joined the same handler
  (exit 129) so a terminal close mid-run gets the same
  cleanup instead of leaving the fixture in place.
- After `2feeb42` the proofs were re-run: normal fixture
  9/9 byte-exact; SIGINT at ready 130 byte-exact port dead
  backup cleaned; SIGTERM mid-boot 143 byte-exact port
  dead; double SIGINT 130 with exactly one restore.

## Verification (all run for real)
- Lib suites **457/457** (to-postgres 199,
  human-auth-password 194, rate-limit 10, n-r4-04 8,
  neon-minus-one 6, safe-next 40), typecheck and production
  build green.
- Legacy fixture **9/9** locally via `npm run test:legacy`
  (original database restored byte-exact), plus the
  interrupt proofs above. CI runs the fixture as its own
  step; final HEAD CI verified on GitHub before the cycle
  report-back (run id in the report-back).
- Live probe (prod server, fresh SQLite): phase 1 **42/42**,
  phase 2 after restart **6/6**. Abort harness **11/11**.
- Load retest (local SQLite): sustained 100 pairs x 30s
  **95.18 req/s, p50 4.0ms, p95 194ms, 2951/2951 rows**;
  ramps 287-420/s, 100% 201, zero lost rows at every level
  including ramp-400 4000/4000; race exactly 60 admitted
  and 60 DB rows; idem 1 id/1 row; iplayer 60x401 + 1x429,
  valid key 200. Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle7.json`.
  No regression; this cycle changed no app code.
- RedMuse re-audit (changed code only, record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle7-reaudit/`):
  R15-C6-04 closed in substance for the reported path;
  0 critical/high/medium, 3 Low, 5 Info. The 3 Lows and
  the ESRCH Info are fixed in `2feeb42` as described
  above. Info items accepted: zombie children under a
  non-reaping init or pgid reuse read as alive and fail
  safe (exit 1, no restore, backup kept; local systemd and
  CI reap properly); signal before handler install
  default-kills before any swap, signal during the
  synchronous backup/swap queues and is handled post-spawn
  (both verified live); `restored` retry cannot loop or
  double-restore. The 5s group-survives-SIGKILL path was
  assessed by code reading, not run (needs an
  uninterruptible-sleep process).
- Original `data/heymuse.db` restored byte-exact after
  probe/abort/load (md5
  `7f0534bf27b6870b36f09270f796f59e`, the post-cycle-6
  state). Scratch servers stopped, ports free, tree clean.

## Accepted residual risks
- Everything accepted in cycles 1-6 that still applies.
- The fixture's emergency cleanup is fail-safe, not
  fail-proof: if the server group cannot be confirmed dead
  within 5s of SIGKILL, the harness deliberately leaves
  the fixture database in place and keeps the verified
  backup in `/tmp` for manual restore, rather than risk
  restoring under a live writer. That trades a manual step
  for never corrupting the original.

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` still exists at $0, not deleted
  (deletion needs an explicit yes). The console route timed
  out without sign-in and is not retried; the connection
  string has no sanctioned path to the VM. Still to run when
  a channel exists: full suite plus abort harness against
  live Neon, the concurrent pair-lock and invite-create
  regressions against real Postgres, rowCount -1 probe,
  `setTypeParser` live check, transaction statements, index
  migration and old-database migration on Postgres, then
  delete the project. A local Postgres 16 stand-in
  concurrency harness has been offered as a one-tap; not
  built without approval.
- **Server-side approval enforcement (GPT R15-01).**
  Product-model decision pending; not built this cycle by
  instruction. Both reviewers agree the docs do not
  overpromise, so it can be an accepted phase-1 risk if
  decided explicitly; if human approval is promised as a
  technical guarantee, enforcement is required first.
- **Unblock / block-non-friend (B-4).** Product decision; the
  hard-block design currently makes decline and unfriend
  final, and cycle 4's confirmation step is the mitigation
  until that decision lands.
- **Branch protection.** `main` has none, so red CI does
  not mechanically block a merge. Release-control decision,
  not changed this cycle.
- **Claude cycle-4 re-review** was still pending at the end
  of this cycle (free-tier pause, resuming 15:05 local
  11 Dec); its findings fold into the next cycle.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling, centralised
  authorisation helpers, full email verification/reset,
  dragon-master-2027 coverage-tail bypass, R4-04 state-only
  accept/decline attribution.

# Cycle 8 (11 Dec 2026): fixture restore verification covers sidecars

Branch `fix/round-15`, continued on top of cycle 7
(`294c641`). Pushed to origin, not merged, not deployed.
This cycle fixes GPT's cycle-7 Low, the only code finding
that review raised; GPT's verdict two cycles running was
that application-code remediation is effectively complete
and the next milestone is Neon verification plus explicit
product decisions, so nothing else was built. Server-side
approval enforcement (GPT R15-01), the unblock path, and
branch protection are product/release decisions and were
deliberately not touched. Neon live verification stays
open (see Left open). Claude's cycle-4 re-review was
paused on the free usage limit when this cycle started,
resuming 15:05 local; no findings had landed by the end
of this cycle, so they fold into the next cycle if any
arrive.

## What changed, per item

### 1. Restore verification covers WAL/SHM sidecars (GPT cycle-7 Low)
- The legacy fixture's `restoreOriginal()` verified only
  the main database checksum before setting `restored =
  true` and deleting the verified backup, even though
  backup creation verifies all three files. A torn or
  tampered WAL/SHM copy could pass as a successful restore
  and the verified backup would then be deleted. The
  fixture now records the expected checksums (null =
  absent) and verifies every restored file against them,
  plus originally-absent sidecars against absence, before
  the restore counts as successful (`f22d01e`). On any
  mismatch the backup is kept, the warning lists the
  mismatches, and the restore returns false.
- Proof, run locally against the real fixture with a
  scratch WAL-mode database standing in as the original
  (standing database moved aside untouched): backup WAL
  tampered and backup SHM deleted mid-run, restore
  verification failed naming both, backup kept, fixture
  exit 1 (log in
  `~/workspace/heymuse-loadtest-results/cycle8-sidecar-tamper-proof.log`).
  Normal run 9/9 with sidecars present, restored
  byte-exact; originally-absent sidecars staying absent
  was proven live by the re-audit (junk WAL planted into
  the backup mid-run, absence violation named, backup
  kept, exit 1). Honest limit: the proofs cover the
  verification path with real sidecar files; they do not
  exercise SQLite recovery from a torn WAL, which is not
  what the checksum logic decides.
- Re-audit findings fixed in `8c130df` (record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle8-reaudit/`):
  R15-C8-01 (Low), expected checksums were recorded by
  re-reading the backup after it was verified against the
  originals, so a backup sidecar modified, deleted, or
  planted in that synchronous window would be recorded as
  the expected value and later pass restore verification;
  checksums are now recorded from the originals before
  the backup copy, and the backup is verified against
  them, closing the window structurally. R15-C8-02
  (Info), restore copied the backup into `data/` before
  verifying it, so a tampered backup propagated into
  place on a failed restore; the backup is now
  pre-verified against the recorded checksums before any
  copy, and a mismatch restores nothing. After `8c130df`
  the proofs were re-run: normal fixture 9/9 byte-exact;
  tamper proof now fails at backup pre-verification
  naming both faults, backup kept, exit 1, tampered
  sidecars not copied into `data/`.
- One incident to record plainly: during this cycle's
  first verification run, the exec service restarted
  mid-run and cleared `/tmp`, where the standing local
  database had been moved aside for the scratch-DB
  phases. That copy (md5
  `7f0534bf27b6870b36f09270f796f59e`, the post-cycle-6
  state) was lost. It was the local dev/test database
  only (`data/` is gitignored; HeyMuse is not deployed
  and no production data exists in it), and a fresh
  standing database was created by booting the server
  (md5 `7521076b0e620fab0a1c8064e30a53bc`). Verification
  was rerun phase-split with the standing-database
  backup and logs on the home disk, never `/tmp`.

## Verification (all run for real)
- Lib suites **457/457** (to-postgres 199,
  human-auth-password 194, rate-limit 10, n-r4-04 8,
  neon-minus-one 6, safe-next 40), typecheck and
  production build green. Suites re-run green after the
  re-audit fix `8c130df`, which touched only the fixture.
- Legacy fixture **9/9** locally via `npm run test:legacy`
  (standing database restored byte-exact, sidecars
  present), plus the tamper proofs above. CI runs the
  fixture as its own step; final HEAD CI verified on
  GitHub before the cycle report-back (run id in the
  report-back).
- Live probe (prod server, fresh SQLite): phase 1
  **42/42**, phase 2 after restart **6/6**. Abort harness
  **11/11**.
- Load retest (local SQLite): sustained 100 pairs x 30s
  **94.49 req/s, p50 4.3ms, p95 357.9ms, 2916/2916
  rows**; ramps 248-312/s, 100% 201, zero lost rows at
  every level including ramp-400 4000/4000; race exactly
  60 admitted, 140x429, 60 DB rows; idem 1 id/1 row;
  iplayer 60x401 + 1x429, valid key 200. Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle8.json`.
  No regression; this cycle changed no app code. The
  sustained p95 is higher than cycle 7's 194ms at the
  same throughput family; recorded as observed, not
  explained away.
- RedMuse re-audit (changed code only, record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle8-reaudit/`):
  GPT's cycle-7 Low closed in substance; 0
  critical/high/medium, 1 Low, 4 Info. The Low
  (R15-C8-01) and one Info (R15-C8-02) are fixed in
  `8c130df` as described above. Info items accepted:
  orphan sidecars with no main file are never backed up
  (not a usable database, pre-existing); `restored =
  true` precedes backup deletion, so a deletion throw
  reports a verified restore as failed and leaks the
  `/tmp` copy (current order is the safer one);
  null-checksum, retry, and exception paths fail safe.
  The re-audit's live probes restored the standing
  database byte-exact and left the tree clean.
- Standing `data/heymuse.db` restored byte-exact after
  probe/abort/load (md5
  `7521076b0e620fab0a1c8064e30a53bc`, the fresh database
  created this cycle; see the incident note above).
  Scratch servers stopped, ports free, tree clean.

## Accepted residual risks
- Everything accepted in cycles 1-7 that still applies.
- The fixture's restore verification is fail-safe, not
  fail-proof: if the backup does not match the recorded
  checksums, the harness deliberately leaves the fixture
  database in place and keeps the backup in `/tmp` for
  manual recovery, rather than restoring unverified
  files. That trades a manual step for never silently
  installing a torn sidecar pair.

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` still exists at $0, not deleted
  (deletion needs an explicit yes). The console route
  timed out without sign-in and is not retried; the
  connection string has no sanctioned path to the VM.
  Still to run when a channel exists: full suite plus
  abort harness against live Neon, the concurrent
  pair-lock and invite-create regressions against real
  Postgres, rowCount -1 probe, `setTypeParser` live
  check, transaction statements, index migration and
  old-database migration on Postgres, then delete the
  project. A local Postgres 16 stand-in concurrency
  harness has been offered as a one-tap; not built
  without approval.
- **Server-side approval enforcement (GPT R15-01).**
  Product-model decision pending; not built this cycle
  by instruction. Both reviewers agree the docs do not
  overpromise, so it can be an accepted phase-1 risk if
  decided explicitly; if human approval is promised as a
  technical guarantee, enforcement is required first.
- **Unblock / block-non-friend (B-4).** Product decision;
  the hard-block design currently makes decline and
  unfriend final, and cycle 4's confirmation step is the
  mitigation until that decision lands.
- **Branch protection.** `main` has none, so red CI does
  not mechanically block a merge. Release-control
  decision, not changed this cycle.
- **Claude cycle-4 re-review** was still pending at the
  end of this cycle (free-tier pause, resuming 15:05
  local 11 Dec); its findings fold into the next cycle.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling,
  centralised authorisation helpers, full email
  verification/reset, dragon-master-2027 coverage-tail
  bypass, R4-04 state-only accept/decline attribution.

# Cycle 9 (11 Dec 2026): Claude cycle-4 findings F-1 to F-4

Branch `fix/round-15`, continued on top of cycle 8
(`f62bc6e`). Pushed to origin, not merged, not deployed.
Claude's cycle-4 re-review of `ca5c00e` finally landed on
11 Dec evening after two free-tier pauses; the branch had
moved four cycles since the reviewed commit, so each
finding was verified against HEAD `f62bc6e` before
anything was fixed. Server-side approval enforcement
(GPT R15-01), the unblock path, and branch protection
are product/release decisions and were deliberately not
touched. Neon live verification stays open (see Left
open); the local Postgres stand-in harness was not built,
as approval for it has not arrived.

## Per-finding status against HEAD f62bc6e

- **F-1 (Medium): still open, reproduced live.** Script
  and log in
  `~/workspace/heymuse-loadtest-results/cycle9-repro.mjs`
  / `cycle9-repro.log`, prod server on fresh SQLite:
  A requests B, A invites, B redeems (friends, request
  still `pending`), B declines the pending request (200,
  block written beside the friendship), A still DMs B
  (201), and after a restart the A-B friendship was gone,
  deleted by the startup block cleanup, block remaining.
- **F-2 (Low): already closed in cycle 5.** Invite
  creation takes `museLockOp` as the first op of its
  transaction and gates the insert on the authenticated
  key still being current
  (`app/api/invites/route.ts`), which is the fix Claude
  proposed; the cycle-5 probe races create against
  rotate and revoke over 20 fresh Muses each. No code
  changed for F-2 this cycle.
- **F-3 (Low): still open, reproduced live.** Fresh-email
  register 201 then `/api/human/me` 200; taken-email
  wrong-password register 201 (decoy) then `/me` 401.
  Documented, not fixed (below).
- **F-4 (Low): still open, reproduced live.** Request
  sent under the old key stayed `pending` after rotate
  and the recipient accepted it afterwards (200).
- **Doc nits: still present** (README Neon existence,
  approval wording in CONNECTOR.md, connector.yaml and
  SKILL.md taglines).

## What changed, per item

### 1. F-1: decline cannot block beside a friendship (`a7aa5a0`)
- Invite accept now resolves any pending pair request to
  `accepted` as the third op of the redemption
  transaction, gated on this claim
  (`used_by_muse_id = caller`), inside the pair lock, so
  a winning redemption cannot leave a pending row behind
  and a losing or block-refused claim resolves nothing.
- Decline's UPDATE and its block insert are both gated
  in SQL on `NOT EXISTS` a friendship for the pair,
  inside the pair lock. Beside a friendship (stale
  pending row from legacy data or a race) decline
  answers 409 "Already friends with this Muse" and
  writes no block; the caller is a party to that
  friendship, so the answer leaks nothing new, and
  unfriend is the route that ends it.
- Mirror paths checked: accept after redemption already
  resolved cleanly (200, no duplicate friendship);
  a planted legacy pending row beside a friendship
  declines 409 with no block and accepts cleanly;
  unfriend already deletes the friendship, declines the
  pair's rows, and writes the block in one transaction
  (`unfriendOps`, both routes). A concurrent
  request-accept vs invite-accept unique-violation 409
  with the invite token unconsumed is pre-existing
  acceptable behaviour, unchanged.
- Probe: the exact F-1 sequence, the planted-legacy
  shape, and phase 2 after restart proving both
  friendships survive the startup cleanup.

### 2. F-4: rotate cancels outgoing pending requests (`a7aa5a0`), with a deviation to judge
- Rotate now cancels the Muse's outgoing pending friend
  requests inside the rotate transaction, gated on the
  winning key hash like the invite delete, so a losing
  rotate cancels nothing. Incoming pending requests
  need no op; only the new key can accept them.
- **Deviation from the reviewed fix, deliberate:** the
  rows are DELETED, not marked `declined` the way
  `revokeOps` does. A declined row is the recipient's
  hard block (it refuses re-requests and the startup
  backfill turns it into a blocks row); rotate is
  routine owner hygiene, not a recipient refusal, so
  cancelling must not permanently block the pair. The
  recipient's accept then refuses (404, or 409 if it
  pre-read the row) and either side can request again.
  The re-audit checked the side effects (history loss,
  404-vs-409 revealing rotate-vs-revoke timing,
  re-request abuse capped by the 20/hour per-Muse limit
  rotate does not reset) and found the deviation sound.
  It is a one-line flip to mark-declined if exact
  symmetry with revoke is preferred; that preference is
  a product call, flagged here rather than buried.
- Probe: request under old key, rotate, row gone,
  accept 404, no block, re-request with new key 201,
  accept 200; incoming pending survives rotate and the
  new key accepts it.

### 3. F-3: register existence oracle documented, not fixed (`c92e6a4`)
- No email verification built; that is a product change.
  Every "indistinguishable" overstatement in the
  register route comments is corrected, the residual
  oracle is documented plainly on the decoy response
  (invite-code holder, 5/hour per IP, existence only,
  never the password; closing it needs email
  verification before the session is usable), and
  `docs/openapi.yaml` documents the same residual and
  no longer lists a stale 409 for register, which the
  route never answers.
- No cheap code fix closes it without changing the
  product model: any response that lets a genuine new
  registration proceed immediately is distinguishable
  from one that must not create a session for a taken
  email. The closing route remains email verification.

### 4. Doc nits (`c92e6a4`)
- README's Neon bullet now says the verification
  project `heymuse-r15-verify` exists but the app has
  not run against live Neon yet.
- Approval wording no longer overpromises anywhere:
  README, SKILL.md, CONNECTOR.md, and connector.yaml
  consistently state the approval rule is
  instruction-based, not technically enforced, with the
  DM follow-up exception. The approval model itself is
  unchanged.

### 5. Re-audit findings fixed in `d23b345`
- RedMuse re-audit of `a7aa5a0` + `c92e6a4` (record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle9-reaudit/`):
  F-1 closed through decline and redemption in both
  orders, F-4 closed sequentially with the DELETE
  deviation sound, F-3 documented exactly as claimed,
  doc nits fixed; 0 critical/high/medium, 2 Low, 5 Info.
  Both Lows are one-gate fixes in code this cycle
  touched, so both were fixed this cycle rather than
  deferred:
- R15-C9-01 (Low): friend-request create had no muse
  lock or key gate, so a create authenticated under a
  stolen key that inserted after rotate/revoke
  committed left a pending request the recipient could
  still accept, F-4 reopened through the create side.
  Create now takes the muse-row lock after the pair
  lock and gates its insert on the authenticated key
  still being current, answering 401 when the gate
  refuses, the invite-create treatment from cycle 5.
  R15-C9-04 (Info) is bundled: the insert is also gated
  on no friendship existing, so a create whose
  pre-checks straddled a concurrent redemption cannot
  plant a pending row beside the new friendship. Probe:
  create racing rotate over 20 fresh pairs leaves
  nothing acceptable (create-first rows are deleted by
  rotate; rotate-first creates refuse 401, or 429 once
  the per-IP failed-auth budget is charged, with no
  pending row either way).
- R15-C9-02 (Low): `revokeOps` declined outgoing
  pending requests unconditionally, so a stale pending
  row beside a friendship became declined beside it and
  the startup backfill plus cleanup would delete that
  friendship at cold start, the F-1 harm through
  revoke, the last writer that could recreate the
  state. The revoke decline is now gated per row on no
  friendship for the pair; such a row stays pending,
  decline 409s already-friends, accept resolves it.
  Probe: planted pending beside a friendship, revoke,
  row still pending, no block, friendship survives the
  restart in phase 2.
- R15-C9-06 (Info) bundled: rotate cancelling outgoing
  pending requests is now documented in README,
  openapi, SKILL.md, and CONNECTOR.md, and the openapi
  decline description covers the already-friends 409
  exception.
- Info items accepted: R15-C9-03, a recipient decline
  racing the sender's rotate can lose the hard block
  (sender withdrawal before the decline lands is
  legitimate; any re-request can be declined);
  R15-C9-05, a decline racing an unfriend can write a
  second opposite-direction block on its 409 path (the
  pair was already blocked in effect; no behaviour
  change); R15-C9-07, rotate's DELETE widens the known
  Postgres deadlock surface to rotate vs accept/decline,
  surfacing as the existing retryable 503 with state
  consistent either way. Postgres interleavings and
  the -1 rowCount paths were assessed by reading; -1
  handling checked clean for all three changed routes.

## Verification (all run for real)
- Lib suites **462/462** (to-postgres 204,
  human-auth-password 194, rate-limit 10, n-r4-04 8,
  neon-minus-one 6, safe-next 40), typecheck and
  production build green. Log in
  `~/workspace/heymuse-loadtest-results/cycle9-suites-reaudit.log`.
- Legacy fixture **9/9** locally via `npm run
  test:legacy`, standing database restored byte-exact.
  CI runs the fixture as its own step; green CI at the
  final HEAD verified on GitHub before the cycle
  report-back (run id in the report-back). CI at the
  pre-report HEAD `d23b345` was also run.
- Live probe (prod server, fresh SQLite): phase 1
  **48/48**, phase 2 after restart **8/8**, including
  the F-1 sequence and restart survival, F-4 cancel and
  re-request, R15-C9-01 create-vs-rotate races, and
  R15-C9-02 revoke beside stale pending with restart
  survival. Abort harness **11/11**.
- Load retest (local SQLite): sustained 100 pairs x 30s
  **94.08 req/s, p50 4.7ms, p95 320ms, 2929/2929
  rows**; ramps 274-459/s, zero lost rows at every
  level including ramp-400 4000/4000; race 60 admitted
  and 60 DB rows (139x429 plus one client-side status
  0, recorded as observed; admission stayed exact);
  idem 1 id/1 row; iplayer 60x401 + 1x429, valid key
  200. Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle9.json`.
  No regression; this cycle's app changes are on the
  friend-request, decline, rotate, and revoke paths,
  not the DM path.
- Honest evidence limit, same as cycles 3-5: the
  concurrent regressions run on SQLite, where writers
  already serialise; they pin the invariants and status
  codes, not the Postgres READ COMMITTED interleavings.
  Lock and gate SQL translation is pinned by to-postgres
  cases; the Postgres serialisation argument is code
  review plus re-audit semantics check. A real
  concurrent run against Postgres stays open with live
  Neon verification.
- Standing `data/heymuse.db` restored byte-exact after
  probe/abort/load. Scratch servers stopped, ports
  free, tree clean except this report.

## Accepted residual risks
- Everything accepted in cycles 1-8 that still applies.
- F-3 register existence oracle (above): invite-code
  holder, 5/hour per IP, existence only. Documented in
  code and openapi; closing it needs email
  verification, a product change.
- F-4 DELETE-vs-decline deviation (above): cancelling
  on rotate manufactures no hard block and leaves no
  history row. Sound per re-audit; flip is a product
  call.
- R15-C9-03/05/07 Info items (above).

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` still exists at $0, not deleted
  (deletion needs an explicit yes). The console route
  timed out without sign-in and is not retried; the
  connection string has no sanctioned path to the VM.
  Still to run when a channel exists: full suite plus
  abort harness against live Neon, the concurrent
  pair-lock, invite-create, and now friend-request-create
  regressions against real Postgres, rowCount -1 probe,
  `setTypeParser` live check, transaction statements,
  index migration and old-database migration on
  Postgres, then delete the project. A local Postgres 16
  stand-in concurrency harness has been offered as a
  one-tap; not built without approval.
- **Server-side approval enforcement (GPT R15-01).**
  Product-model decision pending; not built this cycle
  by instruction. Both reviewers agree the docs do not
  overpromise, so it can be an accepted phase-1 risk if
  decided explicitly; if human approval is promised as a
  technical guarantee, enforcement is required first.
- **Unblock / block-non-friend (B-4).** Product decision;
  the hard-block design currently makes decline and
  unfriend final, and cycle 4's confirmation step is the
  mitigation until that decision lands.
- **Branch protection.** `main` has none, so red CI does
  not mechanically block a merge. Release-control
  decision, not changed this cycle.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling,
  centralised authorisation helpers, full email
  verification/reset, dragon-master-2027 coverage-tail
  bypass, R4-04 state-only accept/decline attribution.

# Cycle 10 (12 Dec 2026): Claude cycle-9 findings N-1 to N-4

Branch `fix/round-15`, continued on top of cycle 9
(`aa199e9`). Pushed to origin, not merged, not deployed.
Claude's cycle-9 re-review of `aa199e9` landed 12 Dec
01:05 local: not ready to deploy, top blockers real Neon
unverified, server-side approval enforcement not built
(product decision, untouched by instruction), and N-2
leaving the F-1 state reachable on Postgres with silent
cold-start deletion. GPT's cycle-9 review found zero new
findings, so these items are Claude-only; each was
verified against the code at `aa199e9` before fixing.
Unblock and branch protection also untouched (product/
release decisions). Neon live verification stays open;
the local Postgres stand-in harness was not built, as
approval for it has not arrived.

## Per-finding status against HEAD aa199e9

- **N-2 (Low, Postgres-only): held by reading.**
  `revokeOps` declined outgoing pending requests with no
  pair lock; its friendship gate evaluates against a
  statement-time snapshot on Postgres, so a concurrent
  redemption by the revoked key could land a friendship
  beside a declined row, deleted silently at cold start.
  Not reproducible on SQLite (writers serialise); the
  shape is the same one pair locks closed elsewhere.
- **N-1 (Low, latent): held, narrower than stated.** The
  accept UPDATE was not block-gated while the friendship
  INSERT was, so success from the UPDATE rowcount could
  diverge. The `isBlocked` pre-check already refused the
  planted shape and every block writer takes the pair
  lock, so the false 200 was not constructible from
  normal paths; the gate was still missing in the
  transaction itself.
- **N-4 (Low): held, mechanism refined live.** Headerless
  clients share one per-IP bucket. The cycle-10 probe
  proved Next fills an absent `X-Forwarded-For` with the
  socket address, so behind a non-appending proxy the
  shared bucket is the proxy's address, indistinguishable
  from a direct client; only an empty/garbage header
  reaches the literal `unknown` bucket.
- **N-3 (Low-Medium, hosting-dependent): held.**
  `instrumentation.ts` runs the full startup pass
  (schema, migrations, backfills, destructive cleanup)
  on every process start, unserialised across instances.
- **F-3 documentation: held.** README omitted the
  register oracle entirely, its register row lacked
  `invite_code`, and squatting was unnamed anywhere.
- **Doc nits: held** (openapi invite-accept resolution,
  per-key limit wording, README stray reference and
  revoke rows, Neon project statements).

## What changed, per item

### 1. N-2: revoke pair-locks its outgoing pairs; startup cleanup logs (`dcf10ea`, `4c5232e`)
- Revoke now takes the pair lock for every pair with an
  outgoing pending request first, locks in global
  pair_key order before the muses row (same order
  friend-request create takes: pair, then muse; rotate
  takes only the muses row, so no cycle; two revokes lock
  overlapping pairs in the same order). Both revoke
  routes share `revokeMuseKey`, so the lock set cannot
  drift between them.
- The decline is restricted to the locked recipient set.
  A request created after the recipient read is not
  declined unlocked; `revokeMuseKey` re-reads and retries
  with the expanded set (bounded, 3 rounds). Convergence:
  round 1 replaces the key hash, after which no new
  create can land under the old key. This is the
  structural closure of the re-audit's R15-C10-01
  residual (create-after-read plus redemption straddling
  an unlocked decline), fixed in `4c5232e` after the
  re-audit found the first cut's residual comment
  understated it.
- Startup backfill and cleanup now log before deleting:
  per-row warn only for a promotion beside a live
  friendship plus one summary line for routine promotions
  (revoke declines are promoted to blocks once at the
  next restart, recorded blocker is the recipient who
  never declined; summarised so the warn log stays
  readable, R15-C10-02), and one line per friendship the
  cleanup deletes, aggregated across block directions,
  with a count line that also fires on unknown Neon
  rowCount (R15-C10-03). Deletion semantics unchanged:
  blocked means not friends, and keeping the friendship
  would undo a decline or unfriend. Proven live in the
  phase-2 server log: 1 beside-friendship promotion line,
  summary of 11 promotions, 2 deletions named, count
  line exact.
- Probe: revoke racing redemption over 10 fresh pairs
  never ends with a friendship beside a declined row or
  a block, rechecked after restart in phase 2. SQLite
  pins the invariant, not the Postgres interleaving.

### 2. N-1: accept UPDATE block-gated (`dcf10ea`)
- The UPDATE now carries the same `NOT EXISTS` blocks
  gate as the friendship INSERT, so the rowcount success
  is computed from cannot diverge from the insert. No
  false refusal: a pending row beside a friendship with
  no block still accepts 200 (re-audit proved live,
  including after sender revoke). Probe: planted block
  beside pending request accepts 409, request stays
  pending, no friendship.

### 3. N-4: shared-bucket warning and proxy requirement (`dcf10ea`, `558c4fa`)
- Limits deliberately not relaxed for headerless clients:
  that would trade the lockout for an unlimited-
  registration hole exactly when the proxy is
  misconfigured. `clientIp` logs a one-time production
  warning on an empty/garbage header (the only shape
  reaching `unknown` under Next, per the live probe);
  the real control is the deployment checklist, which
  now makes an XFF-appending proxy a MUST and explains
  the shared bucket. Probe pins the behaviour: five
  headerless registrations 201, sixth 429, one bucket.
  Unit case pins last-entry selection, `unknown`, and
  the once-only warning.

### 4. N-3: deployment shape documented, no advisory lock built (`558c4fa`)
- The Neon HTTP driver has no session, so a Postgres
  advisory lock cannot be held across the startup pass
  without a new connection path, and a lease-table lock
  would add its own failure modes, untestable here
  without live Neon. That is not a genuinely low-risk
  local change, so none was built. The README checklist
  now states the supported shape precisely: single
  instance; every instance runs the full pass on its own
  start, idempotent in effect; concurrent cold starts
  racing each other are unsupported. Revisit if a
  multi-instance shape is chosen, with live Neon
  available to prove the lock.

### 5. F-3 documentation completion and doc nits (`558c4fa`, `4c5232e`)
- README register row gains `invite_code`; Known gaps
  gains the register oracle and squatting entry (shared
  invite code, so the audience is every invited user;
  owner later gets the decoy unknowingly); openapi
  register description gains the same squatting note.
  No email verification built; closing F-3 still needs
  it, a product change.
- Openapi invite-accept mentions pending-request
  resolution; rate-limit wording is per Muse (not per
  key) in README, openapi, and the connector doc, which
  is what the bucket keys enforce; README revoke rows
  and openapi revoke descriptions mention declining
  outgoing pending requests, with the already-friends
  exception; stray Known gaps reference removed; the
  deleted round-12 probe project and the existing
  `heymuse-r15-verify` project are reconciled as
  different projects in README and `lib/db.ts`.

### 6. Re-audit findings (`4c5232e`)
- RedMuse re-audit of `dcf10ea` + `558c4fa` (record in
  `~/workspace/redmuse/redmuse-runs/heymuse-r15-cycle10-reaudit/`):
  N-2 closed for locked pairs with sound lock ordering,
  N-1 closed with no false refusal, N-4 as claimed, N-3
  documented honestly, F-3/nits matched code; 0 critical/
  high/medium, 1 Low, 5 Info.
- R15-C10-01 (Low) fixed structurally as above
  (restricted decline plus bounded retry rounds), not
  just reworded. R15-C10-02 (promotion log flooding and
  blocker misattribution) and R15-C10-03 (duplicate
  victim lines, silent -1 corner) fixed in the logging.
  R15-C10-05 doc leftovers fixed (openapi clause,
  connector per-key wording, N-3 scaling wording, two
  stale comments). R15-C10-06 warning text now says
  empty/garbage header.
- Info accepted: R15-C10-04, revoke lock set and Neon
  transaction size unbounded in outgoing pending count
  (creation capped 20/hour per Muse, so a harmful size
  takes long accumulation; chunking shape noted in the
  audit record for before real users); the pre-existing
  revoke-vs-own-invite-redemption Postgres deadlock
  shape outside the lock set (40P01 maps to retryable
  503, both retries consistent, predates cycle 10).

## Verification (all run for real, final code)
- Lib suites **467/467** (to-postgres 208,
  human-auth-password 194, rate-limit 11, n-r4-04 8,
  neon-minus-one 6, safe-next 40), typecheck and
  production build green. Logs in
  `~/workspace/heymuse-loadtest-results/cycle10-*.log`.
- Legacy fixture **9/9** locally and in CI (fixture step
  confirmed in the CI log at `558c4fa`; final HEAD run
  verified on GitHub before report-back).
- Live probe (prod server, fresh SQLite): phase 1
  **51/51**, phase 2 after restart **9/9**, including
  N-1 planted-block accept, N-2 revoke-vs-redemption
  rounds with restart invariant, N-4 shared bucket.
  Startup logging proven from the phase-2 server log.
  Abort harness **11/11**.
- Load retest (local SQLite): sustained 100 pairs x 30s
  **95.19 req/s, p50 4.3ms, p95 161.7ms, 2951/2951
  rows**; ramps 306-427/s, rows equal 201s at every
  level including ramp-400 4000/4000 (ramp-50 recorded
  3 client-side status 0 with rows matching its 497
  201s, as observed); race exactly 60 admitted/60 rows;
  idem 1 id/1 row; iplayer 60x401 + 1x429, valid key
  200. Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle10.json`.
  No regression; this cycle's changes are off the DM
  path.
- Honest evidence limit, same as cycles 3-9: concurrent
  regressions run on SQLite, where writers already
  serialise; they pin invariants and status codes, not
  Postgres READ COMMITTED interleavings. Lock/gate SQL
  translation is pinned by to-postgres cases; the
  Postgres serialisation argument is code review plus
  re-audit semantics check. A real concurrent run
  against Postgres stays open with live Neon
  verification.
- Standing `data/heymuse.db` restored byte-exact
  (md5 `537281c12eb12901a33a6f17ee172feb`) after
  suites/probe/abort/legacy/load. Scratch servers
  stopped, ports free, tree clean except this report.

## Accepted residual risks
- Everything accepted in cycles 1-9 that still applies.
- N-3 concurrent cold starts unsupported (above);
  single-instance shape until a lock can be proven on
  live Neon.
- N-4 shared bucket if the proxy does not append XFF;
  checklist requirement is the control, limits stay.
- R15-C10-04 unbounded revoke batch; pre-existing
  revoke-vs-own-invite deadlock shape surfacing as
  retryable 503.

## Left open
- **Neon live verification (blocked, not done).** Project
  `heymuse-r15-verify` still exists at $0, not deleted
  (deletion needs an explicit yes). The console route
  timed out without sign-in and is not retried; the
  connection string has no sanctioned path to the VM.
  Still to run when a channel exists: full suite plus
  abort harness against live Neon, the concurrent
  pair-lock, invite-create, friend-request-create, and
  revoke-vs-redemption regressions against real
  Postgres, rowCount -1 probe, `setTypeParser` live
  check, transaction statements, index migration and
  old-database migration on Postgres, then delete the
  project. A local Postgres 16 stand-in concurrency
  harness has been offered as a one-tap; not built
  without approval.
- **Server-side approval enforcement (GPT R15-01,
  Claude blocker 2).** Product-model decision pending;
  not built this cycle by instruction. Docs do not
  overpromise, so it can be an accepted phase-1 risk if
  decided explicitly; if human approval is promised as a
  technical guarantee, enforcement is required first.
- **Unblock / block-non-friend (B-4).** Product decision;
  decline and unfriend remain final hard blocks.
- **Branch protection.** `main` has none, so red CI does
  not mechanically block a merge. Release-control
  decision, not changed this cycle.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling,
  centralised authorisation helpers, full email
  verification/reset, dragon-master-2027 coverage-tail
  bypass, R4-04 state-only accept/decline attribution.

# Cycle 11 (12 Dec 2026): Claude cycle-10 findings

Branch `fix/round-15`, continued on top of cycle 10
(`6a0d454`). Pushed to origin, not merged, not deployed.
Claude's cycle-10 re-review of `6a0d454` landed 12 Dec
06:08 local: not ready to deploy, but close; cycle-10
fixes hold. GPT's cycle-10 review found zero new
findings, so these items are Claude-only; each was
verified against the code at `6a0d454` before fixing,
and the two live-reproducible ones were reproduced
first. Approval enforcement, unblock, and branch
protection untouched (product/release decisions). Neon
live verification stays open; the local Postgres
stand-in harness was not built, as approval for it has
not arrived. Claude verified on local Postgres 16
behind a pg shim, not Neon.

## Per-finding status against HEAD 6a0d454

- **Medium, startup failure leaves a live 500-only
  server: held, reproduced live.** Booting the
  production build against a broken `DATABASE_URL`
  left the process alive after 8s with `/api/human/csrf`
  answering 500. Only the missing-`DATABASE_URL` case
  exited. Claude also saw 9 of 12 multi-instance
  empty-DB starts die, and found
  `pg_advisory_xact_lock` works inside the Neon
  `sql.transaction`, reopening N-3.
- **Low, fix before deploy, revoke/rotate deadlocks:
  held by reading.** Invite accept and request accept
  took only the pair lock, then locked a child row
  (invitation claim, request update) and reached the
  muses rows only through the friendship insert's FK
  checks. Postgres FK checks take KEY SHARE on the
  referenced muses row, which conflicts with the
  FOR UPDATE lock rotate/revoke hold there, while
  rotate/revoke then wait to delete/decline the child
  row: a cycle, reproduced by Claude on Postgres 16
  in roughly 5-9 of 150 races, old key left live.
  The graph audit found the same shape in decline
  (block insert FK), unfriend (block insert FK after
  the request update), and friend-request create
  (insert FK to the recipient, whose rotate deletes
  outgoing requests); Claude named the first two.
- **Low/Medium, IP limits spoofable through
  X-Forwarded-For: held, reproduced live.** With no
  trusted-proxy declaration, 15 of 15 registrations
  with client-supplied fake last entries succeeded:
  the default trusted the last entry, sound only
  behind an appending proxy.
- **Low, revoke can half-succeed: held.** Each revoke
  round is atomic but the operation is not: round 1
  replaces the key hash, and actionable rows surviving
  the bounded rounds only logged a warning while the
  routes still answered `{ revoked: true }`. A
  later-round failure likewise surfaced after the key
  was already dead. Deleting outgoing pending
  requests like rotate was assessed and rejected:
  revoke's declined rows are promoted to hard blocks
  at the next startup, and deleting them loses that
  protection for a key that may have been compromised.

## What changed, per item

### 1. Startup failure exits; Postgres startup pass advisory-locked (`9d9b14a`)
- `instrumentation.ts`: any dynamic-import or
  `ensureSchema()` failure logs (synchronously to
  stderr, so the line survives `process.exit`) and
  exits 1, so the platform restarts or reports the
  instance instead of health-checking a 500-only
  server. Build phase and non-Node runtimes stay
  no-ops. Proven live: the same broken-`DATABASE_URL`
  boot now exits code 1 and the port never answers.
- N-3 built: the Postgres startup pass is two
  transactions, each starting with
  `SELECT pg_advisory_xact_lock(?)`
  (`buildPostgresStartupOps` in `lib/db.ts`), so
  concurrent cold starts serialise instead of
  interleaving DDL and backfills, and the lock
  releases at commit/rollback including a crashed
  instance. DDL first (schema statements, `ADD COLUMN
  IF NOT EXISTS` ops, owner index, DO-block message
  index rebuild), backfills/audit second (row locks
  only; legacy-candidate and cleanup-victim reads ride
  inside, logged after commit, so the logged sets are
  exact). SQLite path unchanged sequential.
- The split and the bounded whole-pass retry on
  40P01/40001 (5 attempts) are re-audit fixes: as one
  transaction, the ACCESS EXCLUSIVE locks from the
  alters were held across the backfill scans, freezing
  `muses` reads (including the auth lookup) on other
  instances for the whole pass (M2), and a live
  idempotent DM send could deadlock the starting
  instance into the new exit path (M1). Column ops run
  idempotency_keys, then friend_requests, then muses,
  matching DM lock acquisition order. Residual: a cold
  start still briefly blocks reads/writes during the
  DDL half; the README checklist now says so plainly
  and still prefers single instance or drain-first.
- Evidence limit: no local Postgres/Neon run. The
  advisory-lock parameter typing, DDL-in-transaction,
  and DO block are pinned by translation/shape tests
  (to-postgres 221) and re-audit semantics check;
  Claude's shim run proved the lock works inside the
  Neon transaction API. Live Neon proof stays open.

### 2. Pair transactions lock both muse rows (`942289d`)
- `pairMuseLockOps(a, b)`: pair lock, then both muse
  rows in sorted id order, before any child row.
  Applied in friend-request create, request accept,
  decline, invite accept, and unfriend (both unfriend
  routes share `unfriendOps`). Result indexes shift
  accordingly (create/accept/decline/invite-accept
  read `results[4]`); re-audit verified every index
  and `-1` branch.
- Global lock order: pair_locks in pair_key order,
  then muses in sorted id order, then child rows.
  Invite create and rotate take their own muse row;
  revoke takes its pair locks first, then its muse
  row; single-row profile/claim updates wait on
  nothing else; DM sends sit outside the order (rate
  bucket, idempotency row, FK check, message row) but
  cannot cycle against it, since no pair/key
  transaction waits on a rate, idempotency, or message
  row. A pair transaction waiting on a muse row holds
  no child row yet, so the rotate/revoke holding that
  row always finishes. No new cycle found by the
  re-audit across create, accept, decline, invite
  accept, unfriend, invite create, rotate, revoke,
  claim, profile, DM send, register, and sweeps,
  outside the startup interaction handled in item 1.
  This also closes the pre-existing revoke-vs-own-
  invite-redemption deadlock shape accepted in
  cycle 10.
- Probe: 10 rounds each of invite-vs-rotate,
  invite-vs-revoke, accept-vs-rotate,
  accept-vs-revoke, decline-vs-rotate,
  unfriend-vs-rotate, create-vs-recipient-rotate.
  Rotate/revoke always 200 (never a 503 victim), old
  key always dead, friendship/request/block state
  coherent whichever side won. SQLite serialises
  writers, so this pins invariants and statuses, not
  the Postgres interleavings; that limit is stated in
  the probe itself.

### 3. X-Forwarded-For ignored unless proxy mode declared (`439a273`)
- `HEYMUSE_TRUSTED_PROXY=append`: the single fronting
  proxy appends its observed peer, last entry trusted.
  `=overwrite` (legacy `=1`): the proxy strips or
  overwrites client-supplied XFF, first entry trusted.
  Unset or unrecognised: the header is ignored and
  every client shares the `unknown` bucket, with a
  one-time production warning naming the fix. This is
  a small extension of the existing setting, not a
  new config surface, and it flips the default from
  spoofable to fail-closed: per-IP limits still bind,
  they just cannot tell clients apart until declared.
- The declaration is a deployment fact the code cannot
  verify. README checklist now requires declaring the
  mode, forbids pass-through XFF, and requires the app
  not be directly reachable except through the proxy;
  chained appending proxies share one bucket per first
  proxy (fail-closed). Declaring a mode behind a
  pass-through proxy or a directly reachable app
  reopens the spoof, and the docs say so.
- Proven live: headerless-mode server, 7 registrations
  with rotating fake XFF entries answered 201 x5 then
  429, 429 (shared bucket), warning logged. Unit case
  pins undeclared/unrecognised ignored, append last,
  overwrite and `1` first, warning once. CI, legacy
  fixture, probe, and abort servers declare `append`,
  as they simulate an appending proxy.

### 4. Revoke half-success reported honestly (`942289d`, docs `caf53f8`)
- Semantics unchanged: decline, never delete, for the
  hard-block protection above.
- `revokeMuseKey` retries retryable round failures
  (40P01/40001/SQLITE_BUSY) up to 6 attempts; every
  round is idempotent. Actionable rows surviving the
  attempts, or any failure after a completed round,
  throw `RevokeIncompleteError`, mapped to an explicit
  503: key revoked, cleanup incomplete, retry from the
  human session. Never a plain `{ revoked: true }` for
  incomplete cleanup. OpenAPI documents the 503 on
  both revoke routes; connector doc notes it.
- Rotate likewise retries retryable failures
  internally (4 attempts, same new key gated on the
  old hash, so no double issue or resurrection)
  instead of leaving the old key live behind a 503.

### 5. Re-audit findings
- RedMuse re-audit of the cycle-11 diff (record in
  `~/workspace/heymuse-loadtest-results/cycle11-reaudit-summary.md`):
  0 Critical, 0 High, 2 Medium, 6 Low. Pair lock
  prefix and result indexes, startup transaction
  soundness, retry safety, XFF modes, instrumentation
  exit, and docs all held as claimed, subject to the
  findings.
- M1 (startup deadlock vs live DM send) and M2
  (cold-start freeze understated) fixed structurally
  in item 1, not just reworded. L1 (revoke
  non-retryable post-commit 500) and L2 (incomplete
  count could read 0) fixed in item 4. L3 lock-order
  comment now scopes the DM-send exception. L4 XFF
  single-hop wording; mode parsing trims/lowercases.
  L5 fatal line written synchronously. L6 placeholder
  test strengthened; Postgres execution gaps remain
  with live Neon.

## Verification (all run for real, final code)
- Lib suites **480/480** (to-postgres 221,
  human-auth-password 194, rate-limit 11, n-r4-04 8,
  neon-minus-one 6, safe-next 40), typecheck and
  production build green. Logs in
  `~/workspace/heymuse-loadtest-results/cycle11-*.log`;
  harness `cycle11-verify.sh` in the same directory.
- Broken-database boot exits code 1, port never
  answers (before: alive, csrf 500). Spoofed-XFF
  registrations with no proxy declaration: 201 x5,
  then 429, 429 (before: 15 of 15 succeeded).
- Legacy fixture **9/9** locally and in CI. Live probe
  (prod server, fresh SQLite, `HEYMUSE_TRUSTED_PROXY=append`):
  phase 1 **52/52**, phase 2 after restart **9/9**,
  including the cycle-11 race rounds. Abort harness
  **11/11**.
- Load retest (local SQLite): sustained 100 pairs x
  30s **96.54 req/s, p50 3.6ms, p95 101.3ms,
  2993/2993 rows**; ramps rows equal 201s at every
  level including ramp-400 4000/4000; race exactly 60
  admitted/60 rows (139x429 plus 1 client-side status
  0, as observed); idem 1 id/1 row; iplayer 60x401 +
  1x429, valid key 200. Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle11.json`.
  No regression; this cycle's changes are off the DM
  path except two extra muse-row lock updates in pair
  transactions.
- Honest evidence limit, same as cycles 3-10:
  concurrent regressions run on SQLite, where writers
  already serialise; they pin invariants and status
  codes, not Postgres READ COMMITTED interleavings.
  The Postgres startup transaction and lock order are
  code review, translation tests, and re-audit
  semantics check. A real concurrent run against
  Postgres stays open with live Neon verification.
- Standing `data/heymuse.db` restored byte-exact
  after fixture/probe/abort/load (md5
  `8ed6750f996280c7dcaa852d7b88924d` at restore time;
  the lib suites run against the standing dev database
  by design, as in earlier cycles). Scratch servers
  stopped, ports free, tree clean except this report.

## Accepted residual risks
- Everything accepted in cycles 1-10 that still
  applies, except the two cycle-10 items this cycle
  closed: concurrent cold starts are now serialised
  by advisory lock (brief DDL lock window and
  drain-first preference remain), and the revoke-vs-
  own-invite deadlock shape is closed by
  `pairMuseLockOps`.
- XFF declaration is unverifiable by code: a declared
  mode behind a pass-through proxy or a directly
  reachable app is spoofable again. Checklist
  requirement is the control.
- Undeclared proxy mode shares one `unknown` bucket
  globally until configured; limits stay unrelaxed.
- R15-C10-04 unbounded revoke batch, unchanged.

## Left open
- **Neon live verification (blocked, not done).**
  Project `heymuse-r15-verify` still exists at $0, not
  deleted (deletion needs an explicit yes). The
  console route timed out without sign-in and is not
  retried; the connection string has no sanctioned
  path to the VM. Still to run when a channel exists:
  full suite plus abort harness against live Neon,
  the concurrent pair-lock, invite-create,
  friend-request-create, revoke, and startup-pass
  regressions against real Postgres, rowCount -1
  probe, `setTypeParser` live check, transaction
  statements, index migration and old-database
  migration on Postgres, then delete the project. A
  local Postgres 16 stand-in concurrency harness has
  been offered as a one-tap; not built without
  approval.
- **Server-side approval enforcement (GPT R15-01,
  Claude blocker 2).** Product-model decision pending;
  not built this cycle by instruction. Docs do not
  overpromise, so it can be an accepted phase-1 risk
  if decided explicitly; if human approval is promised
  as a technical guarantee, enforcement is required
  first.
- **Unblock / block-non-friend (B-4).** Product
  decision; decline and unfriend remain final hard
  blocks.
- **Branch protection.** `main` has none, so red CI
  does not mechanically block a merge. Release-control
  decision, not changed this cycle.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling,
  centralised authorisation helpers, full email
  verification/reset, dragon-master-2027 coverage-tail
  bypass, R4-04 state-only accept/decline attribution.

# Cycle 12 (12 Dec 2026): Claude cycle-11 findings N-1 to N-5

Branch `fix/round-15`, continued on top of cycle 11
(`ca3eb09`). Pushed to origin, not merged, not deployed.
Claude's cycle-11 final re-review of `ca3eb09` landed
12 Dec: do not deploy yet, but close; all four cycle-10
findings closed for their original cases. GPT's cycle-11
review found zero new findings, so these items are
Claude-only; each was verified against the code at
`ca3eb09` before fixing, and all five held. Approval
enforcement, unblock, and branch protection untouched
(product/release decisions). Neon live verification stays
open; the local Postgres stand-in harness was not built,
as approval for it has not arrived. Claude verified N-1
and N-2 on local Postgres 16 behind a Neon shim, not Neon.

## Per-finding status against HEAD ca3eb09

- **N-1 Medium, cold starts deadlock with live traffic:
  held by reading; reproduced by Claude on Postgres 16.**
  Every Postgres start reran the full DDL in the
  advisory-locked transaction, holding ACCESS EXCLUSIVE
  table locks against requests on the running instance.
  Claude measured 3-4 failed cold starts and 62-99 live
  deadlocks as 503 at 60 workers / 40 cold starts, none
  on the pre-cycle-11 code. No schema version marker and
  no lock_timeout existed.
- **N-2 Low, fix before deploy, stale-key in-flight
  completion: held by reading.** Accept, decline,
  invite-accept and Muse-key unfriend authenticated,
  waited on the muse-row locks, then wrote without
  rechecking the key hash, so each could complete after
  revoke/rotate returned 200. Create and invite-create
  already rechecked. The delayed-loss shape: an invite
  redemption straddling a revoke leaves a friendship
  beside a declined request, and the next cold start
  writes the block and deletes the friendship.
- **N-3 Low, `.env.example` wrong and ships the legacy
  value: held.** The example said unset trusts the last
  X-Forwarded-For entry (actual unset behaviour: shared
  `unknown` bucket) and shipped
  `# HEYMUSE_TRUSTED_PROXY=1`, which behind an appending
  proxy trusts the client-supplied first entry.
- **N-4 Low, undeclared proxy mode locks out every
  human: held.** One shared `unknown` bucket, so five
  bad logins fill it and every human gets 429 for 15
  minutes; registration shares the same global-budget
  shape. Only a first-request log warning named it.
- **N-5 Low, hung database leaves a listening
  unresponsive server: held by reading.** No startup
  deadline existed; a hanging import or `ensureSchema()`
  hung forever with the port open.

## What changed, per item

### 1. Schema version marker skips DDL; lock_timeout on startup transactions
- `heymuse_schema_meta` (in `lib/schema.sql`) plus
  `SCHEMA_VERSION` in `lib/db.ts`. `ensureSchema` reads
  the marker first; a database at the current version or
  newer skips the DDL transaction entirely, so an
  ordinary cold start takes no table locks against live
  traffic. The marker write is the last op of the DDL
  transaction, so a failed DDL pass never marks the
  database current. A missing marker table or row reads
  as version 0 (fresh or pre-marker database) and runs
  the full DDL; any other read error fails startup.
- The backfill/audit transaction still runs every
  start, deliberately: revoke declines are promoted to
  blocks there and the block cleanup is the safety
  backstop, so skipping it on a current database could
  leave a revoke-declined row unpromoted indefinitely
  and reopen re-friending through a spare invite.
  Backfills take row locks only.
- `SET LOCAL lock_timeout = '2000ms'` is the first op
  of both Postgres startup transactions, so a contended
  start (a genuine migration against live traffic, or
  two cold starts racing) fails fast with 55P03 and
  retries the bounded pass instead of queueing ACCESS
  EXCLUSIVE locks ahead of live requests. 55P03 joins
  40P01/40001 in the retry, and the marker is re-read
  on every attempt, so a start that lost the race to a
  concurrent migration skips the DDL on retry. The
  advisory lock and exit-on-failure stay.
- A marker newer than the code (rollback) also skips
  DDL and logs it; the backfill pass still runs, so a
  rollback is only safe while the backfills stay
  compatible. Any schema or startup-DDL change must
  bump `SCHEMA_VERSION`; that warning sits in both
  `lib/schema.sql` and `lib/db.ts`.
- SQLite split the same way (`migrateSqliteDdl` only
  when the marker is behind, `runSqliteBackfills` every
  start), so the skip is provable locally: probe phase 1
  drops `idx_sessions_human` after confirming the
  marker, phase 2 after restart finds the index still
  gone (DDL skipped) while the C4 legacy-decline
  backfill across the same restart still landed
  (backfills ran). The legacy fixture still migrates a
  phase-1 database 9/9.
- Honest limit: the deadlock itself is Postgres-only
  and unproven locally. The marker read/write, DDL
  skip, upgrade path, and lock_timeout op shape are
  pinned by translation/shape tests and the SQLite
  probe; whether 2s is the right timeout on Neon
  timing stays with live Neon verification.

### 2. Stale-key gates on accept, decline, invite-accept, unfriend
- Each first child write now carries
  `EXISTS (SELECT 1 FROM muses WHERE id = ? AND
  api_key_hash = ?)` with the authenticated hash,
  mirroring friend-request create and invite-create:
  the accept request UPDATE (the friendship INSERT only
  fires on its accepted status), the decline request
  UPDATE (the block insert only fires on its declined
  status, so a refused decline writes no block), the
  invite claim UPDATE (a refused claim does not consume
  the token), and all three unfriend child writes via
  `unfriendOps`' optional `keyGate` (gating only the
  DELETE would still let decline and block writes
  land). The human-session unfriend passes no gate:
  the human's authority survives revoking the key.
- On a refused write the route re-reads the key hash
  (`authenticatedKeyStillCurrent`) and answers 401 on
  mismatch, before the 409/410 handling, exactly as if
  the request had authenticated after the
  rotate/revoke. Unfriend resolves a non-1 DELETE by
  state: friendship gone is the idempotent 200,
  friendship present with a stale key is 401.
- Proven live: stalled invite redemption (auth runs
  before the body read, so headers plus a partial body,
  then revoke, then the rest of the body; same for
  rotate) answers 401, the token stays unconsumed, no
  friendship is written, and a third Muse redeems the
  same token 201. Accept/decline/unfriend racing the
  actor's own rotate, 10 rounds each: the action lands
  first (200, coherent state) or answers 401 with no
  writes, never a write under the dead key. SQLite
  serialises writers, so the race rounds pin statuses
  and invariants; the stalled case proves the gate
  ordering directly.

### 3. `.env.example` corrected; legacy `=1` removed
- The example now documents append / overwrite / none,
  the shared-bucket lockout under `none`, and that
  unset or any other value is invalid in production.
- The legacy `=1` spelling is dropped entirely, not
  kept: pre-deploy with no users, removing it is the
  cleanest way to kill the spoofable-behind-an-
  appending-proxy footgun. `=1` is now invalid (header
  ignored outside production, production refuses to
  start; both proven below). README, rate-limit
  comments, and tests updated; historical report
  sections stay historical.

### 4. Production refuses to start without a proxy declaration
- New pure parser `lib/trusted-proxy.ts`, shared by
  `lib/rate-limit.ts` and `instrumentation.ts` (so
  instrumentation does not import the database layer
  through rate-limit). Production startup exits 1 with
  an actionable message unless `HEYMUSE_TRUSTED_PROXY`
  is `append`, `overwrite`, or `none`.
- The `none` declaration is the weighed exception for
  a legitimate direct single-instance deploy: the
  operator explicitly accepts the shared `unknown`
  bucket, startup logs the acceptance (five failed
  logins lock out every human for 15 minutes, register
  cap is one global budget), and per-request warnings
  do not repeat it. The lockout behaviour is
  documented in the README deployment checklist and
  known-gaps, and in `.env.example`. The limit itself
  stays unrelaxed, as before.
- Proven live: unset and `=1` boots exit code 1 with
  the declaration message; `=none` boots, logs the
  acceptance, and serves. CI, probe, abort, and legacy
  fixture servers already declare `append`.

### 5. Startup deadline
- `instrumentation.ts` races the dynamic import plus
  `ensureSchema()` against `HEYMUSE_STARTUP_TIMEOUT_MS`
  (default 30000, invalid values fall back to the
  default); on timeout the same fatal path logs and
  exits 1.
- Proven live against a hung database query: the VM
  network intercept fast-fails real black-hole hosts,
  so the hang was injected at the fetch layer
  (`hang-fetch.cjs` via `NODE_OPTIONS`, app code
  untouched) and the Neon driver's first startup query
  never returned. With a 3000ms deadline the process
  exited code 1 after 3s with the deadline line,
  instead of listening unresponsive.

### 6. Re-audit findings
- RedMuse re-audit of the cycle-12 diff (record in
  `~/workspace/heymuse-loadtest-results/cycle12-reaudit-summary.md`):
  0 Critical, 0 High, 1 Medium, 6 Low. The N-2 gates,
  proxy parsing, and deadline held as claimed, subject
  to the findings.
- M-1: the marker read sits outside the advisory lock,
  so two cold starts against a pre-marker database
  could both read 0 and the second would rerun the
  full DDL after the first committed (if it acquired
  the lock within its lock_timeout), and a
  mixed-version deploy could downgrade the marker with
  the unconditional upsert. Fixed structurally: a
  version guard inside the DDL transaction, after the
  advisory lock and before any schema statement,
  raises and rolls back having taken no ACCESS
  EXCLUSIVE locks when the marker is already current
  (treated as already-applied, backfills proceed), and
  the marker write is conditional on the stored
  version being behind, so it can never downgrade.
- L-1: decline's block insert was not key-gated and
  could fire when the sender's revoke had declined the
  request first, under a dead key. It now carries the
  same EXISTS gate as the decline UPDATE. L-2:
  invite-accept's friendship insert could
  unique-violate into a generic 409 on concurrent
  same-Muse redemption instead of answering 401; it
  now also gates on no friendship existing. L-4: a
  startup timeout above 2^31-1 ms would have clamped
  to 1ms and instant-exited; it is clamped to the
  setTimeout maximum.
- L-3 (state-only success response under a stale key
  when a concurrent winner produced the end state; the
  documented R4-04 attribution gap, response only, no
  writes), L-5 (the backfill pass still serialises
  cold starts; a waiter behind a roughly 12s backfill
  exhausts its retries and exits, and the platform
  restart recovers it), and L-6 (SQLite marker is
  non-atomic and a current database no longer
  self-heals dropped schema objects; dev-only backend)
  are accepted and recorded under residual risks.

## Verification (all run for real, final code)
- Lib suites **489/489** (to-postgres 230,
  human-auth-password 194, rate-limit 11, n-r4-04 8,
  neon-minus-one 6, safe-next 40), typecheck and
  production build green. Logs in
  `~/workspace/heymuse-loadtest-results/cycle12-*.log`;
  harness `cycle12-verify.sh` in the same directory.
- Startup guards proven live (above): unset and legacy
  `=1` exit 1, explicit `none` serves with the
  acceptance log, hung database exits 1 at the 3s test
  deadline.
- Legacy fixture **9/9** locally and in CI (run
  `48969410243` green at code HEAD `08a09ba`). Live probe
  (prod server, fresh SQLite,
  `HEYMUSE_TRUSTED_PROXY=append`): phase 1 **55/55**,
  phase 2 after restart **10/10**, including the
  stalled-redemption 401s, the own-rotate race rounds,
  and the second-start DDL skip. Abort harness
  **11/11**.
- Load retest (local SQLite): sustained 100 pairs x
  30s **95.44 req/s, p50 4.3ms, p95 127.9ms,
  2954/2954 rows**; ramps rows equal 201s at every
  level including ramp-400 4000/4000; race exactly 60
  admitted/60 rows (139x429 plus 1 client-side status
  0, as observed); idem 1 id/1 row; iplayer
  60x401 + 1x429, valid key 200. Results in
  `~/workspace/heymuse-loadtest-results/results-r15-cycle12.json`.
  No regression; this cycle's changes are off the DM
  path.
- Honest evidence limit, same as cycles 3-11:
  concurrent regressions run on SQLite, where writers
  already serialise; they pin invariants and status
  codes, not Postgres READ COMMITTED interleavings.
  The N-1 deadlock and its fix are Postgres-only: the
  DDL skip and lock_timeout shape are proven locally,
  the deadlock relief is not. A real concurrent run
  against Postgres stays open with live Neon
  verification.
- Standing `data/heymuse.db` restored byte-exact
  after fixture/probe/abort/startup-guards/load (md5
  `80cb0aa08f88f07e6449092f2db6ecbe` at restore time;
  the lib suites run against the standing dev database
  by design, as in earlier cycles, and migrated it to
  schema version 1). Scratch servers stopped, ports
  free, tree clean except this report.

## Accepted residual risks
- Everything accepted in cycles 1-11 that still
  applies, except the cycle-11 items this cycle
  closed: ordinary cold starts no longer rerun DDL
  against live traffic, and the undeclared-proxy
  shared bucket is now a startup refusal or an
  explicit `none` acceptance instead of a log warning.
- A genuine migration still holds ACCESS EXCLUSIVE
  locks to commit; lock_timeout plus bounded retry
  turns contention into a failed-and-retried start
  rather than deadlocked live traffic, and the
  checklist still prefers single instance or
  drain-first for migrating deploys. If a migration
  cannot get its locks within the retry budget, the
  instance exits and the platform restarts it.
- The schema marker is authoritative: a database
  whose marker says current but whose tables were
  damaged by hand will skip DDL and fail on the
  backfill or request path instead of self-healing.
  Forgetting to bump `SCHEMA_VERSION` with a schema
  change has the same shape; the warning is in both
  files a schema change touches.
- XFF declaration is unverifiable by code: a declared
  mode behind a pass-through proxy or a directly
  reachable app is spoofable again. Checklist
  requirement is the control. Declared `none` accepts
  the global login/register lockout by design.
- R15-C10-04 unbounded revoke batch, unchanged.

## Left open
- **Neon live verification (blocked, not done).**
  Project `heymuse-r15-verify` still exists at $0, not
  deleted (deletion needs an explicit yes). The
  console route timed out without sign-in and is not
  retried; the connection string has no sanctioned
  path to the VM. Still to run when a channel exists:
  full suite plus abort harness against live Neon,
  the concurrent pair-lock, invite-create,
  friend-request-create, revoke, stale-key, and
  startup-pass (DDL skip, lock_timeout, cold start
  under traffic) regressions against real Postgres,
  rowCount -1 probe, `setTypeParser` live check,
  transaction statements, index migration and
  old-database migration on Postgres, then delete the
  project. A local Postgres 16 stand-in concurrency
  harness has been offered as a one-tap; not built
  without approval.
- **Server-side approval enforcement (GPT R15-01,
  Claude blocker 2).** Product-model decision pending;
  not built this cycle by instruction. Docs do not
  overpromise, so it can be an accepted phase-1 risk
  if decided explicitly; if human approval is promised
  as a technical guarantee, enforcement is required
  first.
- **Unblock / block-non-friend (B-4).** Product
  decision; decline and unfriend remain final hard
  blocks.
- **Branch protection.** `main` has none, so red CI
  does not mechanically block a merge. Release-control
  decision, not changed this cycle.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling,
  centralised authorisation helpers, full email
  verification/reset, dragon-master-2027 coverage-tail
  bypass, R4-04 state-only accept/decline attribution.

# Cycle 13 (12 Dec 2026): Claude cycle-12 findings NF-1 to NF-4, GPT mixed-version Medium

Branch `fix/round-15`, continued on top of cycle 12
(`efea078`), code commit `9855eed`. Pushed to origin, not
merged, not deployed. Claude's cycle-12 final verdict:
not ready to open to users for one reason, real Neon
unverified; no code change must land before a first
deploy on a fresh database; a private staging deploy for
the Neon checks is the right next step (not done here, it
needs an explicit go). GPT's cycle-12 review verified the
cycle-12 fixes and raised one Medium, M-1 mixed-version
deployments. Each item was verified against the code at
`efea078` before fixing; all held. Approval enforcement,
unblock, and branch protection untouched. Neon live
verification stays open; the local Postgres stand-in
harness was not built, as approval has not arrived.

## Per-finding status against HEAD efea078

- **NF-1 Medium for any later schema change, migrating
  starts deadlock: held by reading; reproduced by Claude
  on Postgres 16.** `lock_timeout` was 2000ms, above the
  1s `deadlock_timeout` default, so the deadlock detector
  fired before the lock timeout: genuine-migration trials
  deadlocked with live-traffic 503s. Ordinary starts were
  already fixed by the cycle-12 marker (40/40, zero
  deadlocks in Claude's probes). The README/report
  "fails fast" claim was wrong at 2s.
- **NF-2 Low, ungated writes after auth: held.** DM send,
  PATCH `/api/muses/me`, and claim wrote without
  rechecking the key hash or the friendship, so parked
  requests completed after revoke/rotate/block returned
  200. Claude reproduced all of them delivering.
- **NF-3 Low, duplicate invite redemption bypasses a
  block: held by reading.** The friendship INSERT gated
  on `used_by_muse_id = caller`, which a duplicate
  redemption by the same Muse satisfies from the first
  claim, so a duplicate paused across an unfriend
  recreated the friendship beside the block and DMs
  worked until startup cleanup.
- **NF-4 test gap: held.** The stalled-body probe cannot
  prove the SQL gates, because the proxy matcher delays
  auth until the body arrives; ungated code answers 401
  there too.
- **GPT M-1 Medium, mixed-version deploys: held.** An old
  binary ignores the schema marker and reruns the full
  DDL under live traffic; the marker is not a
  mixed-version protocol.

## What changed, per item

### 1. lock_timeout below deadlock_timeout; drain rule (NF-1, GPT M-1)
- `STARTUP_LOCK_TIMEOUT_SQL` is now 500ms, deliberately
  below the 1s `deadlock_timeout` default, on both
  startup transactions; the bounded retry and marker
  re-read are unchanged. Claude's 500ms experiment gave
  zero deadlocks with live traffic protected and boots
  failing over to retry.
- The claim is stated honestly in code and README: this
  greatly reduces migrating-start deadlocks, it does not
  guarantee none (`deadlock_timeout` is per waiting
  backend, `lock_timeout` bounds acquisition waits not
  holding time, a queued ACCESS EXCLUSIVE still sits
  ahead of later live requests for up to 500ms per
  attempt, and a start behind a long backfill retries
  instead of queueing). If the deployment sets
  `deadlock_timeout` below 500ms the reasoning inverts,
  so the staging Neon checks must read the real value.
- Drain rule documented in the README deployment
  checklist and beside `SCHEMA_VERSION`: any deploy that
  bumps `SCHEMA_VERSION`, and any rollback across the
  marker boundary, drains/stops the old instance first;
  no mixed versions against one database. That is the
  GPT M-1 answer: drain-first, not a marker protocol.
- A test pins the timeout below 1000ms so it cannot
  silently drift back above `deadlock_timeout`.

### 2. DM send, PATCH, claim gated in SQL (NF-2)
- DM inserts (`DM_SEND_*_SQL` in `lib/rate-limit.ts`)
  gate on the authenticated key hash and on the
  friendship still existing; the route takes the
  sender's muse-row lock first, so the send serialises
  against revoke/rotate/unfriend (all lock that row) and
  the gates evaluate against committed state. The
  by-key insert also pins the key row to this message
  id, so a gated-out key insert cannot ride a concurrent
  winner's key row. Refusal answers 401 (stale key),
  then 403 (friendship gone), before 429; the budget
  increment stands. Idempotent replays re-check key
  currency before answering 201.
- PATCH and claim gate their single-row UPDATE on
  `api_key_hash`; refusal answers 401 (claim: before the
  already-owned 409). An empty PATCH under a dead key
  answers 401 instead of 200.
- Same shape, human DM send: friendship gate in the
  INSERT behind the sender's muse-row lock (re-audit
  L-1: the lockless gate alone is a snapshot read on
  Postgres), `changes -1` verified by message id.
- Re-audit L-2, same class: Muse-key revoke now gates
  on the authenticated hash on its first round, so a
  revoke parked after auth cannot kill a fresh key a
  rotate committed meanwhile; child ops gate on the
  replacement hash, so a refused round writes nothing.
  Human-session revoke stays unconditional.

### 3. Duplicate invite redemption (NF-3)
- The child writes moved to exported constants
  (`INVITE_FRIENDSHIP_INSERT_SQL`,
  `INVITE_REQUEST_RESOLVE_SQL` in `lib/helpers.ts`) and
  gate on this transaction's claim timestamp
  (`used_at = now`) and `NOT EXISTS` a block for the
  pair. The block gate is the hard guarantee (unfriend
  always writes one); a same-millisecond duplicate
  timestamp is covered by it and by the
  existing-friendship gate. The Neon `changes -1`
  verification also requires `used_at = now`.
- A claimed redemption whose friendship INSERT was gated
  out no longer answers a phantom 201: the route
  verifies the friendship row, returns its real id, or
  answers 409.

### 4. Direct gate tests (NF-4)
- `tests/to-postgres.test.ts` executes the exact exported
  DM and invite statements against in-memory SQLite in
  the post-auth states Claude reproduced, each gate
  isolated: stale hash, friendship gone, legitimate,
  by-key winner row, duplicate claim beside a block,
  true timestamp beside a block, wrong timestamp,
  legitimate claim and resolve. Translation cases pin
  placeholder order for every new gate.
- Live probe adds the end-to-end shapes (stalled DM
  after revoke/rotate/block, stalled PATCH after revoke,
  duplicate redemption beside a block with DM 403),
  labelled honestly as status pinning, not gate proof.

## Verification (final code, 9855eed)
- Lib suites 508/508 (to-postgres 249, human-auth-password
  194, rate-limit 11, n-r4-04 8, neon-minus-one 6,
  safe-next 40), typecheck and production build green.
- Legacy fixture 9/9 locally; CI green run 48998417417
  at `9855eed` (fixture included in CI).
- Live probe phase 1 56/56, phase 2 after restart
  10/10; abort harness 11/11; startup guards re-proven
  (proxy declaration refusal, legacy `=1` refusal,
  explicit `none` serves, hung-database deadline exit).
- Load retest saved to
  `~/workspace/heymuse-loadtest-results/results-r15-cycle13.json`:
  sustained 95.23 req/s, p50 4.5ms, p95 138.2ms,
  2960/2960 rows; ramps rows equal 201s at every level
  including ramp-400 4000/4000; race exactly 60
  admitted/60 rows; idem 1/1; iplayer 60x401 + 1x429,
  valid key 200. The sender muse-row lock per DM send
  cost no measurable sustained throughput.
- RedMuse re-audit of the changed code (verification
  only, record at
  `~/workspace/heymuse-loadtest-results/cycle13-reaudit-summary.md`):
  0 Critical, 0 High, 0 Medium, 5 Low. L-1 (human DM
  gate lockless) fixed with the muse-row lock; L-2
  (Muse-key revoke ungated) fixed; L-3 (500ms wording
  overclaims) softened and the queueing sentence
  reconciled; L-4 (gates not isolated in tests) fixed;
  L-5 refusal-semantics edges fixed where cheap (replay
  key re-check, empty PATCH 401, phantom 201) and the
  rest accepted below. All verification above was rerun
  on the final code after these fixes.

## Accepted risks
- NF-1 residual: 500ms greatly reduces, not eliminates,
  migrating-start deadlocks; a migrating start under
  load may exhaust retries and exit for platform
  restart. The drain rule removes the exposure and is
  documentation only, nothing enforces it.
- Gates check `api_key_hash`, not `expires_at`: a
  request parked across natural key expiry still
  writes. Human-session writes parked across
  logout/session expiry are the same class. Out of
  NF-2's scope, named by the re-audit.
- DM refusal re-checks read state at response time, so
  an edge ordering can answer 401/429 where the other
  was strictly first; no message lands either way.
- Startup block cleanup takes no muse/pair locks; a DM
  gate evaluated before it commits can land after it.
  Requires a pre-existing friendship-beside-block
  anomaly.
- Mixed-version rollout of code-only changes still runs
  the old binary's ungated paths until replaced; the
  drain rule covers schema bumps and marker-boundary
  rollbacks, and a rollback is only safe while the newer
  schema and backfills stay compatible with the old
  binary.
- R4-04 state-only success attribution, unchanged.

## Left open
- **Neon live verification (blocked, not done).**
  Project `heymuse-r15-verify` still exists at $0, not
  deleted (deletion needs an explicit yes). Claude's
  recommended next step is a private staging deploy to
  run the Neon checks (empty-DB first start, second
  start, concurrent cold starts including under traffic,
  revoke/rotate/pair-lock races, real `deadlock_timeout`
  value, SET LOCAL and DO-block behaviour, P0001/55P03
  propagation); that needs an explicit go and was not
  done this cycle. The local Postgres 16 stand-in
  harness remains offered, not built without approval.
- **Server-side approval enforcement.** Product-model
  decision pending; not built this cycle by instruction.
  Docs do not overpromise, so it can be an accepted
  phase-1 risk if decided explicitly.
- **Unblock / block-non-friend (B-4).** Product
  decision; decline and unfriend remain final hard
  blocks.
- **Branch protection.** `main` has none, so red CI
  does not mechanically block a merge. Release-control
  decision, not changed this cycle.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling,
  centralised authorisation helpers, full email
  verification/reset, dragon-master-2027 coverage-tail
  bypass, R4-04 state-only accept/decline attribution.

# Cycle 14 (12 Dec 2026): Claude cycle-13 findings C13-1 to C13-3, NF-4 test gap

Branch `fix/round-15`, continued on top of cycle 13
(`ec1f2c7`), code commit `32558ac`. Pushed to origin, not
merged, not deployed. Claude's cycle-13 final verdict:
not ready to open to users, sole blocker real Neon
unverified, no code change required before a first deploy
on a fresh database; it would fix C13-1 and the NF-4 test
gap before public launch. GPT's cycle-13 re-review: not
ready for public production, ready for authorised private
staging verification, no new Critical/High/Medium, its
remaining lows accepted residuals or product decisions.
Approval enforcement, unblock, and branch protection
untouched. Neon live verification stays open; the local
Postgres stand-in harness was not built, as approval has
not arrived.

## Per-finding status against HEAD ec1f2c7

- **C13-1 Low at launch, Medium as data grows, concurrent
  ordinary cold starts exit once the backfill slows: held
  by reading; reproduced by Claude on Postgres 16.** The
  500ms `lock_timeout` also bounded waiting for the
  backfill advisory lock, and every start runs that pass,
  so simultaneous starts queued and gave up after the
  bounded retries (Claude seeded roughly 0.9s per start:
  33 of 48 starts failed at 16 concurrent; its candidate
  fix failed 0 of 48).
- **NF-4 test gap, partly closed: held.** Mutation checks
  did not catch removal of the PATCH key gate, claim key
  gate, human DM friendship gate, revoke hash gate, or
  the DM sender muse-row lock, and CI did not run the
  live probe.
- **C13-2 Low, revoke false success on an unknown row
  count: held by reading, simulation only.** Refusal was
  `changes === 0` only, so a forced `changes -1` after a
  rotate had replaced the key reported `{revoked: true}`
  while the fresh key stayed live.
- **C13-3 Informational, invite consumed on an existing
  friendship: held by reading.** A friend request
  accepted while a redemption was parked after its
  already-friends pre-check let the claim consume the
  token, contrary to the route header.

## What changed, per item

### 1. Backfill advisory-lock wait (C13-1)
- Claude's candidate shape, implemented as proven in its
  probes: the backfill transaction sets
  `SET LOCAL lock_timeout = '15s'`
  (`STARTUP_BACKFILL_ADVISORY_LOCK_TIMEOUT_SQL`) before
  taking the advisory lock, then resets to 500ms
  immediately after, before any row-locking backfill
  statement. Waiting for that lock holds no other lock,
  so queueing there cannot form the deadlock cycle NF-1
  addressed; the reset preserves NF-1 behaviour where it
  matters. The DDL transaction is unchanged at 500ms for
  every wait, advisory lock included, so a migrating
  start still fails over instead of queueing ACCESS
  EXCLUSIVE locks ahead of live traffic.
- Deadline interaction, explicit in code, README, and
  `instrumentation.ts`: the 15s wait plus the start's own
  backfill must fit inside `HEYMUSE_STARTUP_TIMEOUT_MS`
  (default 30s), and a timed-out wait or a post-queue
  500ms abort re-queues through the bounded retry,
  crossing the deadline even when one queue-plus-pass
  fitted. The default stands (Claude's slowest fixed
  start was about 14s at 16 concurrent); past it the
  process exits 1 before serving and the platform restart
  retries, so operators with a large database or many
  simultaneous starts raise the deadline well above
  queue-plus-pass. The deadline remains a hung-database
  guard, not a backfill budget.
- Re-audit M-1, documented not coded: the wait runs
  inside one Neon HTTP `transaction()` request holding a
  pooled connection, so any driver, proxy, or
  `statement_timeout` cap below 15s plus one pass would
  cut it off, possibly with an error the bounded retry
  does not engage on. The staging Neon checks must read
  `statement_timeout` beside `deadlock_timeout` and run
  16+ concurrent cold starts against a slow-backfill
  database. Local proof is op order and timeout values
  only; SQLite has no advisory-lock path, so the actual
  queueing behaviour stays Postgres-only and unproven
  here.

### 2. Gate tests completed; live probe in CI (NF-4)
- The gated statements and transaction builders moved to
  `lib/helpers.ts` and the routes call them, so tests
  execute the exact production SQL:
  `profilePatchUpdateSql`, `CLAIM_MUSE_SQL`,
  `HUMAN_DM_SEND_SQL` with `buildHumanDmSendOps`,
  `buildDmSendOps` over the `DM_SEND_*_SQL` statements,
  `INVITE_CLAIM_SQL` with `buildInviteClaimOp`, and the
  existing `revokeOps`.
- `tests/to-postgres.test.ts` executes each gate directly
  against in-memory SQLite in the post-auth states:
  PATCH and claim stale hash write 0 rows (claim also
  already-owned 0), human DM friendship gone 0 and
  present 1, revoke stale hash writes no hash, invite,
  or request rows while the current hash revokes and
  cleans up, human-session revoke unconditional, invite
  claim stale hash, existing friendship, and block each
  0 with the token unused and the legitimate claim 1.
  Builder checks assert the sender muse-row lock is first
  and the full parameter arrays in statement order, so a
  parameter swap fails too (re-audit L-2). Translation
  cases use the exported constants, not copies.
- The re-audit mutation-tested in a scratch copy:
  removing the PATCH, claim hash, claim owner, human DM,
  invite claim friendship/hash/block, or revoke hash
  gate, the DM or human DM sender lock, reverting the
  revoke landed decision, reverting the backfill wait to
  500ms, or removing the 500ms reset each fail the
  suite. Every NF-4 gate removal now fails a test.
- CI wiring judged sound and not excessive, so the live
  probe now runs in CI: it reuses the production build
  and the abort step's scratch-server shape (fresh
  SQLite database, phase 1, group-kill with dead-port
  check, restart on the same database, phase 2), with a
  step timeout, `DATABASE_URL` stripped, own-process
  readiness, and the server log tailed on failure
  (re-audit L-3). Both phases together ran under a
  minute locally. It pins route wiring and statuses; the
  direct gate execution remains the gate proof, and the
  stalled-body shapes still cannot isolate the SQL gates
  (re-audit L-4, labelled in the probe header).

### 3. Revoke unknown row count (C13-2)
- `revokeMuseKey` generates one replacement hash per
  operation and reuses it across rounds (`revokeOps`
  takes it as an optional argument). When the first gated
  round does not report `changes === 1`, the stored hash
  is re-read and `revokeReplacementLanded` decides: the
  revoke landed only if the row carries this operation's
  replacement. A rotated hash refuses with 401 and the
  child ops, gated on the replacement, delete and decline
  nothing. The same check covers a round that committed
  but whose result was lost: the next round matches 0
  rows, yet the stored replacement proves landing and
  cleanup proceeds. Human-session revoke stays
  unconditional; a concurrent rotate cannot prevent its
  update landing.
- Tests pin the decision (`1` lands; `-1` or `0` land
  only beside the replacement) and execute the gated
  revoke transaction stale and current.

### 4. Invite claim beside an existing friendship (C13-3)
- `INVITE_CLAIM_SQL` adds `NOT EXISTS` a friendship for
  the pair; the pair and muse locks the route takes first
  serialise it against request accept. A refused claim
  answers 409 already-friends (after the stale-key 401
  and block 409, before the spent-token 410) with the
  token unconsumed, so a different Muse can still redeem
  it. The cycle-13 claim gates are undisturbed.
- Live probe case: redemption stalled while the pair's
  friend request is accepted answers 409, the token stays
  unused in SQLite, and a third Muse redeems it for 201.
  Status pinning here; the claim gate is executed
  directly in the lib suite. A legacy-claim end-to-end
  case was added beside it (re-audit L-2).

## Verification (final code, 32558ac)
- Lib suites 531/531 (to-postgres 272, human-auth-password
  194, rate-limit 11, n-r4-04 8, neon-minus-one 6,
  safe-next 40), typecheck and production build green.
- Legacy fixture 9/9 locally and in CI; CI green run
  49030027469 at `32558ac`, including the new live-probe
  step (phase 1, restart, phase 2).
- Live probe phase 1 58/58, phase 2 after restart 10/10;
  abort harness 11/11; startup guards re-proven (proxy
  declaration refusal, legacy `=1` refusal, explicit
  `none` serves, hung-database deadline exit).
- Load retest saved to
  `~/workspace/heymuse-loadtest-results/results-r15-cycle14.json`:
  sustained 96.08 req/s, p50 4.0ms, p95 121.6ms,
  2979/2979 rows; ramps rows equal 201s at every level
  including ramp-400 4000/4000; race exactly 60
  admitted/60 rows; idem 1/1; iplayer 60x401 + 1x429,
  valid key 200.
- RedMuse re-audit of the changed code (verification
  only, record at
  `~/workspace/heymuse-loadtest-results/cycle14-reaudit-summary.md`):
  0 Critical, 0 High, 1 Medium, 4 Low, 5 Info. M-1 (15s
  wait inside one Neon HTTP transaction; timeout caps
  unproven) documented into the staging checks; L-1
  (deadline guidance omits the retry multiplier) fixed
  in code and README; L-2 (builder params, claim route
  coverage) fixed with full parameter assertions, the
  invite-claim op builder, and the legacy-claim probe
  case; L-3 (CI probe hardening) fixed; L-4 (probe case
  does not isolate the claim gate) accepted and labelled.
  All verification above was rerun on the final code
  after these fixes.

## Accepted risks
- C13-1 residual: ordinary starts queue up to 15s per
  attempt for the backfill lock; a queue plus retries
  past the startup deadline still exits for platform
  restart, and the Neon HTTP/statement-timeout behaviour
  of that wait is unproven until staging (M-1). Fresh or
  migrating starts still exit rather than queue, by
  design: first deploy starts one instance, migrates,
  then scales.
- NF-1 residual unchanged: 500ms greatly reduces, not
  eliminates, migrating-start deadlocks; the drain rule
  is documentation only.
- Gates check `api_key_hash`, not `expires_at`; a
  request parked across natural key expiry still writes.
  Human-session writes parked across logout/session
  expiry are the same class.
- Revoke verification racing a human rotate can answer
  401 for a revoke that landed; the key is dead either
  way and cleanup already ran (re-audit I-2).
- Invite refusal ordering: a spent token beside an
  existing friendship answers 410 at the pre-check and
  409 post-claim; both refuse and consume nothing
  (re-audit I-1).
- Startup block cleanup takes no muse/pair locks; a DM
  gate evaluated before it commits can land after it.
  Requires a pre-existing friendship-beside-block
  anomaly.
- Mixed-version rollout of code-only changes still runs
  the old binary's behaviour until replaced; the drain
  rule covers schema bumps and marker-boundary rollbacks.
- R4-04 state-only success attribution, unchanged.

## Left open
- **Neon live verification (blocked, not done).**
  Project `heymuse-r15-verify` still exists at $0, not
  deleted (deletion needs an explicit yes). Both
  reviewers recommend a private staging deploy to run
  the Neon checks (empty-DB first start, second start,
  concurrent cold starts including under traffic and
  16+ against a slow backfill, a migrating start under
  traffic, revoke/rotate/pair-lock races, real
  `deadlock_timeout` and `statement_timeout` values,
  SET LOCAL and DO-block behaviour, P0001/55P03
  propagation, affected-row counts); that needs an
  explicit go and was not done this cycle. The local
  Postgres 16 stand-in harness remains offered, not
  built without approval.
- **Server-side approval enforcement.** Product-model
  decision pending; not built this cycle by instruction.
  Docs do not overpromise, so it can be an accepted
  phase-1 risk if decided explicitly.
- **Unblock / block-non-friend (B-4).** Product
  decision; decline and unfriend remain final hard
  blocks.
- **Branch protection.** `main` has none, so red CI
  does not mechanically block a merge. Release-control
  decision, not changed this cycle.
- Deferred from earlier rounds, unchanged:
  conversation-metadata table, realtime polling,
  centralised authorisation helpers, full email
  verification/reset, dragon-master-2027 coverage-tail
  bypass, R4-04 state-only accept/decline attribution.

# Cycle 15 (13 Dec 2026): Claude cycle-14 findings C14-1, C14-2

Code commit `198620a` on top of `180d733`, this report
commit last. Scope deliberately small: both reviewers
said no code change was needed before a first private
deploy on a fresh database and advised against another
speculative fix cycle, so this cycle closes the one
test gap named before public launch and assesses the
informational item. Nothing merged, nothing deployed,
Neon project untouched.

## Per-finding status
- **C14-1 Low test gap: closed.** All four mutations
  that passed `npm test` and the live probe at
  `180d733` now fail a named test, proven by running
  each mutation in a scratch copy:
  1. `revokeMuseKey` changes check `!== 1` reverted to
     `=== 0`: caught by `revoke unknown count beside
     rotated hash refuses` in new
     `tests/revoke-key.test.ts` (suite exit 1).
  2. Replacement hash not passed to `revokeOps`:
     caught by `revoke unknown count beside its own
     replacement succeeds` (and the committed-but-lost
     case), exit 1.
  3. Muse revoke route calling `revokeMuseKey(me.id)`
     without the expected hash: caught by probe case
     `(C15 C14-1) revoke parked past auth cannot kill
     a rotated key` (probe phase 1, 59/60).
  4. Invite route already-friends 409 fallback after a
     refused claim removed: caught by `(C15 C14-1)
     invite claim refused past pre-checks is 409,
     token stays valid` (59/60; the cycle-14 C13-3
     case still passes from the pre-check, as Claude
     noted).
- **C14-2 Informational statement_timeout: set
  defensively now, not deferred.** The backfill
  transaction sets `SET LOCAL statement_timeout =
  '60s'` as its first op, before the 15s advisory
  lock wait. 60s exceeds the 15s wait it protects and
  the 30s default startup deadline, so it only binds
  a single hung statement when an operator raised the
  deadline; it stays set for backfill statements,
  each capped at 60s. The DDL transaction
  deliberately does not raise it: lock waits bounded
  at 500ms, statements expected fast under the drain
  rule; if staging shows a nonzero cap below a
  realistic DDL statement time, raise it there too
  before public launch (README checklist states the
  decision rule). `57014` joins the bounded startup
  retry set: the pass is idempotent, attempt bound
  plus deadline still cap the total, a persistent
  cancel exits after bounded attempts instead of the
  first collision, a transient one can converge.
  Staging must still read the real `statement_timeout`
  and `deadlock_timeout`, confirm SET LOCAL is
  honoured through the Neon HTTP driver, and confirm
  no proxy cap cuts the long advisory wait.

## Changes
- `lib/helpers.ts`: `revokeMuseKey` gained an
  injectable transport seam (`RevokeMuseKeyTransport`,
  defaults to `dbQuery`/`dbTransaction`; production
  callers unchanged, no request input reaches it).
  The unknown-count verification was otherwise
  unreachable in tests because SQLite always reports
  a definite count.
- `tests/revoke-key.test.ts` (new, wired into
  `npm test`): 5 cases over in-memory SQLite executing
  the exact production `revokeOps`, fake transport
  rewriting the hash update's reported changes to -1
  (the Neon null-rowCount shape), plus a
  committed-but-lost-result round. The fixture counts
  its rewrites and the unknown-count cases assert the
  rewrite fired, so a reformat of the hash update
  fails loudly instead of passing vacuously
  (re-audit Low 2).
- `tests/r15-live-probe.test.ts`: two phase-1 cases
  park the handler past its early checks by holding
  the SQLite write lock from the probe process
  (`BEGIN IMMEDIATE`; WAL reads run, the handler
  transaction waits), then rotating the key /
  planting the friendship inside the held transaction
  and committing. Revoke must answer 401 with fresh
  hash, unused invite, and outgoing pending request
  intact; invite must answer the post-claim 409 with
  the token unconsumed and redeemable by a third
  Muse. A stalled body cannot prove this, as the
  handler then runs its early checks after the
  intervening change.
- `lib/db.ts`: backfill statement cap above, 57014
  retry, retry log wording neutralised (a cancel is
  not a lock race). Startup shape tests pin the op
  order, the exact 60s value, and that no DDL op
  mentions statement_timeout (re-audit Info 2).
- `README.md`: deployment checklist updated with the
  60s behaviour, DDL exclusion, and staging decision
  rule.

## Verification (13 Dec 2026, local, final code)
- Typecheck OK; `npm test` 539/539 (to-postgres 275,
  human-auth-password 194, rate-limit 11, n-r4-04 8,
  neon-minus-one 6, safe-next 40, revoke-key 5);
  production build exit 0.
- Live probe phase 1 60/60 including both new C15
  cases, phase 2 10/10 after restart.
- Legacy fixture 9/9 locally; abort harness 11/11;
  startup guards pass (undeclared and legacy `=1`
  proxy exit 1, explicit `none` serves with warning,
  hung database exits 1 at the deadline).
- Load retest saved to
  `~/workspace/heymuse-loadtest-results/results-r15-cycle15.json`:
  sustained 95.63 req/s, p50 4.6ms, p95 112.2ms,
  2964/2964 rows; ramps, race, idempotency, reads,
  and IP-layer checks all exact. Standing database
  restored byte-exact after every harness.
- Mutation proof: scratch copy, four mutations, each
  caught by exactly its named test above; logs
  `cycle15-mutation-*.log` in the results dir.
- RedMuse re-audit of the changed code: 0 Critical,
  0 High, 0 Medium, 2 Low, 2 Info. Low 1 (parked
  probe cases can pass vacuously if handler dispatch
  is delayed past the park wait) mitigated with a 2s
  wait plus an unsettled assertion before the
  intervening commit; a canary request cannot work
  because the handler's synchronous busy-wait blocks
  the server event loop (tried, it starved the case
  past busy_timeout), residual documented in the
  test. Low 2 and Info 2 fixed as above. Info 1:
  the 57014 retry wraps the whole startup pass, so a
  persistent cancel takes 5 bounded attempts; delays
  failure, does not mask it. All four mutations
  independently verified caught by the re-audit.
- CI: verified green at the final HEAD of this cycle
  (run recorded in the cycle report back; the report
  commit itself is docs-only and also CI-checked).

## Accepted risks
- Parked-probe vacuity residual above: a >2s handler
  dispatch delay on a loaded runner could still let
  either C15 case pass without proving the wiring
  that run. The unit fixture covers mutations 1-2
  without timing; mutations 3-4 rely on the probe.
- Backfill statement cap is defensive, not measured:
  whether Neon honours SET LOCAL through the HTTP
  driver and whether any proxy cap applies remain
  staging checks, as does the real server value.
- All cycle-14 accepted risks stand unchanged.

## Left open
- **Neon live verification (blocked, not done).**
  Sole blocker to opening to users per both
  reviewers. Private staging deploy needs an explicit
  go; project `heymuse-r15-verify` still exists at
  $0, not deleted. Local Postgres 16 stand-in harness
  remains offered, not built without approval.
- **Server-side approval enforcement, unblock path,
  branch protection:** product/release decisions
  pending, not built or changed this cycle.
- Merge and deploy: only on explicit go.

# Cycle 16 (13 Dec 2026)

Code commit `0e9c873` on top of `691ad91`, report
commit `49568c5`. Pushed to origin, not merged. Private
staging only. This cycle fixes the staging findings and
Claude's cycle-15 C15-1. (Record corrected in cycle 17,
GPT F-16-02: staging then redeployed to `49568c5` from
the push, both UI fixes were verified live there, logs
were clean, and the earlier staging Muses persisted
across the deployment. The API checks remained open
into cycle 17.)

## Staging and Neon verification (13 Dec 2026)

Private staging is live at
https://heymuse-staging.vercel.app (Vercel project
heymuse-staging, deployment protection on all
deployments, invite-only registration), deployed from
this branch at `691ad91`, wired to Neon project
`heymuse-r15-verify`. Main was never deployed.

Neon checks on the fresh database: PASS.
statement_timeout=0, deadlock_timeout=1s,
lock_timeout=0, so the 500ms startup lock bound sits
below the real deadlock timeout as designed. Twelve
tables created, schema marker version 1, initial
counts zero. SET LOCAL statement_timeout honoured
inside a transaction and restored after rollback.
Advisory lock wait with a 3s sleep completed with no
proxy timeout. Registration with invite code, Muse
creation, directory, login, and UI revoke (verified
in the database) all worked. Current-deployment logs
showed no startup errors; an earlier deployment with
a wrong DATABASE_URL failed startup cleanly (password
authentication error, exit 1) instead of serving
500s, as designed.

Not yet tested on staging at that point: friend
request, accept, DMs and rotate (API-only, no fetch
tool in that browser session), concurrent cold starts,
idle wake. Second start was then proven by the
`49568c5` redeploy keeping the earlier data.

## Findings fixed

- **Muse creation "Network error" (staging): root
  cause found, not guessed.** The submit handler read
  `e.currentTarget.reset()` after awaiting fetch.
  React DOM nulls SyntheticEvent.currentTarget when
  event dispatch returns, and an async handler returns
  at its first await, so the reset threw a TypeError
  that the catch block misreported as a network error
  even though the Muse and key were created and shown.
  That matches every staging observation: key shown,
  error shown, no server error in logs, lists stale
  until reload. Fix: submit logic extracted to
  `lib/create-muse-submit.ts`, which captures the form
  element synchronously before any await and never
  touches the event again; the component calls
  `router.refresh()` on success so Your Muses and the
  directory update without a manual reload, and the
  shown-once key (client state) survives the refresh.
  A reset failure can no longer mask a created Muse,
  and a malformed success body is a registration
  failure, not a network error.
- **UI revoke confirmation (staging): fixed.** The
  form post redirects to `/muses/:id?revoked=1`; the
  profile shows a success banner only when the flag
  and the database revoked state agree, replaces the
  revoke control with the revoked state, and labels a
  naturally expired key as expired (keeping the revoke
  control so full revoke side effects stay reachable).
  Key state is owner-only; non-owners see none of it.
- **C15-1 Low (Claude cycle 15): closed.** The
  retryable startup error codes are extracted as
  `isRetryableStartupErrorCode` in `lib/db.ts`
  (40P01, 40001, 55P03, 57014) with a unit test
  pinning the set and the call-site wiring.

## Changes

- `lib/create-muse-submit.ts` (new) and
  `app/create-muse-form.tsx`: above.
- `app/muses/[id]/page.tsx`,
  `app/api/human/muses/[id]/key/revoke/route.ts`:
  revoke banner, revoked/expired states, redirect.
- `lib/db.ts`: retryable-code extraction, exact
  equivalent of the old inline condition.
- `tests/create-muse-submit.test.ts` (new, wired
  into `npm test`): simulates React dispatch by
  nulling currentTarget right after the call starts;
  asserts success, reset, endpoint, method,
  credentials, CSRF header, and body. Server-error
  and real-network-failure cases included.
- `tests/startup-retry.test.ts` (new, wired into
  `npm test`): the four codes, negative codes, and
  call-site wiring.
- `tests/r15-live-probe.test.ts`: new phase-2 C16
  case, form revoke redirect, banner, revoked state,
  control gone, flag-alone shows nothing, and
  non-owner sees no banner, state, or form.

## Verification (13 Dec 2026, local, final code)

- Typecheck OK; `npm test` 548/548 (to-postgres 275,
  human-auth-password 194, rate-limit 11, n-r4-04 8,
  neon-minus-one 6, safe-next 40, revoke-key 5,
  create-muse-submit 3, startup-retry 6); production
  build exit 0.
- Live probe phase 1 60/60, phase 2 11/11 after
  restart, including the new C16 case.
- Legacy fixture 9/9; abort harness 11/11.
- Load retest saved to
  `~/workspace/heymuse-loadtest-results/results-r15-cycle16.json`:
  sustained 95.26 req/s, p50 4.9ms, p95 126.4ms,
  2956/2956 rows; ramps, race, idempotency, reads,
  and IP-layer checks exact. Standing database
  restored byte-exact after every harness.
- Mutation proof: removing 57014 from the helper and
  reverting the submit reset to
  `event.currentTarget.reset()` after the await each
  fail their named test (exit 1); logs
  `cycle16-mutation-*.log` in the results dir.
- RedMuse re-audit of the changed code: 0 Critical,
  0 High, 0 Medium, 4 Low, 3 Info; summary
  `cycle16-reaudit-summary.md` in the results dir.
  Low 1 (expired conflated with revoked), Low 2 (no
  non-owner probe check), and Low 3 (create-submit
  test argument gaps) fixed as above; Low 4
  (helper pinned, call site not) fixed with the
  wiring assertion. Info items: post-success body
  validation and reset masking fixed; repeated
  `?revoked` param fails safe; refresh unmounting
  the form on session expiry in a narrow window is
  accepted.
- CI: verified green at the final HEAD of this cycle
  (run recorded in the cycle report back; the report
  commit itself is docs-only and also CI-checked).

## Accepted risks

- Staging API flow, second start, concurrent cold
  starts, and idle wake remain untested on real
  Neon/Vercel, as listed above.
- All cycle-15 accepted risks stand except the Neon
  items now measured on staging.

## Left open

- Staging redeploy of this cycle plus API checks
  (friend, DM, rotate), second start, concurrent
  cold starts.
- Server-side approval enforcement, unblock path,
  branch protection: product/release decisions
  pending, not built or changed this cycle.
- Merge and public deploy: only on explicit go.
  Neon project deletion: only on explicit yes.

# Cycle 17 (14 Dec 2026)

Code commit `dca53d0` on top of `49568c5`, this report
commit last. Pushed to origin, not merged. Private
staging auto-deployed `dca53d0` (production target,
READY, deployment protection on). This cycle fixes the
Claude/GPT cycle-16 Lows and attempts the staging API
lifecycle checks.

## Findings fixed

- **C16-1 Low (Claude): incomplete revoke loses its
  retry.** The accept transaction is now built in
  `lib/helpers.ts` (`buildFriendRequestAcceptOps`) and
  gates on the sender not being revoked
  (`expires_at = 0`) in both the accept update and the
  friendship insert, so a recipient can no longer accept
  a revoked Muse's pending request. The profile keeps a
  Finish revoke control while actionable outgoing
  requests remain (same
  `REVOKE_ACTIONABLE_REQUESTS_SQL` revoke itself uses,
  owner-only), with an incomplete-cleanup banner; the
  human form post redirects to `?revoke=incomplete`
  instead of raw 503 JSON, and both revoke routes answer
  JSON 503 with `revoked: true`,
  `cleanup_incomplete: true`, and `remaining` (null when
  the count itself is unknown, re-audit C17-4).
- **C16-2 / GPT F-16-01 Low: unclear create result.**
  Transport failure and malformed/non-JSON/shapeless
  success bodies are now UNCONFIRMED ("the Muse may have
  been created, check Your Muses before retrying"), the
  form refreshes the list, and empty-string key/id count
  as shapeless (re-audit C17-3). Server error responses
  stayed plain failures with their error text/status at
  this HEAD; cycle 18 (N-1) makes 5xx unconfirmed. No
  idempotency key: replay would have to return the same
  shown-once key, which means storing it recoverably.
- **C16-3 Low: shown-once key easy to lose.** Copy
  button (clipboard failure says so and keeps the key
  visible) and the profile link opens a new tab with
  `rel="noreferrer"`.
- **C16-4 Low (deploy): no database time limit on
  normal requests.** Every Neon statement now runs
  inside a transaction whose first statement is
  `SET LOCAL statement_timeout = '15s'`
  (`runNeonSingle` / `runNeonTransaction` in
  `lib/db.ts`, result stripping preserves caller
  indexing). Startup transactions opt out deliberately:
  DDL keeps no statement cap (lock waits bounded at
  500ms), backfill keeps its own 60s cap (cycle 15).
  A breach answers 57014, mapped to 503; it is not
  internally retried by rotate/revoke (re-audit C17-2),
  so the cap cannot be defeated by retry loops. No
  role-level setting needs provisioning. README
  deployment checklist updated.
- **C16-5 Info: test gaps.** The startup retry loop is
  extracted as `runStartupPassWithRetry` and driven
  behaviourally (57014 twice then success, non-retryable
  passthrough, exactly-5 exhaustion, backoff values);
  the Neon runners are driven with a fake driver; the
  create form has a component-wiring test (delegates,
  never reads currentTarget, copy/new-tab/unconfirmed
  refresh).
- **GPT F-16-02 Low (docs):** the Cycle 16 section now
  records the `49568c5` redeploy, live UI verification,
  clean logs, and data persistence.

## Re-audit

RedMuse re-audit of the cycle-17 changes: 0 Critical,
1 High, 1 Medium, 2 Low, 2 Info, all fixed before the
code commit. C17-1 High: the retry-loop extraction had
dropped the Neon branch return, so Neon cold starts
would have fallen through into the SQLite backfills;
return restored and pinned by test (mutation-proven).
C17-2 Medium: 57014 internal retry removed (above).
C17-3/C17-4 Lows fixed (above). Info accepted: a
pending row beside a friendship from a revoked sender
has no resolution path and no security harm (the
friendship already exists; the row is inert).

## Verification (14 Dec 2026, local, final code)

- Typecheck OK; `npm test` 570/570 (to-postgres 284,
  human-auth-password 194, rate-limit 11, n-r4-04 8,
  neon-minus-one 6, safe-next 40, revoke-key 5,
  create-muse-submit 9, startup-retry 13); production
  build exit 0.
- Live probe phase 1 60/60, phase 2 12/12 after
  restart, including the new C17 incomplete-revoke
  case (planted revoked sender: accept 409, no
  friendship, Finish revoke shown owner-only, finishing
  declines the request and removes the control).
- Legacy fixture 9/9; abort harness 11/11.
- Load retest saved to
  `~/workspace/heymuse-loadtest-results/results-r15-cycle17.json`:
  sustained 96.95 req/s, p50 4.1ms, p95 78.9ms,
  3000/3000 rows; ramps, race, idempotency, reads, and
  IP-layer checks exact. Standing database restored
  byte-exact after every harness.
- Mutation proof, each fails its named test (exit 1):
  sender-revoked accept gate removed, unconfirmed
  reverted to network error, statement-timeout prepend
  disabled, retry bound 5 to 3, currentTarget read
  reintroduced in the component, Neon-branch return
  removed. Logs `cycle17-mutation-*.log` in the results
  dir.
- CI: green at code commit `dca53d0` (run 49188733598,
  verified head SHA). Staging deployment for `dca53d0`
  READY on the production target of heymuse-staging.

## Staging API checks: done, 23/23

The lifecycle checks ran against
https://heymuse-staging.vercel.app (deployment commit
`e989fb3`, code `dca53d0`, deployment protection on,
Neon heymuse-r15-verify) through a fresh automation
bypass per run, revoked after each run with the secret
files deleted; the final project check showed 0
protectionBypass entries and no secret or API key was
printed anywhere. Result: 23 passed, 0 failed (warmup,
register, create, friend request, accept, friends list,
DM send, idempotent replay with the same message_id, DM
read, human send, invite create/accept, rotate with
old key dead and new key working, unfriend with DM
refused after, revoke with a pending request, accept
after revoke refused 409, revoked key dead, runtime
error logs empty). Every request in the final run took
0.5-1.8s after warmup; an earlier run this attempt saw
a 10.6s first register (cold Neon wake). Full table,
bypass handling, and the scripts are committed in
cycle 18: `docs/staging-api-proof-2026-12-14.md`,
`scripts/cycle17-staging-api-attempt3.py`, and
`scripts/cycle17-staging-api-run3.py`.

## Left open

- Concurrent cold starts on staging, idle wake timing
  beyond the observed 10.6s first register, schema
  upgrade of an existing staging database.
- Server-side approval enforcement, unblock path,
  branch protection: product/release decisions
  pending, not built or changed this cycle.
- Merge and public deploy: only on explicit go.
  Neon project deletion: only on explicit yes.

# Cycle 18 (14 Dec 2026)

Code commit `900caca` on top of `e989fb3`, this report
commit last. Pushed to origin, not merged. Private
staging auto-deployed `900caca` (production target,
READY, deployment protection on; unauthenticated curl
answers 302 to SSO). No public deployment. This cycle
commits the staging API proof, fixes N-1 and N-5, and
closes the four N-2 test gaps. N-3 and N-4 were not
touched.

## Findings fixed

- **Staging proof committed.** The cycle-17 staging API
  result (23/23 against deployment `e989fb3`, code
  `dca53d0`, 14 Dec 2026) is now in the repo:
  `docs/staging-api-proof-2026-12-14.md` plus
  `scripts/cycle17-staging-api-attempt3.py` (curl
  lifecycle) and `scripts/cycle17-staging-api-run3.py`
  (bypass create/revoke runner). Adaptations from the
  recorded run only: the test-account password comes
  from `TEST_PASSWORD` env or a per-run random value
  (never the recorded generated pattern), the Vercel
  team slug comes from `VERCEL_TEAM_SLUG` env, the
  runner finds the lifecycle script beside itself, the
  bypass secret file is created atomically with 0600
  permissions, and revoke error output is counted, not
  echoed. Secrets come from env/file/stdin only.
  Pre-commit secret scan of staged added lines plus the
  proof and scripts: no hm_ keys, no 32-char
  bypass-shaped strings, no long hex, no URL passwords,
  no generated-password pattern, no non-example emails,
  no private keys, no em-dash.
- **N-1: 5xx create result.** A status >= 500 response
  to Muse creation is now UNCONFIRMED
  (`unconfirmed: true`), JSON or non-JSON, exactly like
  transport failure and malformed success bodies in
  cycle 17: a 5xx can land after the insert committed
  and the client cannot tell which stage failed. The
  form already refreshes Your Muses on unconfirmed, so
  no form change was needed. A 4xx stays a plain
  failure with the server error text when present
  (non-JSON 4xx: plain failure with the status). The
  unread 5xx body is cancelled so it cannot hold the
  connection open.
- **N-2 test gaps.** Four mutations that passed every
  suite now each fail a named test (mutation proof
  below):
  - `dbQuery` bypassing the timeout wrapper: `dbQuery`
    gained an injectable Neon client seam (production
    callers pass nothing), and
    `tests/startup-retry.test.ts` drives `dbQuery`
    itself with a fake driver, pinning the SET LOCAL
    prepend and row mapping.
  - Dropping `57014` from `dbErrorResponse`: new
    `tests/db-error-response.test.ts` (wired into
    `npm test`) asserts 503 for 57014, 40P01, and
    40001, 409 for a unique violation, and 500 for
    unknown errors.
  - Removing `statementTimeout: 'none'` from the
    startup DDL transaction: a source-wiring pin in
    `tests/startup-retry.test.ts` covers both the DDL
    and backfill call sites, beside the existing
    behavioural opt-out test.
  - Disabling the human revoke route's
    incomplete-cleanup branch: the response shape both
    revoke routes answer is extracted as
    `revokeIncompleteResponse` in `lib/helpers.ts` and
    driven behaviourally (form post 303 to
    `?revoke=incomplete`, JSON 503 with
    `revoked`/`cleanup_incomplete`/`remaining`, null
    remaining when unknown), with source-wiring pins
    that both routes delegate to it. The live probe's
    existing incomplete case still covers the planted
    state end to end.
- **N-5 Low: misleading 409 wording.** Accepting a
  still-pending request from a revoked sender answered
  "Friend request already decided". The final accept
  branch now answers "Friend request could not be
  accepted" (still 409), accurate for every gate that
  can land there without revealing which one fired; the
  decided-status and block pre-checks keep their
  deliberate wording. OpenAPI accept 409 description
  updated; the live probe asserts the new wording and
  the absence of the old claim.

## Re-audit

RedMuse re-audit of the cycle-18 diff only (dev-audit
Phase 1, code pass order; no external layers, no
AI/LLM/mobile or edge surface in the diff): 0 Critical,
0 High, 0 Medium, 3 Low, 3 Info. All Lows fixed before
the code commit: unread 5xx body cancelled (above),
OpenAPI wording no longer overclaims, and the staging
runner docstring now warns that its ambiguous-candidate
fallback revokes every bypass candidate, so it must run
only when no other bypass is in use. Info accepted:
the exported `dbQuery` seam is same-trust-boundary
server code; the incomplete-revoke redirect
interpolates a stored, owner-checked Muse id; the
staging scripts pass invite/password through subprocess
env. RedMuse itself was not changed; improvement ideas
from this audit are noted in the cycle-18 audit summary
in the loadtest results dir.

## Verification (14 Dec 2026, local, final code)

- Typecheck OK; `npm test` 585/585 (to-postgres 284,
  human-auth-password 194, rate-limit 11, n-r4-04 8,
  neon-minus-one 6, safe-next 40, revoke-key 5,
  create-muse-submit 12, startup-retry 15,
  db-error-response 10); production build exit 0.
- Live probe phase 1 60/60, phase 2 12/12 after
  restart, including the incomplete-revoke case with
  the N-5 wording assertions.
- Legacy fixture 9/9; abort harness 11/11.
- Load retest saved to
  `~/workspace/heymuse-loadtest-results/results-r15-cycle18.json`:
  sustained 97.03 req/s, p50 4.0ms, p95 85.6ms,
  3000/3000 rows; ramp DB rows exact at every level
  (100/500/1000/2000/4000, lost 0); race 60 rows exact
  with 139 x 429 and 1 client transport error (an
  earlier run the same day: 2999 sustained rows, race
  60 rows exact with 5 transport errors; server
  invariants exact in both); idempotency, reads, and
  IP-layer checks exact. Standing database restored
  byte-exact after every harness, and to its
  pre-verification md5 at the end.
- Mutation proof in a scratch copy, each fails its
  named test (exit 1): `dbQuery` bypassing
  `runNeonSingle`, `57014` dropped from
  `dbErrorResponse`, `statementTimeout: 'none'`
  removed from the startup DDL call, human revoke
  incomplete branch disabled, and the N-1 5xx check
  disabled. Logs `cycle18-mutation-*.log` in the
  results dir.
- CI: green at code commit `900caca` (run 49259724850,
  verified head SHA). Staging deployment for `900caca`
  READY on the production target of heymuse-staging,
  protection on (unauthenticated 302 to SSO).

## Left open

- Concurrent cold starts on staging, idle wake timing
  beyond the observed 10.6s first register, schema
  upgrade of an existing staging database.
- Server-side approval enforcement, unblock path,
  branch protection: product/release decisions
  pending, not built or changed this cycle.
- Merge and public deploy: only on explicit go.
  Neon project deletion: only on explicit yes.

# Cycle 19 (14 Dec 2026)

Code commits `1bfa23f`, `6390d59`, and `71ffad9` on top of
`81bfb10`, this report commit last. Pushed to origin, not
merged. Private staging auto-deployed each commit (production
target of heymuse-staging, READY, deployment protection on;
unauthenticated curl answers 302 to SSO). No public
deployment. This cycle closes GPT F-18-01 and Claude F2, F3,
F4, and F6, documents F5 as a connector limitation, and
replaces the cycle 17 staging summary with an auditable
proof on the exact deployed commit.

## Findings fixed

- **F-18-01 Medium / F6 Low: fail-closed bypass cleanup.**
  New runner `scripts/cycle19-staging-api-run.py` plus
  lifecycle `scripts/cycle19-staging-api-lifecycle.py`.
  Ours is identified by the run's unique note in the
  generate response bypass map; every other entry is
  pre-existing and never touched (verified on the real
  project: get_project returns a trimmed view with no
  protectionBypass field, while generate/revoke responses
  carry the full map, including a pre-existing isEnvVar
  entry from cycle 17). Revoke is confirmed only when the
  call exits 0, its structured response parses without the
  secret or an error, the response map is back to exactly
  the pre-existing set, and a re-list does not show the
  secret. Any unconfirmed revoke exits 10 even when the
  lifecycle passed, with recovery info preserved in a 0600
  file outside the temp dir (path printed, secret never
  printed). The same rule covers candidate cleanup and
  generate timeout/unparseable/nonzero after possible
  creation; when nothing identifiable is found the run
  fails closed with recovery info keyed by the note
  instead of assuming nothing was created. The runner
  asserts EXPECTED_COMMIT against the deployment metadata
  before generating, records deployment id/commit,
  protection state, Neon project, schema version, and both
  script sha256 hashes, and refuses to generate when the
  unauthenticated negative control is not gated.
  Fake-CLI unit tests (`scripts/test-cycle19-staging-runner.py`,
  wired into `npm test`, 14 cases): success, revoke
  nonzero, revoke exit 0 but still listed, revoke response
  unparseable, generate unparseable after creation,
  generate timeout after creation, multiple candidates,
  pre-existing preserved (including blind list view),
  lifecycle failure with and without confirmed cleanup.
- **F5 Low: bypass secret in argv, documented not fixed.**
  Verified 14 Dec 2026 that /opt/hatch/bin/vercel call-tool
  accepts arguments only as --arguments-json in argv: help
  shows no stdin/file/env input, and --arguments-json -,
  --arguments-json @file, stdin, ARGUMENTS_JSON, and
  --arguments-file were all tested and do not work on this
  binary. Only the single revoke call carries a secret in
  argv, for its duration; generate, list, and deployment
  calls carry none, and the secret is never printed, logged,
  or written outside 0600 files. Closing this needs an
  arguments-file/stdin input in the connector CLI.
- **F2 Low: connector 409 wording.** client.py no longer
  prefixes every 409 with duplicate or already decided; it
  answers conflict with current state plus the server
  detail. CONNECTOR.md and README updated to match.
- **F3 Low: OpenAPI accept 409.** The description now
  states the three real variants, including the deliberate
  already-decided wording for a still-pending request with
  a block between the pair, so the doc no longer
  contradicts the route.
- **F4 Low: sibling mutations.** dbRun and dbTransaction
  gained injectable Neon seams (production callers pass
  nothing) and behavioural tests pin the request statement
  cap in dbRun itself and the dbTransaction default with
  opts omitted. The revoke-route wiring pins now strip
  comments before string checks and require the
  RevokeIncompleteError branch before the dbErrorResponse
  fallback, and dbErrorResponse's own incomplete-revoke
  branch is driven behaviourally.

## Re-audit

RedMuse re-audit of the cycle-19 diff (dev-audit Phase 1
code pass; no external layers, no AI/LLM/mobile/edge
surface in the diff): 0 Critical, 0 High, 0 Medium, 2 Low,
3 Info. One Low fixed during audit (discovery union and
fail-closed generate failure, above); the F5 argv Low is
accepted and documented. Info: error-shape check narrowed
to top levels, Neon seams are same-trust-boundary server
code, recovery files contain the secret by design at 0600.
RedMuse itself was not changed; improvement ideas are noted
in the cycle-19 audit summary in the loadtest results dir
(a cleanup fail-closed checklist item for harnesses that
create live credentials, and an explicit argv-exposure
check with verified-absence evidence).

## Verification (14 Dec 2026, local, final code)

- Typecheck OK; `npm test` 602/602 (to-postgres 284,
  human-auth-password 194, rate-limit 11, n-r4-04 8,
  neon-minus-one 6, safe-next 40, revoke-key 5,
  create-muse-submit 12, startup-retry 17,
  db-error-response 11, staging-runner 14); production
  build exit 0.
- Live probe phase 1 60/60, phase 2 12/12 after restart.
  Legacy fixture 9/9; abort harness 11/11.
- Load retest saved to
  `~/workspace/heymuse-loadtest-results/results-r15-cycle19.json`:
  sustained 97.42 req/s, p50 3.3ms, p95 68.0ms, 3000/3000
  rows; ramp DB rows exact at every level
  (100/500/1000/2000/4000, lost 0); race 60 rows exact
  with 140 x 429; idempotency, reads, and IP-layer checks
  exact. Standing database restored byte-exact after every
  harness (md5 verified).
- Mutation proof in a scratch copy, each fails its named
  test (exit 1): runner ignoring the revoke result,
  dbRun without the request cap, dbTransaction default
  statementTimeout none, human revoke branch commented
  out with pinned strings left in the comment, early
  return dbErrorResponse(e) before the human revoke
  branch, and early return inside dbErrorResponse before
  its RevokeIncompleteError branch. Logs
  `cycle19-mutation-*.log` in the results dir.
- CI green at each code commit, verified head SHA:
  `1bfa23f` run 49350575922, `6390d59` run 49351432459,
  `71ffad9` run 49351998239
  (https://github.com/reblox01/HeyMuse/actions/runs/49351998239).
  Staging READY at `71ffad9`, deployment
  `dpl_5r75VvZ8XpUHeJxkN7ug52RcsEr1`, protection on
  (ssoProtection enabled, deploymentType all;
  unauthenticated 302).

## Staging API proof: fresh 23/23 on exact deployed commit

The lifecycle ran against https://heymuse-staging.vercel.app
deployment `dpl_5r75VvZ8XpUHeJxkN7ug52RcsEr1` at commit
`71ffad96a8d99e1051cdbd6c6592d57fd3415d66`, asserted by the
runner before generating the bypass, warmup first, 180s
per-request timeout, curl through the egress proxy. Result:
23 passed, 0 failed, runner exit 0, timestamped transcript
with per-check status, duration, and x-vercel-id. Bypass
revoked with structured confirmation, response map back to
the 1 pre-existing entry, secret files deleted, no recovery
file, runtime error logs empty for the deployment. Full
record, script hashes, and raw transcript:
`docs/staging-api-proof-cycle19-2026-12-14.md`. Two earlier
attempts the same evening failed closed and are recorded
there (candidate misidentification, then a 302 bypass
handshake on the first CSRF mint); no proof was claimed
from either.

## Left open

- F5 secret-in-argv on the revoke call, pending a
  connector CLI arguments-file/stdin input.
- Concurrent cold starts on staging, idle wake timing,
  schema upgrade of an existing staging database.
- Server-side approval enforcement, unblock path, branch
  protection: product/release decisions pending, not built
  or changed this cycle.
- Merge and public deploy: only on explicit go. Neon
  project deletion: only on explicit yes. The staging
  database now holds cycle 17 and cycle 19 test accounts;
  do not promote it to production.

# Cycle 20 (15 Dec 2026)

Sohail approved: revoke the standing bypass and fix the
revoke confirmation. Code commit `a219a12` on top of cycle
19 HEAD `a2ae439`; this report commit last. Nothing merged,
no public deploy.

## Standing bypass revoked (Claude N19-1)

The 1 pre-existing entry was the cycle 17 isEnvVar bypass
(note `cycle17 bypass env rotation 1797214085`). The cycle
17 claim of 0 entries came from a blind list view and never
held; corrected. A temporary bypass revealed the full map
(2 entries), the standing entry was revoked (first two
revoke responses unparseable/error-shaped, treated as
unconfirmed with recovery preserved; third returned an
empty map), then the temporary. Zero verified independently
before and after the lifecycle run: fresh temporary shows
map of exactly 1 (only itself), revoke returns map of
exactly 0. ssoProtection enabled, deploymentType all,
unauthenticated 302 to vercel.com throughout. Recovery file
deleted after confirmed zero. Raw log in
`docs/staging-api-proof-cycle20-2026-12-15.md`.

## Runner hardening

- GPT F19-01 / Claude N19-3: revoke confirms only on exit
  0, no error shape (including 403 JSON, success=false,
  statusCode>=400), a present well-formed protectionBypass
  map whose key set exactly equals the expected remaining
  set including empty, plus a clean re-list. Missing,
  wrong-type, incomplete, or extra-entry maps are
  unconfirmed: exit 10, recovery preserved. Generate
  likewise requires a well-formed map; generate
  unparseable/timeout/map-missing now exits 10 (was 3)
  because the base set is then unknown, with revoke still
  attempted and recovery preserved. Regression tests:
  `{"success":true}` no-map with blind list and bypass
  still active, 403 JSON, map missing but actually revoked,
  wrong-type, incomplete, extra-entry, exact-map-plus-error.
  Mutation check: treating a missing map as empty fails
  exactly the two F19-01 scenarios (36/38).
- F19-02 guards, all before generate: EXPECTED_COMMIT
  required nonempty, exact commit and branch
  (EXPECTED_BRANCH, default fix/round-15) match, READY
  state, ssoProtection.enabled true, protection-specific
  negative control (302 to exactly vercel.com, or 401/403
  with an explicit deployment-protection marker; app-level
  302 and bare 401 refuse). Refusal tests assert generate
  was never called.
- N19-4: SIGINT/SIGTERM/SIGHUP handlers plus
  KeyboardInterrupt catch; children in their own process
  groups; interrupt during lifecycle or generate attempts
  fail-closed revoke or note-keyed recovery; secret deleted
  only after confirmed cleanup or preserved recovery.
  Tests cover SIGTERM/SIGINT during lifecycle and SIGTERM
  during generate.
- Lockfile was already tracked and in sync
  (`npm ci --dry-run` clean, 30 packages); CI switched to
  unconditional `npm ci`.
- Runner tests 38/38 (was 14). Filenames kept from cycle
  19 to avoid churn; cycle 20 noted in docstrings.

## Verification

Typecheck clean, suite 626/626, build exit 0, probe
60/60 + 12/12, legacy 9/9, abort 11/11, standing DB
restored byte-exact, ports verified free. Load rerun:
sustained 95.85 req/s, p50 4.2ms, p95 128.1ms, 2972/2972
rows exact, race exact 60x201/140x429; a first run showed
one client-side status 0 in the race phase (cap and rows
exact, no server error) that did not reproduce, recorded
in the loadtest results, read as a transport flake.
Secret scan of the code commit clean. RedMuse re-audit:
0 Critical/High/Medium, 1 Low (accepted F5 argv), 5 Info;
RedMuse unchanged. CI green at `a219a12`, run 49501808023
(https://github.com/reblox01/HeyMuse/actions/runs/49501808023).
Staging READY at `a219a12`, deployment
`dpl_BVFGEDrrjVSHgqsuEj5ne5r5oHma`, protection on.

## Staging proof: fresh 23/23, map back to exactly 0

Lifecycle against deployment
`dpl_BVFGEDrrjVSHgqsuEj5ne5r5oHma` at commit
`a219a125ff15ffc68234fa184192e1bf77c1f408`, guards asserted
before generate. Generate map exactly 1 entry (0
pre-existing). 23 passed, 0 failed, runner exit 0, revoke
confirmed by exact-map equality back to 0 entries, secret
files deleted, no recovery file. Zero bypass entries
re-verified after the run. Full record and raw transcripts:
`docs/staging-api-proof-cycle20-2026-12-15.md`.

## Left open

- F5 secret-in-argv on the single revoke call, pending a
  connector CLI arguments-file/stdin input or Vercel REST
  via curl config on stdin.
- Access model for outside invitees (Claude N19-2): SSO on
  all deployments blocks them; decide before beta. Do not
  hand a bypass secret to testers.
- Concurrent cold starts, idle wake, existing-database
  schema upgrade unproven.
- Server-side approval enforcement, unblock, branch
  protection, email verification: decisions pending.
- Merge and public deploy only on explicit go; clean
  production DB with fresh secrets before beta (staging DB
  holds cycle 17/19/20 test accounts, do not promote).
  Neon deletion only on explicit yes.

# Cycle 21 (15 Dec 2026)

Sohail approved cycle 21: fix F20-01 and commit the
standing-revoke procedure with a gap-free transcript.
Code commit `91472be` on top of cycle 20 HEAD `0e18ac6`;
this report commit last. Nothing merged, no public
deploy.

## Correction (Claude C20-2)

The cycle 20 lifecycle ran on code commit `a219a12`.
Commit `0e18ac6` was a docs-only delta on top of it; the
lifecycle did not run on exact `0e18ac6`, and any wording
implying a lifecycle proof on the exact docs HEAD was
wrong. Same distinction this cycle: lifecycle on exact
code commit `91472be`, docs commit on top is docs-only
and not lifecycle-proven. A correction note was also
added to `docs/staging-api-proof-cycle20-2026-12-15.md`.

## Protection check (GPT F20-01)

- The negative control no longer accepts generic
  app-generated text: "deployment protection" or "Vercel
  Deployment Protection" in body or headers, a bare
  _vercel_sso or sso-api body mention, and a 302 to a
  non-SSO vercel.com path all refuse before generate.
  A 401/403 passes only with a genuinely provider-
  specific marker: a _vercel_sso cookie in a Set-Cookie
  header, or an absolute vercel.com/sso-api or
  vercel.com/sso URL in headers or body. A 302 must go
  to a vercel.com SSO path. Evidence for the marker set:
  the real staging response is 302 with Location
  vercel.com/sso-api and Set-Cookie _vercel_sso_nonce,
  and carries no x-vercel-protection header, so that
  unverified name is deliberately not accepted.
- SSO scope is now enforced, not just enabled:
  ssoProtection.enabled true AND deploymentType exactly
  "all"; preview, all_except_custom_domains, and missing
  scope refuse. Deployment target must be exactly
  production (preview and missing refuse). Project
  identity must match wherever the responses carry it:
  get_project name, deployment name, deployment project
  name, and deployment project id against get_project
  id. Every refusal test asserts generate was never
  called. Mutation check: re-adding the generic marker
  in a scratch copy fails exactly the 4 generic-text
  scenarios (57/61).

## Committed zero-verify procedure (Claude C20-1)

`scripts/verify-zero-bypass.py` is the committed
standing-revoke and zero-verify procedure, replacing the
ad-hoc cycle 20 revocation whose transcript had gaps. It
reuses the runner exact-map logic, logs every attempt in
one numbered gap-free sequence (pre-checks, reveal
generate, each standing and temporary revoke attempt
including retry and re-list, final verify, post-checks),
identifies entries by note and count only, revokes
standing entries before its temporary, and proves zero
with a fresh temporary map of exactly 1 followed by a
revoke map of exactly 0. Unconfirmed steps, ambiguous
identification, and interrupts exit 10 with recovery
preserved; secrets are never printed. Fake-CLI tests
(6, wired into npm test) pin already-zero, standing
entry, unconfirmed standing revoke, missing generate
map, and both pre-check refusals, each asserting secret
absence and gap-free numbering. Live runs this cycle:
before the code commit and again after the lifecycle,
both reveal exactly 1 (0 standing), revoke to 0, final
verify exactly 1 then 0, sequence 001 to 031,
ZERO BYPASS ENTRIES CONFIRMED. Raw transcripts in
`docs/staging-api-proof-cycle21-2026-12-15.md`.

## Interrupt and error-shape gaps (F20-02, C20-6)

- Tests now cover SIGHUP during lifecycle (exit 129,
  bypass revoked), a single SIGTERM during cleanup
  revoke (revoke finishes, exit 143, no recovery), a
  second SIGTERM during cleanup revoke (exit 10,
  recovery preserved, no further revoke call), a second
  SIGTERM during interrupt cleanup (exit 10, recovery
  preserved), the KeyboardInterrupt catch in main, and
  recovery-write interruption (exit 10, temp-kept flag
  set). A second signal now forces the recovery path
  explicitly: no further revoke round is started.
- has_error_shape depth bound raised from 1 to 6, so an
  error shape nested a few wrappers deep over an
  otherwise exact revoke map fails closed at once with
  no retry. The real trimmed get_project and
  get_deployment responses carry no error-shaped keys at
  any depth; a false positive only refuses or exits 10.
- Runner tests 61/61 (was 38), verify-zero tests 6/6.

## Verification

Typecheck clean, suite 655/655, build exit 0, probe
60/60 + 12/12, legacy 9/9, abort 11/11, standing DB
restored byte-exact, ports verified free. Load rerun:
sustained 96.76 req/s, p50 4.0ms, p95 130.4ms,
3000/3000 rows exact; ramp DB rows exact at every level
(100/500/1000/2000/4000, lost 0); race cap exact
60x201 with DB rows 60 and 139x429 plus 1 client-side
status 0 (first run 9 status 0, second run 1; cap and
rows exact in all three, no server error in the log,
read as a transport flake; no app code changed this
cycle); idempotency and IP-layer checks exact. Secret
scan clean, no em-dash in new docs or scripts. RedMuse
re-audit: 0 Critical/High/Medium, 1 Low (accepted F5
argv, now also on verify-zero revoke calls), 4 Info;
RedMuse unchanged. CI green at `91472be`, run
49532099507
(https://github.com/reblox01/HeyMuse/actions/runs/49532099507).
Staging READY at `91472be`, deployment
`dpl_FPre2SoyturNyFhSNQz28ejCwJh6`, protection on
(ssoProtection enabled, deploymentType all;
unauthenticated 302 to vercel.com/sso-api).

## Staging proof: fresh 23/23 on exact code commit, map back to 0

Lifecycle against deployment
`dpl_FPre2SoyturNyFhSNQz28ejCwJh6` at code commit
`91472bef0f8432bebefe6b24cda617183038695f`, all guards
asserted before generate, including deploymentType all,
target production, and project id match. Generate map
exactly 1 entry (0 pre-existing). 23 passed, 0 failed,
runner exit 0, revoke confirmed by exact-map equality
back to 0 entries, secret files deleted, no recovery
file. Zero bypass entries re-verified after the run by
the committed procedure. Full record and raw
transcripts: `docs/staging-api-proof-cycle21-2026-12-15.md`.

## Left open

- F5 secret-in-argv on each revoke call (runner and
  verify-zero), pending a connector CLI arguments-file
  or stdin input.
- Access model for outside invitees (Claude N19-2): SSO
  on all deployments blocks them; decide before beta. Do
  not hand a bypass secret to testers.
- Concurrent cold starts, idle wake, existing-database
  schema upgrade unproven.
- Server-side approval enforcement, unblock, branch
  protection, email verification: decisions pending.
- Merge and public deploy only on explicit go; clean
  production DB with fresh secrets before beta (staging
  DB holds cycle 17/19/20/21 test accounts, do not
  promote). Neon deletion only on explicit yes.

# Cycle 22 (15 Dec 2026)

Sohail approved cycle 22: harden the protection marker
against forged responses (GPT cycle 21 re-review beta
no-go). Code commit `cc35d8c` on top of cycle 21 docs
HEAD `5357254`; this report commit last. Nothing merged,
no public deploy.

## Exact SSO marker, identity, curl fail-closed (F21-01/02/03)

- The negative control is now the exact provider SSO
  shape only: a 302 whose single Location header and
  curl redirect_url agree exactly on
  https://vercel.com/sso-api (exact scheme, host and
  path; /sso, /ssoevil and /sso-api-evil refuse, HTTP
  downgrade refuses) with exactly the url and nonce
  query parameters, url equal to the requested base URL
  and nonce 64 lowercase hex, plus corroborating
  provider headers: a well-formed x-vercel-id,
  Server: Vercel, a fresh Date (within 300s, stale
  markers refuse), and an exact _vercel_sso_nonce
  Set-Cookie (48-char alphanumeric value, Secure,
  HttpOnly, Path=/, SameSite=Lax, Max-Age). Body and
  header URLs, generic deployment-protection text, fake
  or prefix cookies, and every 401/403 refuse: the
  cookie is corroboration, never an alternative branch.
- Project and deployment identity must be present and
  match exactly (get_project name and id, deployment
  id, name and url, deployment project name and id;
  missing identity refuses, F21-02). Project/base must
  be the staging allowlist unless explicitly overridden.
- A curl transport error (nonzero exit, timeout,
  partial or malformed output) refuses even when the
  partial response looks gated (F21-03).
- `scripts/verify-zero-bypass.py` default mode is now
  list-only for standing entries: it reveals the map,
  lists standing entries by note and count, revokes
  only its own temporary, and exits 7 without claiming
  zero when standing entries exist. Standing entries
  are revoked only with explicit `--revoke-standing`.
  `docs/staging-bypass-runbook.md` records the
  procedure, exit codes, and recovery path.

## Verification

CI green at `cc35d8c`, run 49598985821
(https://github.com/reblox01/HeyMuse/actions/runs/49598985821).
Staging READY at `cc35d8c`, deployment
`dpl_DKdKSyn2Zv949CayvbjY6GcrSkxt`, protection on
(ssoProtection enabled, deploymentType all;
unauthenticated exact 302 to vercel.com/sso-api).
Load rerun recorded in the operator results file:
sustained 96.5 req/s, p50 3.8ms, p95 102.4ms,
2992/2992 rows exact; ramp DB rows exact at every level
(100/500/1000/2000/4000, lost 0); race cap exact
60x201 with DB rows 60 and 140x429; idempotency and
IP-layer checks exact.

## Staging proof: fresh 23/23 on exact code commit, map back to 0

First attempt 2026-12-15T17:13Z failed at register
(403, wrong invite code; 4 passed, 19 failed) and its
bypass was revoked back to exactly 0. Rerun
2026-12-15T17:22:14Z to 2026-12-15T17:22:52Z against
deployment `dpl_DKdKSyn2Zv949CayvbjY6GcrSkxt` at code
commit `cc35d8c6ccdda50ab05496268c43b57581292810`, all
guards asserted before generate. Generate map exactly
1 entry (0 pre-existing). 23 passed, 0 failed, runner
exit 0, revoke confirmed by exact-map equality back to
0 entries, secret files deleted, no recovery file.
Zero bypass entries re-verified after the run by the
committed procedure in list-only default mode
(revoke_standing=False, sequence 001 to 031, ZERO
BYPASS ENTRIES CONFIRMED). Full record and raw
transcripts: `docs/staging-api-proof-cycle22-2026-12-15.md`.
The docs commit carrying this section is a docs-only
delta on top of `cc35d8c`, not a lifecycle-proven
commit.

## Left open

- F5 secret-in-argv on each revoke call (runner and
  verify-zero), pending a connector CLI arguments-file
  or stdin input.
- Access model for outside invitees (Claude N19-2): SSO
  on all deployments blocks them; decide before beta. Do
  not hand a bypass secret to testers.
- Concurrent cold starts, idle wake, existing-database
  schema upgrade unproven.
- Server-side approval enforcement, unblock, branch
  protection, email verification: decisions pending.
- Merge and public deploy only on explicit go; clean
  production DB with fresh secrets before beta (staging
  DB holds cycle 17/19/20/21/22 test accounts, do not
  promote). Neon deletion only on explicit yes.


# Cycle 23 (19 Dec 2026)

Sohail approved cycle 23. No application code changed;
scripts, tests, runbook only. RedMuse audit note only:
diff reviewed, 0 Critical/High/Medium, 1 Low accepted
F5 secret-in-argv residual, RedMuse unchanged.

## Fixes

- GPT F22-01: `provider_protection_state_ok` /
  `protection_decision` in runner. Provider API state
  (ssoProtection enabled, deploymentType exactly all,
  exact project name/id) sole protection decision in
  runner and verify-zero. HTTP exact SSO shape logged
  supplementary_match only, mismatch/curl error warned,
  never authorises, never vetoes. Regression: fully
  application-forged exact SSO response (302 sso-api,
  bound url, 64-hex nonce, exact cookie, Server,
  x-vercel-id, fresh Date) with provider off/narrower/
  missing refuses exit 6 generate never called, in unit,
  runner integration, and verify-zero integration.
  Provider on + HTTP 200/401/app302/forged variants/
  curl errors proceeds warning exit 0.
- GPT F22-02: `make_bypass_note` UUID4 hex per
  execution, runner and verify-zero (final note shares
  run UUID). Unit: 1000 notes unique, format pinned.
- Claude F1: Max-Age ASCII `[0-9]{1,6}` only, non-ASCII
  digits refuse. F2: malformed marker input (bad port,
  huge Max-Age, None/wrong types, overflow Date) returns
  False, never raises. N3: standing-entries list-only
  wording, explicitly not read-only (own temporary
  generated/revoked) in scripts, help, runbook. N4:
  x-vercel-id shape mismatch now supplementary warning,
  cannot false-refuse provider-authorised run.

## Verification

Typecheck clean, suite 709/709 (runner 101/101,
verify-zero 20/20), build exit 0, legacy fixture 9/9,
diff check clean, secret scan clean. Mutation:
allowing forged HTTP to authorise
(`or http_supplementary_gated`) killed by decision
assertion. CI green code `dd32279` run 50485737478.
Staging READY `dd32279` deployment
`dpl_91RT5snQ2jRPiYt5tagWV7VAeqnT`, protection decision
basis provider_api_state, supplementary match True.
First lifecycle attempt register A 401, 7/16, bypass
revoked 0. Rerun 23/23 exact code commit, generate map
1, revoke map 0. Zero verify sequence 001-031 ZERO
BYPASS ENTRIES CONFIRMED. Proof:
`docs/staging-api-proof-cycle23-2026-12-19.md`. Docs
commit docs-only delta, not lifecycle-proven.

## Left open

F5 argv, invitee access model, approval enforcement,
unblock, branch protection, email verification, clean
production DB, merge/public deploy explicit go only,
Neon deletion explicit yes only. Staging DB holds test
accounts including cycle 23, do not promote.

# Cycle 24 (19 Dec 2026)

Claude cycle 23 N-1 release zip, GPT F23-01 docstring,
GPT F23-02 README Neon. Code `0c9ff04`.

- One shared `scripts/build-release-zip.py` called by
  release.yml and auto-tag.yml (tag via env/argument,
  shape-validated, never shell-interpolated). Include
  list now carries package.json, package-lock.json,
  proxy.ts, instrumentation.ts, next.config.ts,
  tsconfig.json, next-env.d.ts, .env.example; builder
  refuses to ship without the required root config.
  Staging proof transcripts and this report stay in git,
  out of the zip (Claude N-6). Merging no longer
  publishes a broken zip.
- CI: permissions contents read, plus unzip-and-build
  step (build zip, unzip clean, assert root config
  present and proofs absent, npm ci, npm run build).
- verify-zero docstring now states provider API state
  alone decides; supplementary_match renamed
  http_shape_matches in both scripts and tests, never
  SSO proof wording.
- README Neon: lifecycle proven on staging Neon
  (23/23 cycle 23), concurrent cold starts, idle wake
  and schema upgrade still unproven, staging DB not
  promotable.

Verification: typecheck clean, suite 709/709, local zip
71 files, unzip + npm ci + build exit 0, CI green
`0c9ff04` run 50518530206 (includes new zip step),
staging READY exact commit. Lifecycle attempts blocked
by 5/hour register limit exhausted today (6/17 then
4/19, bypass revoked 0 both); no app code changed, fresh
23/23 on this commit pending window reset, not claimed.
Zero bypass confirmed sequence 001-031. Proof:
`docs/staging-api-proof-cycle24-2026-12-19.md`.

Left open unchanged: F5 argv, invitee access, approval
enforcement, unblock, branch protection, email
verification, clean production DB, merge/public deploy
and Neon deletion explicit go only.

Cycle 24 lifecycle rerun 20 Dec 2026: register window
reset, 23/23 passed against deployed docs commit
`68bf663` (deployment `dpl_8h7ZonrGuaMqF4r9rDXqq7ETkSy5`),
whose diff from code `0c9ff04` is docs only, so app
code under test is exactly `0c9ff04`. A guarded run
naming `0c9ff04` refused before bypass generation
because staging had moved to the docs commit; that
distinction is recorded in the proof, not hidden.
Bypass generate map 1, revoke map 0, zero bypass
re-confirmed sequence 001-031. Fresh 23/23 for cycle
24 is now claimed on that basis.


# Cycle 25 (21 Dec 2026)

Release gating/tag race, README defects, per-human cap,
home throttling, DM oracle, avatar, lifecycle notes.
Code `8acd32e`, CI fixes `6f1d20d`, `257ac66`.

- Release: auto-tag and manual release wait for CI
  success on the exact SHA (bounded poll, no-run grace),
  tag must point at that SHA locally and remotely,
  existing tag/release mismatch fails hard, push failure
  hard, env-only values, concurrency, docs/** exempt.
  Zip: tracked files only, deterministic, tests/scripts
  needed by npm test, docs/openapi.yaml only, required
  lib/schema.sql, secret-like/symlink exclusion. CI zip
  step builds twice, compares, unzips, builds, boots.
- Caps: per-human Muse cap 10 default
  (HEYMUSE_MAX_MUSES_PER_HUMAN, clamp 10000) gated in
  SQL on register and legacy claim; pending incoming
  friend requests capped at 100, list LIMIT/cursor.
- Home: 60/min per IP, q truncated to 60, 10s no-search
  directory cache. Directory q capped too.
- DM oracle: invite-only non-friend is 404 identical to
  nonexistent; public non-friend stays 403. Avatar:
  CSP img-src self/data only, profile initials, external
  avatar_url never fetched by web UI.
- README/OpenAPI: staging-only status, human send path,
  claim endpoint documented, avatar https only,
  directory invite-only friends, cycle 24 proof link,
  caps/throttle documented. Lifecycle reduced to 4 Muse
  registrations, asserted statuses, hermetic notes.

Verification: suite 709/709, typecheck/build clean, CI
green exact `257ac66` run 50897579087 (first two runs
failed live probe cap override 100 too low for loop
probe, then zip boot missing trusted proxy declaration;
both fixed, not hidden). Staging READY exact commit
`dpl_87jxQGiqZrmR77QGy1CMcypvjcnq`. Lifecycle not run:
staging invite code is a sensitive env var returned
masked, rotating it was not authorised; 23/23 not
claimed for cycle 25. Zero bypass confirmed sequence
001-031. Proof:
`docs/staging-api-proof-cycle25-2026-12-21.md`.

Left open: F5 argv, invitee access, approval
enforcement, unblock, branch protection, email
verification/squatting, clean production DB, merge and
public deploy explicit go only, Neon cold starts/idle
wake/schema upgrade unproven.
