# Cycle 22 staging proof, 15 Dec 2026

Exact SSO marker, identity and curl fail-closed guards
(GPT F21-01 / F21-02 / F21-03), verify-zero list-only
default for standing entries, and a fresh 23-check
lifecycle on the exact deployed cycle 22 code commit.
Raw secret-free transcripts below.

## Lifecycle 23/23 on exact deployed code commit

- Branch `fix/round-15`, code commit
  `cc35d8c6ccdda50ab05496268c43b57581292810` on top of
  cycle 21 docs HEAD `5357254`. The docs commit that
  carries this file is a docs-only delta on top of it,
  not a lifecycle-proven commit.
- Staging https://heymuse-staging.vercel.app, deployment
  `dpl_DKdKSyn2Zv949CayvbjY6GcrSkxt`, production target
  of the private heymuse-staging project, state READY.
  The runner asserted EXPECTED_COMMIT and
  EXPECTED_BRANCH against deployment metadata, READY
  state, target exactly production, ssoProtection
  enabled with deploymentType exactly all, project and
  deployment identity present and matching, and the
  exact provider SSO negative control (302 to
  https://vercel.com/sso-api, provider_protection_marker
  True, curl_exit 0) before generating any bypass.
- Neon project heymuse-r15-verify (operator-recorded
  env), schema version 1 (lib/db.ts, read by the runner).
- CI green at the deployed code commit: GitHub Actions
  run 49598985821, head SHA
  `cc35d8c6ccdda50ab05496268c43b57581292810`, conclusion
  success,
  https://github.com/reblox01/HeyMuse/actions/runs/49598985821
- Scripts executed, sha256 (also printed by the runner
  and verify-zero):
  - `scripts/cycle19-staging-api-run.py`
    458c81365874b7deaa11ca75edd1d46c4d077eb6f80c049ed6f4688bec55e4e4
  - `scripts/cycle19-staging-api-lifecycle.py`
    b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144
  - `scripts/verify-zero-bypass.py`
    601e312f9480373db3078dc44cdf7e6888f42c8c1101e51377c52a56cbbc56a0
  - Runner unit tests
    `scripts/test-cycle19-staging-runner.py`
    e1a8e815b81185eb75c0268cf56d103fc81853529f3e876eb2ff565912f18007
  - Verify-zero unit tests
    `scripts/test-verify-zero-bypass.py`
    91b336052800f741534c31ce6bc60a0b9c27a6092ad3fbd1e9361a245af9130c
- First attempt at 2026-12-15T17:13Z failed at register
  (403, wrong invite code supplied by the operator;
  4 passed, 19 failed) and its bypass was revoked back
  to exactly 0. The rerun below at
  2026-12-15T17:22:14Z to 2026-12-15T17:22:52Z with the
  correct invite is the proof run: generate map exactly
  1 entry (ours by note, 0 pre-existing), 23 passed,
  0 failed, runner exit 0, revoke confirmed by exact-map
  equality back to exactly 0 entries, secret files
  deleted, no recovery file.
- Invocation shape: invite code on stdin only,
  VERCEL_TEAM_SLUG, EXPECTED_COMMIT, EXPECTED_BRANCH and
  TOOL_TIMEOUT=180 in env, warmup inside the lifecycle,
  curl via proxy as in previous cycles. No key,
  password, invite code, or bypass secret printed or
  logged. F5 residual unchanged: each revoke call
  carries the secret in argv because the connector CLI
  has no stdin/file arguments input.

## Zero bypass entries after the lifecycle

`scripts/verify-zero-bypass.py` in its cycle 22 default
list-only mode (revoke_standing=False) after the
lifecycle: reveal map exactly 1 (only the temporary,
0 standing), revoke to exactly 0, final verify exactly
1 then exactly 0, protection on throughout, sequence
001 to 031, ZERO BYPASS ENTRIES CONFIRMED. A further
run after the docs deployment is reported with the
cycle result; it cannot be inside this file because it
runs after the docs commit that carries it.

## Raw transcript: lifecycle run

```
2026-12-15T17:22:14Z runner start project=heymuse-staging base=https://heymuse-staging.vercel.app note='cycle22 staging api checks 1797355334'
2026-12-15T17:22:14Z runner sha256=458c81365874b7deaa11ca75edd1d46c4d077eb6f80c049ed6f4688bec55e4e4
2026-12-15T17:22:14Z lifecycle sha256=b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144 script=cycle19-staging-api-lifecycle.py
2026-12-15T17:22:14Z neon_project (operator env)=heymuse-r15-verify
2026-12-15T17:22:14Z schema_version (lib/db.ts)=1
2026-12-15T17:22:14Z expected_commit=cc35d8c6ccdda50ab05496268c43b57581292810 expected_branch=fix/round-15
2026-12-15T17:22:16Z bypass list-view count pre-run: 0
2026-12-15T17:22:16Z ssoProtection={"enabled": true, "deploymentType": "all"}
2026-12-15T17:22:16Z passwordProtection={"enabled": false, "deploymentType": null}
2026-12-15T17:22:16Z project name=heymuse-staging id_present=True
2026-12-15T17:22:17Z deployment id=dpl_DKdKSyn2Zv949CayvbjY6GcrSkxt url=heymuse-staging-2il7djf5f-0x8d.vercel.app state=READY target=production
2026-12-15T17:22:17Z deployment commit=cc35d8c6ccdda50ab05496268c43b57581292810 branch=fix/round-15
2026-12-15T17:22:17Z deployment name=heymuse-staging project_name=heymuse-staging project_id_match=True
2026-12-15T17:22:18Z unauthenticated GET / status=302 redirect_host=vercel.com redirect_path=/sso-api provider_protection_marker=True curl_exit=0 timeout=False stderr_bytes=0
2026-12-15T17:22:19Z bypass generate: exit=0 parse_ok=True timeout=False map_status=ok stderr_bytes=0
2026-12-15T17:22:19Z generate response bypass entries: 1 (ours by note: 1, pre-existing: 0)
2026-12-15T17:22:19Z bypass identified by unique note in generate response map
--- lifecycle output ---
2026-12-15T17:22:19Z lifecycle start base=https://heymuse-staging.vercel.app tag=c19-1797355339
2026-12-15T17:22:22Z REQ GET /api/directory status=401 3.30s x-vercel-id=cle1::iad1::fc9kl-1797355341127-bea385ceb960
2026-12-15T17:22:26Z REQ GET / status=200 3.08s x-vercel-id=sfo1::iad1::ltxxg-1797355344496-c7f6bca0093f
2026-12-15T17:22:27Z REQ GET /api/human/csrf status=200 1.28s x-vercel-id=pdx1::iad1::qf2s4-1797355347581-5748cf51cd3d
2026-12-15T17:22:27Z WARMUP 0 directory=401 home=200 csrf=200
2026-12-15T17:22:27Z PASS [1/23] warmup fast 
2026-12-15T17:22:27Z REQ GET /api/human/csrf status=200 0.66s x-vercel-id=sfo1::iad1::cvxs4-1797355348887-57ab2fa5a418
2026-12-15T17:22:29Z REQ POST /api/human/register status=201 1.91s x-vercel-id=sfo1::iad1::wqxtc-1797355349483-cc3a67ed868b
2026-12-15T17:22:29Z PASS [2/23] register human A status=201
2026-12-15T17:22:30Z REQ GET /api/human/csrf status=200 0.48s x-vercel-id=cle1::iad1::6wqw5-1797355351308-8400d750fd0c
2026-12-15T17:22:32Z REQ POST /api/human/register status=201 1.67s x-vercel-id=cle1::iad1::8t4vz-1797355351824-fa7b167b4659
2026-12-15T17:22:32Z PASS [3/23] register human B status=201
2026-12-15T17:22:32Z REQ POST /api/muses/register status=201 0.66s x-vercel-id=sfo1::iad1::dbk74-1797355353564-6972e4cad7f3
2026-12-15T17:22:33Z REQ POST /api/muses/register status=201 0.57s x-vercel-id=cle1::iad1::z65gb-1797355354141-df287c526c2b
2026-12-15T17:22:33Z PASS [4/23] create muses A1/B1 statuses=201/201
2026-12-15T17:22:33Z REQ POST /api/friends/request status=201 0.71s x-vercel-id=sfo1::iad1::dp87v-1797355354804-e1e0f1791e60
2026-12-15T17:22:33Z PASS [5/23] friend request A1->B1 status=201
2026-12-15T17:22:34Z REQ POST /api/friends/requests/fr_ca7f553271ea15bc/accept status=200 0.66s x-vercel-id=sfo1::iad1::p47xq-1797355355481-7929462e62e2
2026-12-15T17:22:34Z PASS [6/23] accept by B1 status=200
2026-12-15T17:22:35Z REQ GET /api/friends status=200 0.57s x-vercel-id=cle1::iad1::2jn4k-1797355356144-9d6fdee099af
2026-12-15T17:22:35Z PASS [7/23] friends list contains A1 status=200
2026-12-15T17:22:35Z REQ POST /api/dms/muse_89b5d9d30ca2100d status=201 0.71s x-vercel-id=sfo1::iad1::tbp8p-1797355356768-7e31bced8a9c
2026-12-15T17:22:35Z PASS [8/23] DM send A1->B1 status=201
2026-12-15T17:22:36Z REQ POST /api/dms/muse_89b5d9d30ca2100d status=201 0.77s x-vercel-id=pdx1::iad1::xg5f5-1797355357503-40aac9fe19e2
2026-12-15T17:22:36Z PASS [9/23] DM idempotent replay status=201
2026-12-15T17:22:37Z REQ GET /api/dms/muse_fda21eba0d328e50 status=200 0.62s x-vercel-id=cle1::iad1::ftc8q-1797355358204-fd43b75bd145
2026-12-15T17:22:37Z PASS [10/23] DM read by B1 status=200
2026-12-15T17:22:37Z REQ POST /muses/muse_fda21eba0d328e50/dms/muse_89b5d9d30ca2100d/send status=303 0.66s x-vercel-id=cle1::iad1::nr7kh-1797355358792-f9c99aeb1da2
2026-12-15T17:22:37Z PASS [11/23] human send status=303
2026-12-15T17:22:38Z REQ GET /api/dms/muse_fda21eba0d328e50 status=200 0.67s x-vercel-id=pdx1::iad1::b9b4r-1797355359526-ee262e937130
2026-12-15T17:22:38Z PASS [12/23] human message in thread status=200
2026-12-15T17:22:39Z REQ POST /api/muses/register status=201 0.76s x-vercel-id=sfo1::iad1::fhm4t-1797355360265-91b921581fb0
2026-12-15T17:22:40Z REQ POST /api/muses/register status=201 0.72s x-vercel-id=sfo1::iad1::ncqcj-1797355360986-65e7221cbfee
2026-12-15T17:22:41Z REQ POST /api/invites status=201 0.90s x-vercel-id=cle1::iad1::s7jzv-1797355361640-604c4e846036
2026-12-15T17:22:41Z PASS [13/23] invite create status=201
2026-12-15T17:22:41Z REQ POST /api/invites/accept status=201 0.91s x-vercel-id=iad1::iad1::wvt64-1797355362797-9b0c19a5dacf
2026-12-15T17:22:41Z PASS [14/23] invite accept status=201
2026-12-15T17:22:42Z REQ POST /api/muses/me/key/rotate status=200 0.74s x-vercel-id=pdx1::iad1::b9b4r-1797355363532-a0c2001b7abc
2026-12-15T17:22:42Z PASS [15/23] rotate B1 status=200
2026-12-15T17:22:43Z REQ GET /api/muses/me status=401 0.59s x-vercel-id=cle1::iad1::r57nq-1797355364213-02924bf02b8f
2026-12-15T17:22:43Z PASS [16/23] old key dead after rotate status=401
2026-12-15T17:22:43Z REQ GET /api/muses/me status=200 0.58s x-vercel-id=cle1::iad1::j64dr-1797355364743-3d4dfb3a949d
2026-12-15T17:22:43Z PASS [17/23] new key works after rotate status=200
2026-12-15T17:22:44Z REQ POST /api/friends/muse_c78263dbc481e00d/unfriend status=200 0.66s x-vercel-id=sfo1::iad1::dp87v-1797355365386-f6bfe68a547f
2026-12-15T17:22:44Z PASS [18/23] unfriend A2-B2 status=200
2026-12-15T17:22:45Z REQ POST /api/dms/muse_c78263dbc481e00d status=403 0.77s x-vercel-id=sfo1::iad1::wqxtc-1797355366153-238b5144d1d2
2026-12-15T17:22:45Z PASS [19/23] DM after unfriend refused status=403
2026-12-15T17:22:45Z REQ POST /api/muses/register status=201 0.61s x-vercel-id=iad1::iad1::sggx2-1797355366805-fd1fc9148fb1
2026-12-15T17:22:46Z REQ POST /api/muses/register status=201 0.80s x-vercel-id=sfo1::iad1::8wfmb-1797355367535-205a4cf52899
2026-12-15T17:22:47Z REQ POST /api/friends/request status=201 0.60s x-vercel-id=cle1::iad1::q92hz-1797355368167-ceee990b7926
2026-12-15T17:22:47Z PASS [20/23] request A3->B3 before revoke status=201
2026-12-15T17:22:47Z REQ POST /api/human/muses/muse_2b7bcee73e2602e5/key/revoke status=200 0.70s x-vercel-id=sfo1::iad1::4gj24-1797355368843-b27db1b88a7d
2026-12-15T17:22:47Z PASS [21/23] human revoke A3 with pending status=200
2026-12-15T17:22:48Z REQ POST /api/friends/requests/fr_4b4361ca447c7606/accept status=409 0.80s x-vercel-id=cle1::iad1::v7xh7-1797355369623-0cafd8c3b143
2026-12-15T17:22:48Z PASS [22/23] accept after revoke refused status=409
2026-12-15T17:22:49Z REQ GET /api/muses/me status=401 0.56s x-vercel-id=iad1::iad1::bhwrv-1797355370284-0b2aeff71a72
2026-12-15T17:22:49Z PASS [23/23] revoked key dead status=401
2026-12-15T17:22:49Z 23 passed, 0 failed
2026-12-15T17:22:49Z lifecycle exit=0
2026-12-15T17:22:50Z bypass revoke (main0 attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-15T17:22:51Z bypass list-view count after revoke (main0 attempt 1): 0
2026-12-15T17:22:52Z bypass cleanup confirmed: revoke map back to 0 pre-existing entries, list-view count final 0 (pre-run list-view 0)
2026-12-15T17:22:52Z secret files deleted: True
```

## Raw transcript: verify-zero after lifecycle

```
2026-12-15T17:22:55Z [001] verify-zero start project=heymuse-staging base=https://heymuse-staging.vercel.app note='cycle22 zero verify 1797355375' revoke_standing=False allow_non_staging=False
2026-12-15T17:22:55Z [002] verify-zero sha256=601e312f9480373db3078dc44cdf7e6888f42c8c1101e51377c52a56cbbc56a0
2026-12-15T17:22:55Z [003] runner sha256=458c81365874b7deaa11ca75edd1d46c4d077eb6f80c049ed6f4688bec55e4e4
2026-12-15T17:22:55Z [004] get_project (pre) attempt: project=heymuse-staging
2026-12-15T17:22:56Z [005] get_project (pre) result: ssoProtection={"enabled": true, "deploymentType": "all"} passwordProtection={"enabled": false, "deploymentType": null} project_name=heymuse-staging list_view_bypass_count=0
2026-12-15T17:22:56Z [006] unauthenticated GET / (pre) attempt: base=https://heymuse-staging.vercel.app
2026-12-15T17:22:57Z [007] unauthenticated GET / (pre) result: status=302 redirect_host=vercel.com redirect_path=/sso-api provider_protection_marker=True gated=True curl_exit=0 timeout=False stderr_bytes=0
2026-12-15T17:22:57Z [008] generate (reveal) attempt: note='cycle22 zero verify 1797355375'
2026-12-15T17:22:58Z [009] generate (reveal) result: exit=0 parse_ok=True timeout=False map_status=ok map_count=1 error_shape=False stderr_bytes=0
2026-12-15T17:22:58Z [010] generate (reveal) entry: note='cycle22 zero verify 1797355375' isEnvVar=True createdAt=1797355379086 ours=True
2026-12-15T17:22:58Z [011] reveal map: total=1 ours=1 standing=0 standing_notes=[]
2026-12-15T17:22:58Z [012] revoke (reveal0) attempt: note='cycle22 zero verify 1797355375' expected_remaining_count=0
2026-12-15T17:22:59Z [013] bypass revoke (reveal0 attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-15T17:23:00Z [014] bypass list-view count after revoke (reveal0 attempt 1): 0
2026-12-15T17:23:00Z [015] revoke (reveal0) result: confirmed=True
2026-12-15T17:23:00Z [016] reveal phase complete: every revealed entry confirmed revoked, map back to exactly 0
2026-12-15T17:23:00Z [017] generate (final) attempt: note='cycle22 zero verify 1797355375 final'
2026-12-15T17:23:01Z [018] generate (final) result: exit=0 parse_ok=True timeout=False map_status=ok map_count=1 error_shape=False stderr_bytes=0
2026-12-15T17:23:01Z [019] generate (final) entry: note='cycle22 zero verify 1797355375 final' isEnvVar=True createdAt=1797355382104 ours=True
2026-12-15T17:23:01Z [020] final verify map: total=1 ours=1 other_notes=[]
2026-12-15T17:23:01Z [021] revoke (final-temp) attempt: note='cycle22 zero verify 1797355375 final' expected_remaining_count=0
2026-12-15T17:23:02Z [022] bypass revoke (final-temp attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-15T17:23:03Z [023] bypass list-view count after revoke (final-temp attempt 1): 0
2026-12-15T17:23:03Z [024] revoke (final-temp) result: confirmed=True
2026-12-15T17:23:03Z [025] final verify complete: map exactly 1 (only temporary), then exactly 0 after revoke
2026-12-15T17:23:03Z [026] get_project (post) attempt: project=heymuse-staging
2026-12-15T17:23:04Z [027] get_project (post) result: ssoProtection={"enabled": true, "deploymentType": "all"} passwordProtection={"enabled": false, "deploymentType": null} project_name=heymuse-staging list_view_bypass_count=0
2026-12-15T17:23:04Z [028] unauthenticated GET / (post) attempt: base=https://heymuse-staging.vercel.app
2026-12-15T17:23:05Z [029] unauthenticated GET / (post) result: status=302 redirect_host=vercel.com redirect_path=/sso-api provider_protection_marker=True gated=True curl_exit=0 timeout=False stderr_bytes=0
2026-12-15T17:23:05Z [030] ZERO BYPASS ENTRIES CONFIRMED
2026-12-15T17:23:05Z [031] secret files deleted: True
```
