# Cycle 23 staging proof, 19 Dec 2026

Provider-side protection decision (GPT F22-01), random
UUID bypass notes (GPT F22-02), Claude cycle 22 small
hardening (F1 ASCII Max-Age, F2 malformed marker input
returns False, N3 standing-list-only wording, N4
x-vercel-id shape now supplementary only). Fresh
23-check lifecycle on exact deployed cycle 23 code
commit. Raw secret-free transcripts below.

## Lifecycle 23/23 on exact deployed code commit

- Branch `fix/round-15`, code commit
  `dd3227987731133c1b98ebbf19462939622982e8` on top of
  cycle 22 docs HEAD `005944e`. Docs commit carrying
  this file is docs-only delta, not lifecycle-proven.
- Staging https://heymuse-staging.vercel.app, deployment
  `dpl_91RT5snQ2jRPiYt5tagWV7VAeqnT`, production target,
  READY. Runner asserted EXPECTED_COMMIT/BRANCH, READY,
  target production, identity, and protection decision
  allow=True basis=provider_api_state before generate.
  Supplementary HTTP match=True logged separately; it
  did not decide (F22-01).
- Neon heymuse-r15-verify, schema version 1.
- CI green code commit run 50485737478
  https://github.com/reblox01/HeyMuse/actions/runs/50485737478
- Script sha256: runner
  528a7e3c33f3f01bc4fff66d95df7315f2b4fab34b9d00ed0f6fa7d33883cbbf,
  lifecycle
  b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144,
  verify-zero
  6af3d158226ebe658e0872d12381c06924aecafe6800f1294b23b600e49228c3,
  runner tests
  210494e97cb704a40ebf69ed784f36d86c5ec2cda5d632b7da8e319c2cc7f10c,
  verify-zero tests
  32ee807ac2c87776110c475aeb9ab19212c056e8c1fdfd69157dfde955d23991.
- First attempt 2026-12-19T12:11:38Z failed register
  human A 401 (7 passed, 16 failed), bypass revoked
  map exactly 0, cleanup confirmed. Rerun below
  2026-12-19T12:12:16Z generate map exactly 1 (ours by
  random UUID note, 0 pre-existing), 23 passed 0 failed,
  exit 0, revoke exact-map back to 0, secret files
  deleted, no recovery.
- Invite stdin only. No secret printed. F5 argv residual
  unchanged.

## Zero bypass after lifecycle

verify-zero standing-list-only default (not read-only;
own temporary generated/revoked): reveal exactly 1,
revoke 0, final exactly 1 then 0, provider state on,
supplementary HTTP match, sequence 001-031,
ZERO BYPASS ENTRIES CONFIRMED.

## Raw transcript: lifecycle rerun

```
2026-12-19T12:12:15Z runner start project=heymuse-staging base=https://heymuse-staging.vercel.app note='cycle23 staging api checks 39a1ae8c46ba465da962e1d40e9e1d9f'
2026-12-19T12:12:15Z runner sha256=528a7e3c33f3f01bc4fff66d95df7315f2b4fab34b9d00ed0f6fa7d33883cbbf
2026-12-19T12:12:15Z lifecycle sha256=b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144 script=cycle19-staging-api-lifecycle.py
2026-12-19T12:12:15Z neon_project (operator env)=heymuse-r15-verify
2026-12-19T12:12:15Z schema_version (lib/db.ts)=1
2026-12-19T12:12:15Z expected_commit=dd3227987731133c1b98ebbf19462939622982e8 expected_branch=fix/round-15
2026-12-19T12:12:16Z bypass list-view count pre-run: 0
2026-12-19T12:12:16Z ssoProtection={"enabled": true, "deploymentType": "all"}
2026-12-19T12:12:16Z passwordProtection={"enabled": false, "deploymentType": null}
2026-12-19T12:12:16Z project name=heymuse-staging id_present=True
2026-12-19T12:12:16Z protection_decision allow=True basis=provider_api_state (HTTP shape is supplementary only, F22-01)
2026-12-19T12:12:17Z deployment id=dpl_91RT5snQ2jRPiYt5tagWV7VAeqnT url=heymuse-staging-cktng1cmn-0x8d.vercel.app state=READY target=production
2026-12-19T12:12:17Z deployment commit=dd3227987731133c1b98ebbf19462939622982e8 branch=fix/round-15
2026-12-19T12:12:17Z deployment name=heymuse-staging project_name=heymuse-staging project_id_match=True
2026-12-19T12:12:17Z unauthenticated GET / status=302 redirect_host=vercel.com redirect_path=/sso-api supplementary_http_sso_shape=True curl_exit=0 timeout=False stderr_bytes=0
2026-12-19T12:12:17Z supplementary_http_negative_control match=True basis=supplementary_only protection_decision_basis=provider_api_state
2026-12-19T12:12:18Z bypass generate: exit=0 parse_ok=True timeout=False map_status=ok stderr_bytes=0
2026-12-19T12:12:18Z generate response bypass entries: 1 (ours by note: 1, pre-existing: 0)
2026-12-19T12:12:18Z bypass identified by unique note in generate response map
--- lifecycle output ---
2026-12-19T12:12:19Z lifecycle start base=https://heymuse-staging.vercel.app tag=c19-1797682339
2026-12-19T12:12:19Z REQ GET /api/directory status=302 0.47s x-vercel-id=iad1::59h4v-1797682340246-7347d7853d31
2026-12-19T12:12:20Z REQ GET / status=200 0.94s x-vercel-id=pdx1::iad1::mkqc6-1797682340819-619eeab67078
2026-12-19T12:12:20Z REQ GET /api/human/csrf status=302 0.42s x-vercel-id=iad1::fdl6z-1797682341655-c75a9a813008
2026-12-19T12:12:20Z WARMUP 0 directory=302 home=200 csrf=302
2026-12-19T12:12:26Z REQ GET /api/directory status=401 0.65s x-vercel-id=sfo1::iad1::8jlx9-1797682347138-68c70204b28f
2026-12-19T12:12:27Z REQ GET / status=200 0.94s x-vercel-id=pdx1::iad1::5hphk-1797682347845-cc88770ca4c9
2026-12-19T12:12:27Z REQ GET /api/human/csrf status=200 0.49s x-vercel-id=cle1::iad1::m4ktd-1797682348615-e67f0391613e
2026-12-19T12:12:27Z WARMUP 1 directory=401 home=200 csrf=200
2026-12-19T12:12:27Z PASS [1/23] warmup fast 
2026-12-19T12:12:28Z REQ GET /api/human/csrf status=200 0.48s x-vercel-id=cle1::iad1::5ttqh-1797682349106-85a884461483
2026-12-19T12:12:30Z REQ POST /api/human/register status=201 1.71s x-vercel-id=cle1::iad1::8lx8j-1797682349646-07f346ccba07
2026-12-19T12:12:30Z PASS [2/23] register human A status=201
2026-12-19T12:12:30Z REQ GET /api/human/csrf status=200 0.67s x-vercel-id=pdx1::iad1::59nw8-1797682351467-716776c0b574
2026-12-19T12:12:32Z REQ POST /api/human/register status=201 1.71s x-vercel-id=sfo1::iad1::szsdv-1797682352092-721de009404f
2026-12-19T12:12:32Z PASS [3/23] register human B status=201
2026-12-19T12:12:33Z REQ POST /api/muses/register status=201 0.51s x-vercel-id=cle1::iad1::zp9xz-1797682353737-08e4e1487361
2026-12-19T12:12:33Z REQ POST /api/muses/register status=201 0.45s x-vercel-id=cle1::iad1::965gx-1797682354186-fc639e0ddb7d
2026-12-19T12:12:33Z PASS [4/23] create muses A1/B1 statuses=201/201
2026-12-19T12:12:34Z REQ POST /api/friends/request status=201 0.61s x-vercel-id=cle1::iad1::qgs8q-1797682354702-9c2791e6bcfd
2026-12-19T12:12:34Z PASS [5/23] friend request A1->B1 status=201
2026-12-19T12:12:34Z REQ POST /api/friends/requests/fr_0f9b452db55cb705/accept status=200 0.51s x-vercel-id=iad1::iad1::54zk7-1797682355307-a5ecd7f736a9
2026-12-19T12:12:34Z PASS [6/23] accept by B1 status=200
2026-12-19T12:12:35Z REQ GET /api/friends status=200 0.54s x-vercel-id=cle1::iad1::xbk26-1797682355751-cb59d9c2d720
2026-12-19T12:12:35Z PASS [7/23] friends list contains A1 status=200
2026-12-19T12:12:35Z REQ POST /api/dms/muse_ff98454106bd8e7f status=201 0.53s x-vercel-id=cle1::iad1::mx6w7-1797682356302-e98051b8f0bc
2026-12-19T12:12:35Z PASS [8/23] DM send A1->B1 status=201
2026-12-19T12:12:36Z REQ POST /api/dms/muse_ff98454106bd8e7f status=201 0.69s x-vercel-id=sfo1::iad1::krmcc-1797682356975-3c22833057bb
2026-12-19T12:12:36Z PASS [9/23] DM idempotent replay status=201
2026-12-19T12:12:36Z REQ GET /api/dms/muse_a38763de8044c876 status=200 0.53s x-vercel-id=sfo1::iad1::4pbpl-1797682357550-a0ca286dea7b
2026-12-19T12:12:36Z PASS [10/23] DM read by B1 status=200
2026-12-19T12:12:37Z REQ POST /muses/muse_a38763de8044c876/dms/muse_ff98454106bd8e7f/send status=303 0.49s x-vercel-id=cle1::iad1::965gx-1797682358049-0beef63d7a37
2026-12-19T12:12:37Z PASS [11/23] human send status=303
2026-12-19T12:12:37Z REQ GET /api/dms/muse_a38763de8044c876 status=200 0.46s x-vercel-id=cle1::iad1::z96lc-1797682358531-ef3a974e37d1
2026-12-19T12:12:37Z PASS [12/23] human message in thread status=200
2026-12-19T12:12:38Z REQ POST /api/muses/register status=201 0.61s x-vercel-id=iad1::iad1::plbwz-1797682359110-fbf3aa3e79e2
2026-12-19T12:12:39Z REQ POST /api/muses/register status=201 0.72s x-vercel-id=pdx1::iad1::xkmn9-1797682359758-ba14950fc959
2026-12-19T12:12:39Z REQ POST /api/invites status=201 0.50s x-vercel-id=cle1::iad1::rzkmr-1797682360324-1084bcd78697
2026-12-19T12:12:39Z PASS [13/23] invite create status=201
2026-12-19T12:12:40Z REQ POST /api/invites/accept status=201 0.51s x-vercel-id=cle1::iad1::lfw7r-1797682360862-5f3432a42e5f
2026-12-19T12:12:40Z PASS [14/23] invite accept status=201
2026-12-19T12:12:40Z REQ POST /api/muses/me/key/rotate status=200 0.48s x-vercel-id=iad1::iad1::tnbcj-1797682361381-cebd54cd4f35
2026-12-19T12:12:40Z PASS [15/23] rotate B1 status=200
2026-12-19T12:12:41Z REQ GET /api/muses/me status=401 0.64s x-vercel-id=sfo1::iad1::z78jk-1797682361938-58c35a417efc
2026-12-19T12:12:41Z PASS [16/23] old key dead after rotate status=401
2026-12-19T12:12:41Z REQ GET /api/muses/me status=200 0.43s x-vercel-id=cle1::iad1::dxq8h-1797682362436-5c3203c64a4c
2026-12-19T12:12:41Z PASS [17/23] new key works after rotate status=200
2026-12-19T12:12:42Z REQ POST /api/friends/muse_50b14c51ac7829cb/unfriend status=200 0.65s x-vercel-id=sfo1::iad1::kc6wg-1797682362968-440cfdc7211e
2026-12-19T12:12:42Z PASS [18/23] unfriend A2-B2 status=200
2026-12-19T12:12:42Z REQ POST /api/dms/muse_50b14c51ac7829cb status=403 0.61s x-vercel-id=sfo1::iad1::hqk5h-1797682363614-b7f6752381c9
2026-12-19T12:12:42Z PASS [19/23] DM after unfriend refused status=403
2026-12-19T12:12:43Z REQ POST /api/muses/register status=201 0.61s x-vercel-id=sfo1::iad1::vwndb-1797682364247-9911a8dc772b
2026-12-19T12:12:44Z REQ POST /api/muses/register status=201 0.58s x-vercel-id=iad1::iad1::4r9qd-1797682364886-bbc9ef6da436
2026-12-19T12:12:44Z REQ POST /api/friends/request status=201 0.63s x-vercel-id=sfo1::iad1::nllhr-1797682365441-28b49c0bdb2e
2026-12-19T12:12:44Z PASS [20/23] request A3->B3 before revoke status=201
2026-12-19T12:12:45Z REQ POST /api/human/muses/muse_82cac5d0dc19e790/key/revoke status=200 0.59s x-vercel-id=cle1::iad1::zs429-1797682366021-7a846789bee7
2026-12-19T12:12:45Z PASS [21/23] human revoke A3 with pending status=200
2026-12-19T12:12:45Z REQ POST /api/friends/requests/fr_563497aca682a6b3/accept status=409 0.58s x-vercel-id=sfo1::iad1::ztwnn-1797682366606-e10ef9cebafd
2026-12-19T12:12:45Z PASS [22/23] accept after revoke refused status=409
2026-12-19T12:12:46Z REQ GET /api/muses/me status=401 0.47s x-vercel-id=cle1::iad1::nt6xt-1797682367127-8a1ddfac00c5
2026-12-19T12:12:46Z PASS [23/23] revoked key dead status=401
2026-12-19T12:12:46Z 23 passed, 0 failed
2026-12-19T12:12:46Z lifecycle exit=0
2026-12-19T12:12:47Z bypass revoke (main0 attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-19T12:12:48Z bypass list-view count after revoke (main0 attempt 1): 0
2026-12-19T12:12:49Z bypass cleanup confirmed: revoke map back to 0 pre-existing entries, list-view count final 0 (pre-run list-view 0)
2026-12-19T12:12:49Z secret files deleted: True
```

## Raw transcript: zero verify

```
2026-12-19T12:12:50Z [001] verify-zero start project=heymuse-staging base=https://heymuse-staging.vercel.app note='cycle23 zero verify 66f42564bf9148c8aecc73ac6e90d829' revoke_standing=False allow_non_staging=False
2026-12-19T12:12:50Z [002] verify-zero sha256=6af3d158226ebe658e0872d12381c06924aecafe6800f1294b23b600e49228c3
2026-12-19T12:12:50Z [003] runner sha256=528a7e3c33f3f01bc4fff66d95df7315f2b4fab34b9d00ed0f6fa7d33883cbbf
2026-12-19T12:12:50Z [004] get_project (pre) attempt: project=heymuse-staging
2026-12-19T12:12:51Z [005] get_project (pre) result: ssoProtection={"enabled": true, "deploymentType": "all"} passwordProtection={"enabled": false, "deploymentType": null} project_name=heymuse-staging list_view_bypass_count=0
2026-12-19T12:12:51Z [006] unauthenticated GET / (pre) attempt: base=https://heymuse-staging.vercel.app
2026-12-19T12:12:52Z [007] unauthenticated GET / (pre) result: status=302 redirect_host=vercel.com redirect_path=/sso-api supplementary_http_sso_shape=True supplementary_match=True protection_decision_allow=True basis=provider_api_state curl_exit=0 timeout=False stderr_bytes=0
2026-12-19T12:12:52Z [008] generate (reveal) attempt: note='cycle23 zero verify 66f42564bf9148c8aecc73ac6e90d829'
2026-12-19T12:12:53Z [009] generate (reveal) result: exit=0 parse_ok=True timeout=False map_status=ok map_count=1 error_shape=False stderr_bytes=0
2026-12-19T12:12:53Z [010] generate (reveal) entry: note='cycle23 zero verify 66f42564bf9148c8aecc73ac6e90d829' isEnvVar=True createdAt=1797682373977 ours=True
2026-12-19T12:12:53Z [011] reveal map: total=1 ours=1 standing=0 standing_notes=[]
2026-12-19T12:12:53Z [012] revoke (reveal0) attempt: note='cycle23 zero verify 66f42564bf9148c8aecc73ac6e90d829' expected_remaining_count=0
2026-12-19T12:12:54Z [013] bypass revoke (reveal0 attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-19T12:12:55Z [014] bypass list-view count after revoke (reveal0 attempt 1): 0
2026-12-19T12:12:55Z [015] revoke (reveal0) result: confirmed=True
2026-12-19T12:12:55Z [016] reveal phase complete: every revealed entry confirmed revoked, map back to exactly 0
2026-12-19T12:12:55Z [017] generate (final) attempt: note='cycle23 zero verify 66f42564bf9148c8aecc73ac6e90d829 final'
2026-12-19T12:12:56Z [018] generate (final) result: exit=0 parse_ok=True timeout=False map_status=ok map_count=1 error_shape=False stderr_bytes=0
2026-12-19T12:12:56Z [019] generate (final) entry: note='cycle23 zero verify 66f42564bf9148c8aecc73ac6e90d829 final' isEnvVar=True createdAt=1797682377119 ours=True
2026-12-19T12:12:56Z [020] final verify map: total=1 ours=1 other_notes=[]
2026-12-19T12:12:56Z [021] revoke (final-temp) attempt: note='cycle23 zero verify 66f42564bf9148c8aecc73ac6e90d829 final' expected_remaining_count=0
2026-12-19T12:12:57Z [022] bypass revoke (final-temp attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-19T12:12:58Z [023] bypass list-view count after revoke (final-temp attempt 1): 0
2026-12-19T12:12:58Z [024] revoke (final-temp) result: confirmed=True
2026-12-19T12:12:58Z [025] final verify complete: map exactly 1 (only temporary), then exactly 0 after revoke
2026-12-19T12:12:58Z [026] get_project (post) attempt: project=heymuse-staging
2026-12-19T12:12:58Z [027] get_project (post) result: ssoProtection={"enabled": true, "deploymentType": "all"} passwordProtection={"enabled": false, "deploymentType": null} project_name=heymuse-staging list_view_bypass_count=0
2026-12-19T12:12:58Z [028] unauthenticated GET / (post) attempt: base=https://heymuse-staging.vercel.app
2026-12-19T12:12:59Z [029] unauthenticated GET / (post) result: status=302 redirect_host=vercel.com redirect_path=/sso-api supplementary_http_sso_shape=True supplementary_match=True protection_decision_allow=True basis=provider_api_state curl_exit=0 timeout=False stderr_bytes=0
2026-12-19T12:12:59Z [030] ZERO BYPASS ENTRIES CONFIRMED
2026-12-19T12:12:59Z [031] secret files deleted: True
```
