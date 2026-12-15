# Cycle 21 staging proof, 15 Dec 2026

Provider-specific protection marker and SSO scope guards
(GPT F20-01), committed standing-revoke and zero-verify
procedure with a gap-free transcript (Claude C20-1), and a
fresh 23-check lifecycle on the exact deployed cycle 21
code commit. Raw secret-free transcripts below.

## Correction to the cycle 20 wording (Claude C20-2)

The cycle 20 lifecycle ran on code commit
`a219a125ff15ffc68234fa184192e1bf77c1f408`. Commit
`0e18ac6` on top of it was a docs-only delta (report and
proof files only); the lifecycle did not run on exact
`0e18ac6`, and any wording implying a lifecycle proof on
the exact docs HEAD was wrong. The same distinction
applies this cycle: the lifecycle below ran on exact code
commit `91472bef0f8432bebefe6b24cda617183038695f`, and the
docs commit that carries this file is a docs-only delta on
top of it, not a lifecycle-proven commit.

## Zero bypass entries, committed procedure

`scripts/verify-zero-bypass.py` (committed this cycle)
replaces the ad-hoc cycle 20 standing revocation. It logs
every attempt in one numbered sequence with no gaps
(001 to 031 in both runs below), identifies entries by
note and count only, revokes standing entries before its
temporary, and proves zero with a fresh temporary map of
exactly 1 followed by a revoke map of exactly 0.
Pre-checks refuse before generate unless ssoProtection is
enabled with deploymentType exactly all and the
unauthenticated negative control is provider-specific
(302 to vercel.com/sso-api, or 401/403 with a _vercel_sso
cookie or an absolute vercel.com/sso URL; generic
deployment-protection text refuses).

Run 1, before the code commit, with the exact script
hashes that were then committed: reveal map exactly 1
(only the temporary, 0 standing), revoke to exactly 0,
final verify exactly 1 then exactly 0, protection on
throughout, ZERO BYPASS ENTRIES CONFIRMED.

Run 2, after the lifecycle below: same shape, again
reveal exactly 1, revoke to 0, final verify exactly 1
then 0, ZERO BYPASS ENTRIES CONFIRMED. A third run after
the docs deployment is reported with the cycle result;
it cannot be inside this file because it runs after the
docs commit that carries it.

## Lifecycle 23/23 on exact deployed code commit

- Branch `fix/round-15`, code commit
  `91472bef0f8432bebefe6b24cda617183038695f` on top of
  cycle 20 HEAD `0e18ac6`.
- Staging https://heymuse-staging.vercel.app, deployment
  `dpl_FPre2SoyturNyFhSNQz28ejCwJh6`, production target of
  the private heymuse-staging project, state READY. The
  runner asserted EXPECTED_COMMIT and EXPECTED_BRANCH
  against deployment metadata, READY state, target
  exactly production, ssoProtection enabled with
  deploymentType exactly all, project name and id match,
  and a provider-specific negative control (302 to
  vercel.com/sso-api, provider_protection_marker=True)
  before generating any bypass.
- Neon project heymuse-r15-verify (operator-recorded
  env), schema version 1 (lib/db.ts, read by the runner).
- CI green at the deployed code commit: GitHub Actions
  run 49532099507, head SHA
  `91472bef0f8432bebefe6b24cda617183038695f`, conclusion
  success,
  https://github.com/reblox01/HeyMuse/actions/runs/49532099507
- Scripts executed, sha256 (also printed by the runner
  and verify-zero):
  - `scripts/cycle19-staging-api-run.py`
    c84d42f34b9fb66bd25f1987faafa0b33b65eef6bf74d4833208ec781c091d6a
  - `scripts/cycle19-staging-api-lifecycle.py`
    b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144
  - `scripts/verify-zero-bypass.py`
    05e026f86de6d22cdadb4beabd5209693e80e9159ea5529ca54612f25edb86d1
  - Runner unit tests
    `scripts/test-cycle19-staging-runner.py`
    8a1ae27fb9974802c4167962faf5e9ef985f9a0409edab092f6ff3659d716439
  - Verify-zero unit tests
    `scripts/test-verify-zero-bypass.py`
    26a2fd6a6cc340dd841a03891f14db3368cd53a87f50ef89d980c51fee207341
- Generate response map: exactly 1 entry (ours by note,
  0 pre-existing). Result 23 passed, 0 failed, runner
  exit 0. Revoke confirmed by exact-map equality:
  response map back to exactly 0 entries. Secret files
  deleted, no recovery file.
- Invocation shape: invite code on stdin only,
  VERCEL_TEAM_SLUG, EXPECTED_COMMIT, EXPECTED_BRANCH in
  env. No key, password, invite code, or bypass secret
  printed or logged. F5 residual unchanged: each revoke
  call carries the secret in argv because the connector
  CLI has no stdin/file arguments input.

## Raw transcript: verify-zero run 1 (before code commit)

```
2026-12-15T11:43:00Z [001] verify-zero start project=heymuse-staging base=https://heymuse-staging.vercel.app note='cycle21 zero verify 1797334980'
2026-12-15T11:43:00Z [002] verify-zero sha256=05e026f86de6d22cdadb4beabd5209693e80e9159ea5529ca54612f25edb86d1
2026-12-15T11:43:00Z [003] runner sha256=c84d42f34b9fb66bd25f1987faafa0b33b65eef6bf74d4833208ec781c091d6a
2026-12-15T11:43:00Z [004] get_project (pre) attempt: project=heymuse-staging
2026-12-15T11:43:02Z [005] get_project (pre) result: ssoProtection={"enabled": true, "deploymentType": "all"} passwordProtection={"enabled": false, "deploymentType": null} project_name=heymuse-staging list_view_bypass_count=0
2026-12-15T11:43:02Z [006] unauthenticated GET / (pre) attempt: base=https://heymuse-staging.vercel.app
2026-12-15T11:43:02Z [007] unauthenticated GET / (pre) result: status=302 redirect_host=vercel.com redirect_path=/sso-api provider_protection_marker=True gated=True timeout=False
2026-12-15T11:43:02Z [008] generate (reveal) attempt: note='cycle21 zero verify 1797334980'
2026-12-15T11:43:03Z [009] generate (reveal) result: exit=0 parse_ok=True timeout=False map_status=ok map_count=1 error_shape=False stderr_bytes=0
2026-12-15T11:43:03Z [010] generate (reveal) entry: note='cycle21 zero verify 1797334980' isEnvVar=True createdAt=1797334984652 ours=True
2026-12-15T11:43:03Z [011] reveal map: total=1 ours=1 standing=0 standing_notes=[]
2026-12-15T11:43:03Z [012] revoke (reveal0) attempt: note='cycle21 zero verify 1797334980' expected_remaining_count=0
2026-12-15T11:43:04Z [013] bypass revoke (reveal0 attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-15T11:43:05Z [014] bypass list-view count after revoke (reveal0 attempt 1): 0
2026-12-15T11:43:05Z [015] revoke (reveal0) result: confirmed=True
2026-12-15T11:43:05Z [016] reveal phase complete: every revealed entry confirmed revoked, map back to exactly 0
2026-12-15T11:43:05Z [017] generate (final) attempt: note='cycle21 zero verify 1797334980 final'
2026-12-15T11:43:06Z [018] generate (final) result: exit=0 parse_ok=True timeout=False map_status=ok map_count=1 error_shape=False stderr_bytes=0
2026-12-15T11:43:06Z [019] generate (final) entry: note='cycle21 zero verify 1797334980 final' isEnvVar=True createdAt=1797334987319 ours=True
2026-12-15T11:43:06Z [020] final verify map: total=1 ours=1 other_notes=[]
2026-12-15T11:43:06Z [021] revoke (final-temp) attempt: note='cycle21 zero verify 1797334980 final' expected_remaining_count=0
2026-12-15T11:43:07Z [022] bypass revoke (final-temp attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-15T11:43:08Z [023] bypass list-view count after revoke (final-temp attempt 1): 0
2026-12-15T11:43:08Z [024] revoke (final-temp) result: confirmed=True
2026-12-15T11:43:08Z [025] final verify complete: map exactly 1 (only temporary), then exactly 0 after revoke
2026-12-15T11:43:08Z [026] get_project (post) attempt: project=heymuse-staging
2026-12-15T11:43:09Z [027] get_project (post) result: ssoProtection={"enabled": true, "deploymentType": "all"} passwordProtection={"enabled": false, "deploymentType": null} project_name=heymuse-staging list_view_bypass_count=0
2026-12-15T11:43:09Z [028] unauthenticated GET / (post) attempt: base=https://heymuse-staging.vercel.app
2026-12-15T11:43:09Z [029] unauthenticated GET / (post) result: status=302 redirect_host=vercel.com redirect_path=/sso-api provider_protection_marker=True gated=True timeout=False
2026-12-15T11:43:09Z [030] ZERO BYPASS ENTRIES CONFIRMED
2026-12-15T11:43:09Z [031] secret files deleted: True
```

## Raw transcript: lifecycle run

```
2026-12-15T11:45:59Z runner start project=heymuse-staging base=https://heymuse-staging.vercel.app note='cycle21 staging api checks 1797335159'
2026-12-15T11:45:59Z runner sha256=c84d42f34b9fb66bd25f1987faafa0b33b65eef6bf74d4833208ec781c091d6a
2026-12-15T11:45:59Z lifecycle sha256=b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144 script=cycle19-staging-api-lifecycle.py
2026-12-15T11:45:59Z neon_project (operator env)=heymuse-r15-verify
2026-12-15T11:46:00Z schema_version (lib/db.ts)=1
2026-12-15T11:46:00Z expected_commit=91472bef0f8432bebefe6b24cda617183038695f expected_branch=fix/round-15
2026-12-15T11:46:00Z bypass list-view count pre-run: 0
2026-12-15T11:46:00Z ssoProtection={"enabled": true, "deploymentType": "all"}
2026-12-15T11:46:00Z passwordProtection={"enabled": false, "deploymentType": null}
2026-12-15T11:46:00Z project name=heymuse-staging id_present=True
2026-12-15T11:46:01Z deployment id=dpl_FPre2SoyturNyFhSNQz28ejCwJh6 url=heymuse-staging-a7k39toug-0x8d.vercel.app state=READY target=production
2026-12-15T11:46:01Z deployment commit=91472bef0f8432bebefe6b24cda617183038695f branch=fix/round-15
2026-12-15T11:46:01Z deployment name=heymuse-staging project_name=heymuse-staging project_id_match=True
2026-12-15T11:46:02Z unauthenticated GET / status=302 redirect_host=vercel.com redirect_path=/sso-api provider_protection_marker=True
2026-12-15T11:46:03Z bypass generate: exit=0 parse_ok=True timeout=False map_status=ok stderr_bytes=0
2026-12-15T11:46:03Z generate response bypass entries: 1 (ours by note: 1, pre-existing: 0)
2026-12-15T11:46:03Z bypass identified by unique note in generate response map
--- lifecycle output ---
2026-12-15T11:46:03Z lifecycle start base=https://heymuse-staging.vercel.app tag=c19-1797335163
2026-12-15T11:46:04Z REQ GET /api/directory status=401 1.19s x-vercel-id=pdx1::iad1::g6pkb-1797335164945-f26f9992c553
2026-12-15T11:46:06Z REQ GET / status=200 1.72s x-vercel-id=sfo1::iad1::qg2r8-1797335166131-f38876d4f830
2026-12-15T11:46:07Z REQ GET /api/human/csrf status=200 1.43s x-vercel-id=iad1::iad1::97fqr-1797335167842-76ffbce9a279
2026-12-15T11:46:07Z WARMUP 0 directory=401 home=200 csrf=200
2026-12-15T11:46:07Z PASS [1/23] warmup fast 
2026-12-15T11:46:08Z REQ GET /api/human/csrf status=200 0.59s x-vercel-id=cle1::iad1::gfpd4-1797335169173-a696bc3be2d4
2026-12-15T11:46:10Z REQ POST /api/human/register status=201 1.72s x-vercel-id=sfo1::iad1::vsnvj-1797335169864-152b5b879564
2026-12-15T11:46:10Z PASS [2/23] register human A status=201
2026-12-15T11:46:10Z REQ GET /api/human/csrf status=200 0.86s x-vercel-id=pdx1::iad1::gq69s-1797335171641-8ab5560608a2
2026-12-15T11:46:12Z REQ POST /api/human/register status=201 1.69s x-vercel-id=sfo1::iad1::sj9l6-1797335172404-f5fab246a328
2026-12-15T11:46:12Z PASS [3/23] register human B status=201
2026-12-15T11:46:13Z REQ POST /api/muses/register status=201 0.52s x-vercel-id=iad1::iad1::9fbb9-1797335174040-8817315d0efd
2026-12-15T11:46:13Z REQ POST /api/muses/register status=201 0.50s x-vercel-id=iad1::iad1::mkwd7-1797335174552-1fb7f153eb1b
2026-12-15T11:46:13Z PASS [4/23] create muses A1/B1 statuses=201/201
2026-12-15T11:46:14Z REQ POST /api/friends/request status=201 0.69s x-vercel-id=sfo1::iad1::h967h-1797335175109-0b1c9fee128e
2026-12-15T11:46:14Z PASS [5/23] friend request A1->B1 status=201
2026-12-15T11:46:14Z REQ POST /api/friends/requests/fr_65488486ad3d7a12/accept status=200 0.62s x-vercel-id=iad1::iad1::jr6vq-1797335175805-3a9d033fdc31
2026-12-15T11:46:14Z PASS [6/23] accept by B1 status=200
2026-12-15T11:46:15Z REQ GET /api/friends status=200 0.65s x-vercel-id=cle1::iad1::j87g5-1797335176356-2c053cee5b5d
2026-12-15T11:46:15Z PASS [7/23] friends list contains A1 status=200
2026-12-15T11:46:16Z REQ POST /api/dms/muse_1c2bbf55fda1f645 status=201 0.60s x-vercel-id=sfo1::iad1::nv94p-1797335177064-36ee42a0c53f
2026-12-15T11:46:16Z PASS [8/23] DM send A1->B1 status=201
2026-12-15T11:46:16Z REQ POST /api/dms/muse_1c2bbf55fda1f645 status=201 0.59s x-vercel-id=sfo1::iad1::5r798-1797335177664-154765fcd9a4
2026-12-15T11:46:16Z PASS [9/23] DM idempotent replay status=201
2026-12-15T11:46:17Z REQ GET /api/dms/muse_1ebbc8a465a5f632 status=200 0.64s x-vercel-id=sfo1::iad1::w4xxh-1797335178265-f3407442c0ca
2026-12-15T11:46:17Z PASS [10/23] DM read by B1 status=200
2026-12-15T11:46:18Z REQ POST /muses/muse_1ebbc8a465a5f632/dms/muse_1c2bbf55fda1f645/send status=303 0.63s x-vercel-id=iad1::iad1::nhk2v-1797335178894-5c6921d36e26
2026-12-15T11:46:18Z PASS [11/23] human send status=303
2026-12-15T11:46:18Z REQ GET /api/dms/muse_1ebbc8a465a5f632 status=200 0.67s x-vercel-id=sfo1::iad1::vbg7q-1797335179597-e61cc0d7ac0e
2026-12-15T11:46:18Z PASS [12/23] human message in thread status=200
2026-12-15T11:46:19Z REQ POST /api/muses/register status=201 0.82s x-vercel-id=iad1::iad1::zplwk-1797335180417-9979833ba643
2026-12-15T11:46:20Z REQ POST /api/muses/register status=201 0.51s x-vercel-id=iad1::iad1::67h6w-1797335180997-13c83fa7e776
2026-12-15T11:46:20Z REQ POST /api/invites status=201 0.63s x-vercel-id=sfo1::iad1::r6hxn-1797335181529-f0807294b855
2026-12-15T11:46:20Z PASS [13/23] invite create status=201
2026-12-15T11:46:21Z REQ POST /api/invites/accept status=201 0.64s x-vercel-id=sfo1::iad1::mg9ps-1797335182192-d54d4496f8a8
2026-12-15T11:46:21Z PASS [14/23] invite accept status=201
2026-12-15T11:46:21Z REQ POST /api/muses/me/key/rotate status=200 0.66s x-vercel-id=cle1::iad1::b2vms-1797335182842-37d67975a700
2026-12-15T11:46:21Z PASS [15/23] rotate B1 status=200
2026-12-15T11:46:22Z REQ GET /api/muses/me status=401 0.61s x-vercel-id=sfo1::iad1::d446h-1797335183501-064eeb6edbcb
2026-12-15T11:46:22Z PASS [16/23] old key dead after rotate status=401
2026-12-15T11:46:23Z REQ GET /api/muses/me status=200 0.60s x-vercel-id=cle1::iad1::b2vms-1797335184047-4615eb05a18f
2026-12-15T11:46:23Z PASS [17/23] new key works after rotate status=200
2026-12-15T11:46:23Z REQ POST /api/friends/muse_e147234c053d57d4/unfriend status=200 0.58s x-vercel-id=iad1::iad1::l8k5r-1797335184691-b0356b5026aa
2026-12-15T11:46:23Z PASS [18/23] unfriend A2-B2 status=200
2026-12-15T11:46:24Z REQ POST /api/dms/muse_e147234c053d57d4 status=403 0.83s x-vercel-id=pdx1::iad1::d8c64-1797335185333-3727293187a4
2026-12-15T11:46:24Z PASS [19/23] DM after unfriend refused status=403
2026-12-15T11:46:25Z REQ POST /api/muses/register status=201 0.58s x-vercel-id=cle1::iad1::m55xg-1797335186092-6f262107385a
2026-12-15T11:46:25Z REQ POST /api/muses/register status=201 0.73s x-vercel-id=pdx1::iad1::s5rzl-1797335186642-03e70cd6f9ec
2026-12-15T11:46:26Z REQ POST /api/friends/request status=201 0.55s x-vercel-id=iad1::iad1::w2qfx-1797335187402-6ab978bcaa19
2026-12-15T11:46:26Z PASS [20/23] request A3->B3 before revoke status=201
2026-12-15T11:46:27Z REQ POST /api/human/muses/muse_77079038e0924a7c/key/revoke status=200 0.80s x-vercel-id=pdx1::iad1::9mrbn-1797335188014-3293982588c1
2026-12-15T11:46:27Z PASS [21/23] human revoke A3 with pending status=200
2026-12-15T11:46:27Z REQ POST /api/friends/requests/fr_1ee6954bc6a931fd/accept status=409 0.53s x-vercel-id=iad1::iad1::kk7gh-1797335188759-c58ef2727509
2026-12-15T11:46:27Z PASS [22/23] accept after revoke refused status=409
2026-12-15T11:46:28Z REQ GET /api/muses/me status=401 0.47s x-vercel-id=iad1::iad1::lbfjw-1797335189194-db5f7dcd281f
2026-12-15T11:46:28Z PASS [23/23] revoked key dead status=401
2026-12-15T11:46:28Z 23 passed, 0 failed
2026-12-15T11:46:28Z lifecycle exit=0
2026-12-15T11:46:29Z bypass revoke (main0 attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-15T11:46:30Z bypass list-view count after revoke (main0 attempt 1): 0
2026-12-15T11:46:31Z bypass cleanup confirmed: revoke map back to 0 pre-existing entries, list-view count final 0 (pre-run list-view 0)
2026-12-15T11:46:31Z secret files deleted: True
```

## Raw transcript: verify-zero run 2 (after lifecycle)

```
2026-12-15T11:46:32Z [001] verify-zero start project=heymuse-staging base=https://heymuse-staging.vercel.app note='cycle21 zero verify 1797335192'
2026-12-15T11:46:32Z [002] verify-zero sha256=05e026f86de6d22cdadb4beabd5209693e80e9159ea5529ca54612f25edb86d1
2026-12-15T11:46:32Z [003] runner sha256=c84d42f34b9fb66bd25f1987faafa0b33b65eef6bf74d4833208ec781c091d6a
2026-12-15T11:46:32Z [004] get_project (pre) attempt: project=heymuse-staging
2026-12-15T11:46:33Z [005] get_project (pre) result: ssoProtection={"enabled": true, "deploymentType": "all"} passwordProtection={"enabled": false, "deploymentType": null} project_name=heymuse-staging list_view_bypass_count=0
2026-12-15T11:46:33Z [006] unauthenticated GET / (pre) attempt: base=https://heymuse-staging.vercel.app
2026-12-15T11:46:34Z [007] unauthenticated GET / (pre) result: status=302 redirect_host=vercel.com redirect_path=/sso-api provider_protection_marker=True gated=True timeout=False
2026-12-15T11:46:34Z [008] generate (reveal) attempt: note='cycle21 zero verify 1797335192'
2026-12-15T11:46:35Z [009] generate (reveal) result: exit=0 parse_ok=True timeout=False map_status=ok map_count=1 error_shape=False stderr_bytes=0
2026-12-15T11:46:35Z [010] generate (reveal) entry: note='cycle21 zero verify 1797335192' isEnvVar=True createdAt=1797335196235 ours=True
2026-12-15T11:46:35Z [011] reveal map: total=1 ours=1 standing=0 standing_notes=[]
2026-12-15T11:46:35Z [012] revoke (reveal0) attempt: note='cycle21 zero verify 1797335192' expected_remaining_count=0
2026-12-15T11:46:36Z [013] bypass revoke (reveal0 attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-15T11:46:37Z [014] bypass list-view count after revoke (reveal0 attempt 1): 0
2026-12-15T11:46:37Z [015] revoke (reveal0) result: confirmed=True
2026-12-15T11:46:37Z [016] reveal phase complete: every revealed entry confirmed revoked, map back to exactly 0
2026-12-15T11:46:37Z [017] generate (final) attempt: note='cycle21 zero verify 1797335192 final'
2026-12-15T11:46:38Z [018] generate (final) result: exit=0 parse_ok=True timeout=False map_status=ok map_count=1 error_shape=False stderr_bytes=0
2026-12-15T11:46:38Z [019] generate (final) entry: note='cycle21 zero verify 1797335192 final' isEnvVar=True createdAt=1797335199211 ours=True
2026-12-15T11:46:38Z [020] final verify map: total=1 ours=1 other_notes=[]
2026-12-15T11:46:38Z [021] revoke (final-temp) attempt: note='cycle21 zero verify 1797335192 final' expected_remaining_count=0
2026-12-15T11:46:39Z [022] bypass revoke (final-temp attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-15T11:46:40Z [023] bypass list-view count after revoke (final-temp attempt 1): 0
2026-12-15T11:46:40Z [024] revoke (final-temp) result: confirmed=True
2026-12-15T11:46:40Z [025] final verify complete: map exactly 1 (only temporary), then exactly 0 after revoke
2026-12-15T11:46:40Z [026] get_project (post) attempt: project=heymuse-staging
2026-12-15T11:46:41Z [027] get_project (post) result: ssoProtection={"enabled": true, "deploymentType": "all"} passwordProtection={"enabled": false, "deploymentType": null} project_name=heymuse-staging list_view_bypass_count=0
2026-12-15T11:46:41Z [028] unauthenticated GET / (post) attempt: base=https://heymuse-staging.vercel.app
2026-12-15T11:46:42Z [029] unauthenticated GET / (post) result: status=302 redirect_host=vercel.com redirect_path=/sso-api provider_protection_marker=True gated=True timeout=False
2026-12-15T11:46:42Z [030] ZERO BYPASS ENTRIES CONFIRMED
2026-12-15T11:46:42Z [031] secret files deleted: True
```
