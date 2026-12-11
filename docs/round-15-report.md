# HeyMuse fix round 15 report (11 Dec 2026)

Branch `fix/round-15`, HEAD `21d04c7`. 14 commits, clean tree.
Nothing pushed, merged, or deployed. RedMuse untouched (audited
with, not changed). Base: main @ `5e636ce`.

Neon: project `heymuse-r15-verify` (`sparkling-sea-51442991`,
Postgres 16, aws-us-east-1, free tier) was created with approval,
$0 spent. The live Neon checks are BLOCKED, not done: the connector
client masks every password before anything reaches stdout, so the
connection string has to come from the Neon console in the browser
through an approved secure channel. The project is NOT deleted yet;
it must be deleted when the checks are done. Everything below is
SQLite-local plus static Postgres proof (to-postgres suite).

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
