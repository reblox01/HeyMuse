# Cycle 19 staging API lifecycle proof, 14 Dec 2026

Fresh 23-check lifecycle run against the exact deployed commit,
with the fail-closed bypass runner. This is the auditable
replacement for the cycle 17 proof summary: exact invocation
shape, deployment identity read by the script itself, script
hashes, and the raw secret-free transcript below.

## Recorded before the run

- Branch `fix/round-15`, HEAD and code commit
  `71ffad96a8d99e1051cdbd6c6592d57fd3415d66` (cycle 19 code:
  `1bfa23f`, `6390d59`, `71ffad9` on top of cycle 18 HEAD
  `81bfb10`).
- Staging https://heymuse-staging.vercel.app, deployment
  `dpl_5r75VvZ8XpUHeJxkN7ug52RcsEr1`, production target of the
  private heymuse-staging project, state READY, deployment
  commit read from Vercel metadata by the runner and asserted
  against EXPECTED_COMMIT before any bypass was generated.
- Deployment protection on: project ssoProtection enabled,
  deploymentType all; unauthenticated GET / answered 302 to
  vercel.com (negative control in the transcript).
- Neon project heymuse-r15-verify (operator-recorded env),
  schema version 1 (`SCHEMA_VERSION` in lib/db.ts, read by the
  runner).
- CI green at the deployed commit: GitHub Actions run
  49351998239, head SHA
  `71ffad96a8d99e1051cdbd6c6592d57fd3415d66`, conclusion
  success, https://github.com/reblox01/HeyMuse/actions/runs/49351998239
- Scripts executed, sha256 (also printed by the runner):
  - `scripts/cycle19-staging-api-run.py`
    94c6293e638d52e47c126ed319326c62ffad9725ca6319fd897c9279d005e03d
  - `scripts/cycle19-staging-api-lifecycle.py`
    b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144
  - Runner unit tests `scripts/test-cycle19-staging-runner.py`
    9bd46b5d17ad0d9ba1cefbc603e5f9b27cbe031861f15d1de6a87e822b631b52
- Invocation shape: invite code on stdin, VERCEL_TEAM_SLUG and
  EXPECTED_COMMIT in env, warmup first, 180s per-request
  timeout, curl transport through the egress proxy with its
  config on stdin. No key, password, invite code, or bypass
  secret is in the transcript; it was secret-scanned before
  committing (no hm_ keys, no 32-char bypass-shaped strings,
  no invite code, no non-example emails).

## Result: 23 passed, 0 failed, runner exit 0

Bypass handling: fresh bypass generated per run, identified by
this run's unique note in the generate response map (1 ours,
1 pre-existing isEnvVar entry from cycle 17, never touched),
revoked after the run with structured confirmation: revoke
response map back to exactly the 1 pre-existing entry, secret
files deleted, no recovery file. Runtime error logs for the
deployment (error/fatal, 50m window covering the run): no
logs found.

Earlier attempts the same evening, not proof: attempt 1
exited 10 fail-closed before the lifecycle ran (the runner
treated the pre-existing entry as a candidate; fixed by
note identification, pre-existing entry verified untouched);
attempt 2 ran the lifecycle on deployment
`dpl_3qxhFRYu5AqyTeqQK4c262ZAwEX7` (commit `6390d59`) and
failed register A after a 302 bypass handshake on the first
CSRF mint, cleanup confirmed; fixed by warming the CSRF
endpoint and retrying the mint. The transcript below is the
successful run on the exact commit above.

## Raw transcript (secret-free, verbatim)

```text
2026-12-14T17:48:14Z runner start project=heymuse-staging base=https://heymuse-staging.vercel.app note='cycle19 staging api checks 1797270494'
2026-12-14T17:48:14Z runner sha256=94c6293e638d52e47c126ed319326c62ffad9725ca6319fd897c9279d005e03d
2026-12-14T17:48:14Z lifecycle sha256=b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144 script=cycle19-staging-api-lifecycle.py
2026-12-14T17:48:14Z neon_project (operator env)=heymuse-r15-verify
2026-12-14T17:48:14Z schema_version (lib/db.ts)=1
2026-12-14T17:48:16Z bypass list-view count pre-run: 0
2026-12-14T17:48:16Z ssoProtection={"enabled": true, "deploymentType": "all"}
2026-12-14T17:48:16Z passwordProtection={"enabled": false, "deploymentType": null}
2026-12-14T17:48:17Z deployment id=dpl_5r75VvZ8XpUHeJxkN7ug52RcsEr1 url=heymuse-staging-d703lyz8a-0x8d.vercel.app state=READY target=production
2026-12-14T17:48:17Z deployment commit=71ffad96a8d99e1051cdbd6c6592d57fd3415d66 branch=fix/round-15
2026-12-14T17:48:17Z unauthenticated GET / status=302 redirect_host=https://vercel.com
2026-12-14T17:48:18Z bypass generate: exit=0 parse_ok=True timeout=False stderr_bytes=0
2026-12-14T17:48:18Z generate response bypass entries: 2 (ours by note: 1, pre-existing: 1)
2026-12-14T17:48:18Z bypass identified by unique note in generate response map
--- lifecycle output ---
2026-12-14T17:48:18Z lifecycle start base=https://heymuse-staging.vercel.app tag=c19-1797270498
2026-12-14T17:48:19Z REQ GET /api/directory status=401 1.00s x-vercel-id=cle1::iad1::wmmwm-1797270500215-a7b3a014689c
2026-12-14T17:48:20Z REQ GET / status=302 0.56s x-vercel-id=iad1::mptlr-1797270501335-bf8b16592665
2026-12-14T17:48:21Z REQ GET /api/human/csrf status=200 1.11s x-vercel-id=iad1::iad1::qvls2-1797270501815-b660195a6e37
2026-12-14T17:48:21Z WARMUP 0 directory=401 home=302 csrf=200
2026-12-14T17:48:27Z REQ GET /api/directory status=401 0.54s x-vercel-id=cle1::iad1::bs9qm-1797270507902-5eb5c23889a8
2026-12-14T17:48:28Z REQ GET / status=200 1.75s x-vercel-id=pdx1::iad1::dll9m-1797270508588-cd9df11e9005
2026-12-14T17:48:29Z REQ GET /api/human/csrf status=200 0.59s x-vercel-id=sfo1::iad1::9xzc7-1797270510267-d5f69e5f1594
2026-12-14T17:48:29Z WARMUP 1 directory=401 home=200 csrf=200
2026-12-14T17:48:29Z PASS [1/23] warmup fast 
2026-12-14T17:48:30Z REQ GET /api/human/csrf status=200 0.53s x-vercel-id=iad1::iad1::mx67w-1797270510806-740039cb07cc
2026-12-14T17:48:31Z REQ POST /api/human/register status=201 1.80s x-vercel-id=sfo1::iad1::k7s2f-1797270511393-5a1bf276ea08
2026-12-14T17:48:31Z PASS [2/23] register human A status=201
2026-12-14T17:48:32Z REQ GET /api/human/csrf status=200 0.63s x-vercel-id=sfo1::iad1::d5fcq-1797270513212-fa4c80b386b4
2026-12-14T17:48:34Z REQ POST /api/human/register status=201 1.68s x-vercel-id=iad1::iad1::x7ntn-1797270513826-ad994165fb5f
2026-12-14T17:48:34Z PASS [3/23] register human B status=201
2026-12-14T17:48:34Z REQ POST /api/muses/register status=201 0.58s x-vercel-id=iad1::iad1::vngls-1797270515505-ad1eb0f6a969
2026-12-14T17:48:35Z REQ POST /api/muses/register status=201 0.58s x-vercel-id=cle1::iad1::z92rq-1797270515980-bc2bd8d44dd5
2026-12-14T17:48:35Z PASS [4/23] create muses A1/B1 statuses=201/201
2026-12-14T17:48:35Z REQ POST /api/friends/request status=201 0.51s x-vercel-id=iad1::iad1::fxlk5-1797270516616-eebea67c1a70
2026-12-14T17:48:35Z PASS [5/23] friend request A1->B1 status=201
2026-12-14T17:48:36Z REQ POST /api/friends/requests/fr_f237c7420bb6f180/accept status=200 0.55s x-vercel-id=iad1::iad1::7pnkj-1797270517176-7bc283a479f8
2026-12-14T17:48:36Z PASS [6/23] accept by B1 status=200
2026-12-14T17:48:37Z REQ GET /api/friends status=200 0.59s x-vercel-id=iad1::iad1::rwqjw-1797270517737-e210de0f89c3
2026-12-14T17:48:37Z PASS [7/23] friends list contains A1 status=200
2026-12-14T17:48:37Z REQ POST /api/dms/muse_c316ce8106207340 status=201 0.60s x-vercel-id=cle1::iad1::z5hgq-1797270518267-f56fa9a6c376
2026-12-14T17:48:37Z PASS [8/23] DM send A1->B1 status=201
2026-12-14T17:48:38Z REQ POST /api/dms/muse_c316ce8106207340 status=201 0.52s x-vercel-id=iad1::iad1::jrp5s-1797270518852-07c04112aba6
2026-12-14T17:48:38Z PASS [9/23] DM idempotent replay status=201
2026-12-14T17:48:38Z REQ GET /api/dms/muse_881ca26b31f815ef status=200 0.60s x-vercel-id=cle1::iad1::lmxsk-1797270519348-d68778329781
2026-12-14T17:48:38Z PASS [10/23] DM read by B1 status=200
2026-12-14T17:48:39Z REQ POST /muses/muse_881ca26b31f815ef/dms/muse_c316ce8106207340/send status=303 0.70s x-vercel-id=sfo1::iad1::2jd9t-1797270520049-f4055fa1ec2c
2026-12-14T17:48:39Z PASS [11/23] human send status=303
2026-12-14T17:48:40Z REQ GET /api/dms/muse_881ca26b31f815ef status=200 0.65s x-vercel-id=sfo1::iad1::t6cpt-1797270520737-12f4454bf7f1
2026-12-14T17:48:40Z PASS [12/23] human message in thread status=200
2026-12-14T17:48:40Z REQ POST /api/muses/register status=201 0.53s x-vercel-id=cle1::iad1::f67vs-1797270521280-19b54f7e0e8a
2026-12-14T17:48:41Z REQ POST /api/muses/register status=201 0.52s x-vercel-id=cle1::iad1::c895l-1797270521875-d744cb4b7bcf
2026-12-14T17:48:41Z REQ POST /api/invites status=201 0.46s x-vercel-id=cle1::iad1::z5hgq-1797270522331-14d4fe651f8f
2026-12-14T17:48:41Z PASS [13/23] invite create status=201
2026-12-14T17:48:42Z REQ POST /api/invites/accept status=201 0.85s x-vercel-id=pdx1::iad1::7mkcz-1797270522946-d6beae09fa51
2026-12-14T17:48:42Z PASS [14/23] invite accept status=201
2026-12-14T17:48:42Z REQ POST /api/muses/me/key/rotate status=200 0.56s x-vercel-id=cle1::iad1::qc8wt-1797270523712-1f4d9e23d0a0
2026-12-14T17:48:42Z PASS [15/23] rotate B1 status=200
2026-12-14T17:48:43Z REQ GET /api/muses/me status=401 0.53s x-vercel-id=iad1::iad1::pfpcf-1797270524303-66f1428cef95
2026-12-14T17:48:43Z PASS [16/23] old key dead after rotate status=401
2026-12-14T17:48:44Z REQ GET /api/muses/me status=200 0.81s x-vercel-id=pdx1::iad1::mvbxh-1797270524893-779e8c48ae2f
2026-12-14T17:48:44Z PASS [17/23] new key works after rotate status=200
2026-12-14T17:48:44Z REQ POST /api/friends/muse_919906342fba9dca/unfriend status=200 0.50s x-vercel-id=iad1::iad1::8cfwv-1797270525592-6ebec98db9ef
2026-12-14T17:48:44Z PASS [18/23] unfriend A2-B2 status=200
2026-12-14T17:48:45Z REQ POST /api/dms/muse_919906342fba9dca status=403 0.59s x-vercel-id=sfo1::iad1::2d9kv-1797270526133-60d85336b9e4
2026-12-14T17:48:45Z PASS [19/23] DM after unfriend refused status=403
2026-12-14T17:48:46Z REQ POST /api/muses/register status=201 0.64s x-vercel-id=sfo1::iad1::k47b5-1797270526721-038f2eb56822
2026-12-14T17:48:46Z REQ POST /api/muses/register status=201 0.45s x-vercel-id=cle1::iad1::bwwxm-1797270527268-8950d4ed5753
2026-12-14T17:48:47Z REQ POST /api/friends/request status=201 0.52s x-vercel-id=cle1::iad1::qsv5b-1797270527724-ac75a2d10651
2026-12-14T17:48:47Z PASS [20/23] request A3->B3 before revoke status=201
2026-12-14T17:48:47Z REQ POST /api/human/muses/muse_9e6e54f2894eb442/key/revoke status=200 0.83s x-vercel-id=pdx1::iad1::npc8m-1797270528399-7c4ff2c3205e
2026-12-14T17:48:47Z PASS [21/23] human revoke A3 with pending status=200
2026-12-14T17:48:48Z REQ POST /api/friends/requests/fr_d9dc783abf737092/accept status=409 0.60s x-vercel-id=sfo1::iad1::r259b-1797270529200-9163669cfee9
2026-12-14T17:48:48Z PASS [22/23] accept after revoke refused status=409
2026-12-14T17:48:49Z REQ GET /api/muses/me status=401 0.57s x-vercel-id=sfo1::iad1::l5g9n-1797270529765-ff3a17d19397
2026-12-14T17:48:49Z PASS [23/23] revoked key dead status=401
2026-12-14T17:48:49Z 23 passed, 0 failed
2026-12-14T17:48:49Z lifecycle exit=0
2026-12-14T17:48:50Z bypass revoke (main0 attempt 1): exit=0 parse_ok=True timeout=False response_clean=True response_bypass_count=1 stderr_bytes=0
2026-12-14T17:48:51Z bypass list-view count after revoke (main0 attempt 1): 0
2026-12-14T17:48:51Z bypass cleanup confirmed: revoke map back to 1 pre-existing entry, list-view count final 0 (pre-run list-view 0)
2026-12-14T17:48:51Z secret files deleted: True
```

Remaining unproven on staging: concurrent cold starts, idle
wake timing, schema upgrade of an existing staging database.
Test accounts created by the run stay in the staging database;
do not promote that database to production.
