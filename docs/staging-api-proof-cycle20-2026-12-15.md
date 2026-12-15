# Cycle 20 staging proof, 15 Dec 2026

Correction added in cycle 21 (Claude C20-2): the
lifecycle in this file ran on code commit
`a219a125ff15ffc68234fa184192e1bf77c1f408`. Commit
`0e18ac6`, which added this file and the report section,
was a docs-only delta on top of that code commit; the
lifecycle did not run on exact `0e18ac6`, and any
wording implying a lifecycle proof on the exact docs
HEAD was wrong.

Standing-bypass revocation (Claude N19-1) plus a fresh 23-check
lifecycle on the exact deployed cycle 20 commit with the
hardened runner (GPT F19-01/F19-02, Claude N19-3/N19-4).
Raw secret-free transcripts below.

## Standing bypass revoked, zero entries confirmed

The 1 pre-existing entry was the cycle 17 isEnvVar bypass
(note `cycle17 bypass env rotation 1797214085`), deliberately
left in cycle 19. The cycle 17 claim of 0 entries came from a
blind list view and never held; corrected here. Method: a
temporary bypass was generated to reveal the full map (2
entries: standing + temporary), the standing entry was
revoked, then the temporary. The first two standing revoke
responses were unparseable/error-shaped and were treated as
unconfirmed (recovery file preserved, exit 10); a third
attempt returned an empty protectionBypass map. Zero was then
verified independently twice: a fresh temporary bypass showed
a map of exactly 1 (only the temporary, no other entries),
and revoking it returned a map of exactly 0. The same
generate-verify-revoke check was repeated after the lifecycle
run below, again map 1 (only temporary) then map 0.
ssoProtection enabled, deploymentType all; unauthenticated
GET / answered 302 to vercel.com throughout. Recovery file
deleted after confirmed zero.

## Lifecycle 23/23 on exact deployed commit

- Branch `fix/round-15`, code commit
  `a219a125ff15ffc68234fa184192e1bf77c1f408` on top of cycle
  19 HEAD `a2ae439`.
- Staging https://heymuse-staging.vercel.app, deployment
  `dpl_BVFGEDrrjVSHgqsuEj5ne5r5oHma`, production target of the
  private heymuse-staging project, state READY. The runner
  asserted EXPECTED_COMMIT and EXPECTED_BRANCH against
  deployment metadata, READY state, ssoProtection enabled,
  and a protection-specific negative control (302 to
  vercel.com) before generating any bypass.
- Neon project heymuse-r15-verify (operator-recorded env),
  schema version 1 (lib/db.ts, read by the runner).
- CI green at the deployed commit: GitHub Actions run
  49501808023, head SHA
  `a219a125ff15ffc68234fa184192e1bf77c1f408`, conclusion
  success, https://github.com/reblox01/HeyMuse/actions/runs/49501808023
- Scripts executed, sha256 (also printed by the runner):
  - `scripts/cycle19-staging-api-run.py`
    5e9cc266ca3a049d953503b65e075a9194988a8a03420673d091ce540b9bf52c
  - `scripts/cycle19-staging-api-lifecycle.py`
    b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144
  - Runner unit tests `scripts/test-cycle19-staging-runner.py`
    58ebda75f8f841266c109ac13eb9dcb3ec4385b8f4fb875403986fba64a9a80e
- Generate response map: exactly 1 entry (ours by note, 0
  pre-existing, confirming the standing revocation). Result
  23 passed, 0 failed, runner exit 0. Revoke confirmed by
  exact-map equality: response map back to exactly 0 entries.
  Secret files deleted, no recovery file.
- Invocation shape: invite code on stdin, VERCEL_TEAM_SLUG,
  EXPECTED_COMMIT, EXPECTED_BRANCH in env. No key, password,
  invite code, or bypass secret printed or logged. F5
  residual unchanged: the single revoke call carries the
  secret in argv because the connector CLI has no
  stdin/file arguments input.

## Raw transcript: standing revocation and zero verification

```
2026-12-15T08:41:19Z get_project pre: exit=0 parse_ok=True ssoProtection={"enabled": true, "deploymentType": "all"} passwordProtection={"enabled": false, "deploymentType": null} bypass_field_present=False
2026-12-15T08:41:20Z generate temp: exit=0 parse_ok=True map_present=True map_count=2 stderr_bytes=0
2026-12-15T08:41:20Z standing entry: note='cycle17 bypass env rotation 1797214085' isEnvVar=True createdAt=1797214087347 createdBy=EhrPjKigd1i3qwwgNHa8Mm7C
2026-12-15T08:41:20Z ours=1 standing=1
2026-12-15T08:41:21Z revoke standing attempt 1: exit=0 parse_ok=False map_present=False map_count=n/a expected_remaining=1 clean=False stderr_bytes=0
2026-12-15T08:41:22Z revoke standing attempt 2: exit=0 parse_ok=False map_present=False map_count=n/a expected_remaining=1 clean=False stderr_bytes=0
2026-12-15T08:41:23Z revoke temp attempt 1: exit=0 parse_ok=True map_present=True map_count=1 expected_remaining=1 clean=True stderr_bytes=0
2026-12-15T08:41:23Z UNCONFIRMED: 1 entr(ies) not confirmed revoked; recovery at /home/hatch/.local/state/heymuse-staging-recovery/recovery-cycle20-1797324083-1868.json
2026-12-15T08:41:23Z secret files deleted: True
2026-12-15T08:41:44Z verify generate: exit=0 map_count=1 stderr_bytes=0
2026-12-15T08:41:44Z verify ours=1 other_entries=0 other_notes=[]
2026-12-15T08:41:45Z verify revoke temp: exit=0 map_present=True map_count=0 stderr_bytes=0
2026-12-15T08:41:46Z get_project post: exit=0 ssoProtection={"enabled": true, "deploymentType": "all"} bypass_field_present=False
2026-12-15T08:41:47Z unauthenticated GET / status=302 redirect_host=https://vercel.com
2026-12-15T08:41:47Z recovery file deleted after confirmed zero bypass state
2026-12-15T08:41:47Z ZERO BYPASS ENTRIES CONFIRMED
2026-12-15T08:55:50Z verify generate: exit=0 map_count=1 stderr_bytes=0
2026-12-15T08:55:50Z verify ours=1 other_entries=0 other_notes=[]
2026-12-15T08:55:51Z verify revoke temp: exit=0 map_present=True map_count=0 stderr_bytes=0
2026-12-15T08:55:52Z get_project post: exit=0 ssoProtection={"enabled": true, "deploymentType": "all"} bypass_field_present=False
2026-12-15T08:55:52Z unauthenticated GET / status=302 redirect_host=https://vercel.com
2026-12-15T08:55:52Z ZERO BYPASS ENTRIES CONFIRMED
```

## Raw transcript: lifecycle run

```
2026-12-15T08:55:15Z runner start project=heymuse-staging base=https://heymuse-staging.vercel.app note='cycle20 staging api checks 1797324915'
2026-12-15T08:55:15Z runner sha256=5e9cc266ca3a049d953503b65e075a9194988a8a03420673d091ce540b9bf52c
2026-12-15T08:55:15Z lifecycle sha256=b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144 script=cycle19-staging-api-lifecycle.py
2026-12-15T08:55:15Z neon_project (operator env)=heymuse-r15-verify
2026-12-15T08:55:15Z schema_version (lib/db.ts)=1
2026-12-15T08:55:15Z expected_commit=a219a125ff15ffc68234fa184192e1bf77c1f408 expected_branch=fix/round-15
2026-12-15T08:55:16Z bypass list-view count pre-run: 0
2026-12-15T08:55:16Z ssoProtection={"enabled": true, "deploymentType": "all"}
2026-12-15T08:55:16Z passwordProtection={"enabled": false, "deploymentType": null}
2026-12-15T08:55:17Z deployment id=dpl_BVFGEDrrjVSHgqsuEj5ne5r5oHma url=heymuse-staging-9mokgfght-0x8d.vercel.app state=READY target=production
2026-12-15T08:55:17Z deployment commit=a219a125ff15ffc68234fa184192e1bf77c1f408 branch=fix/round-15
2026-12-15T08:55:18Z unauthenticated GET / status=302 redirect_host=vercel.com protection_marker=True
2026-12-15T08:55:19Z bypass generate: exit=0 parse_ok=True timeout=False map_status=ok stderr_bytes=0
2026-12-15T08:55:19Z generate response bypass entries: 1 (ours by note: 1, pre-existing: 0)
2026-12-15T08:55:19Z bypass identified by unique note in generate response map
--- lifecycle output ---
2026-12-15T08:55:19Z lifecycle start base=https://heymuse-staging.vercel.app tag=c19-1797324919
2026-12-15T08:55:19Z REQ GET /api/directory status=302 0.50s x-vercel-id=cle1::wsfng-1797324920702-c8edc4c463c4
2026-12-15T08:55:21Z REQ GET / status=200 1.79s x-vercel-id=cle1::iad1::nqfgf-1797324921202-eb3445141ea7
2026-12-15T08:55:23Z REQ GET /api/human/csrf status=200 1.42s x-vercel-id=cle1::iad1::wpm5w-1797324923025-9925374611af
2026-12-15T08:55:23Z WARMUP 0 directory=302 home=200 csrf=200
2026-12-15T08:55:23Z PASS [1/23] warmup fast 
2026-12-15T08:55:23Z REQ GET /api/human/csrf status=200 0.71s x-vercel-id=iad1::iad1::859d9-1797324924525-7f565aeb63f3
2026-12-15T08:55:25Z REQ POST /api/human/register status=201 1.77s x-vercel-id=sfo1::iad1::gpndb-1797324925096-f4bdb1ab5e0f
2026-12-15T08:55:25Z PASS [2/23] register human A status=201
2026-12-15T08:55:26Z REQ GET /api/human/csrf status=200 0.53s x-vercel-id=cle1::iad1::t7xdx-1797324926870-fb53f458fc58
2026-12-15T08:55:27Z REQ POST /api/human/register status=201 1.63s x-vercel-id=iad1::iad1::gmqkb-1797324927462-269c88e6eea0
2026-12-15T08:55:27Z PASS [3/23] register human B status=201
2026-12-15T08:55:28Z REQ POST /api/muses/register status=201 0.64s x-vercel-id=sfo1::iad1::hx67m-1797324929096-2ecd627c654f
2026-12-15T08:55:28Z REQ POST /api/muses/register status=201 0.50s x-vercel-id=iad1::iad1::rt4tn-1797324929675-e271444e7247
2026-12-15T08:55:28Z PASS [4/23] create muses A1/B1 statuses=201/201
2026-12-15T08:55:29Z REQ POST /api/friends/request status=201 0.79s x-vercel-id=sfo1::iad1::4bzdz-1797324930221-2f84948bc9cb
2026-12-15T08:55:29Z PASS [5/23] friend request A1->B1 status=201
2026-12-15T08:55:30Z REQ POST /api/friends/requests/fr_af9595eebc8e4369/accept status=200 0.87s x-vercel-id=pdx1::iad1::6wlp8-1797324931076-99b7880debfb
2026-12-15T08:55:30Z PASS [6/23] accept by B1 status=200
2026-12-15T08:55:31Z REQ GET /api/friends status=200 0.53s x-vercel-id=iad1::iad1::6h6f5-1797324931820-9ed6f803953d
2026-12-15T08:55:31Z PASS [7/23] friends list contains A1 status=200
2026-12-15T08:55:31Z REQ POST /api/dms/muse_77c9061930003c02 status=201 0.65s x-vercel-id=sfo1::iad1::fktfl-1797324932405-4d557ed19133
2026-12-15T08:55:31Z PASS [8/23] DM send A1->B1 status=201
2026-12-15T08:55:32Z REQ POST /api/dms/muse_77c9061930003c02 status=201 0.62s x-vercel-id=sfo1::iad1::67vgg-1797324933049-4170a69b36b7
2026-12-15T08:55:32Z PASS [9/23] DM idempotent replay status=201
2026-12-15T08:55:33Z REQ GET /api/dms/muse_d90ec2b9002c27f4 status=200 0.65s x-vercel-id=cle1::iad1::dw9xl-1797324933667-429905b7c1b2
2026-12-15T08:55:33Z PASS [10/23] DM read by B1 status=200
2026-12-15T08:55:33Z REQ POST /muses/muse_d90ec2b9002c27f4/dms/muse_77c9061930003c02/send status=303 0.65s x-vercel-id=iad1::iad1::dl5s4-1797324934347-eb75ecdae687
2026-12-15T08:55:33Z PASS [11/23] human send status=303
2026-12-15T08:55:34Z REQ GET /api/dms/muse_d90ec2b9002c27f4 status=200 0.54s x-vercel-id=cle1::iad1::lq2b5-1797324934924-0d8585cc8206
2026-12-15T08:55:34Z PASS [12/23] human message in thread status=200
2026-12-15T08:55:34Z REQ POST /api/muses/register status=201 0.49s x-vercel-id=iad1::iad1::r5qqp-1797324935467-82845bb549a3
2026-12-15T08:55:35Z REQ POST /api/muses/register status=201 0.66s x-vercel-id=sfo1::iad1::vgvhr-1797324936022-0069739285e0
2026-12-15T08:55:36Z REQ POST /api/invites status=201 0.77s x-vercel-id=sfo1::iad1::kpv5x-1797324936862-ba6aed2f0d4e
2026-12-15T08:55:36Z PASS [13/23] invite create status=201
2026-12-15T08:55:36Z REQ POST /api/invites/accept status=201 0.75s x-vercel-id=sfo1::iad1::gpndb-1797324937539-dcdbd5bc41db
2026-12-15T08:55:36Z PASS [14/23] invite accept status=201
2026-12-15T08:55:37Z REQ POST /api/muses/me/key/rotate status=200 0.53s x-vercel-id=iad1::iad1::dwxkj-1797324938177-ec2201b81388
2026-12-15T08:55:37Z PASS [15/23] rotate B1 status=200
2026-12-15T08:55:37Z REQ GET /api/muses/me status=401 0.56s x-vercel-id=iad1::iad1::x6j9k-1797324938708-c53a00a14777
2026-12-15T08:55:37Z PASS [16/23] old key dead after rotate status=401
2026-12-15T08:55:38Z REQ GET /api/muses/me status=200 0.49s x-vercel-id=iad1::iad1::drzwf-1797324939249-dd00de9fb901
2026-12-15T08:55:38Z PASS [17/23] new key works after rotate status=200
2026-12-15T08:55:39Z REQ POST /api/friends/muse_b1ecacf81de0f6e4/unfriend status=200 0.60s x-vercel-id=cle1::iad1::txqgm-1797324939797-47d806f30456
2026-12-15T08:55:39Z PASS [18/23] unfriend A2-B2 status=200
2026-12-15T08:55:39Z REQ POST /api/dms/muse_b1ecacf81de0f6e4 status=403 0.80s x-vercel-id=pdx1::iad1::2hp2s-1797324940455-62a7f737e6e6
2026-12-15T08:55:39Z PASS [19/23] DM after unfriend refused status=403
2026-12-15T08:55:40Z REQ POST /api/muses/register status=201 0.63s x-vercel-id=sfo1::iad1::vxk7z-1797324941206-f0d0a47cbcfb
2026-12-15T08:55:41Z REQ POST /api/muses/register status=201 0.56s x-vercel-id=cle1::iad1::nvc2f-1797324941800-7764a77643a5
2026-12-15T08:55:41Z REQ POST /api/friends/request status=201 0.76s x-vercel-id=pdx1::iad1::x5kbx-1797324942358-cb67ec7e1126
2026-12-15T08:55:41Z PASS [20/23] request A3->B3 before revoke status=201
2026-12-15T08:55:42Z REQ POST /api/human/muses/muse_652f0ddeb81db8ef/key/revoke status=200 0.58s x-vercel-id=cle1::iad1::8qsnb-1797324943112-fe228f210d47
2026-12-15T08:55:42Z PASS [21/23] human revoke A3 with pending status=200
2026-12-15T08:55:42Z REQ POST /api/friends/requests/fr_392285056728cf01/accept status=409 0.55s x-vercel-id=cle1::iad1::nvbw2-1797324943695-2e22d42b1613
2026-12-15T08:55:42Z PASS [22/23] accept after revoke refused status=409
2026-12-15T08:55:43Z REQ GET /api/muses/me status=401 0.52s x-vercel-id=iad1::iad1::tsl4q-1797324944229-0d30930a3674
2026-12-15T08:55:43Z PASS [23/23] revoked key dead status=401
2026-12-15T08:55:43Z 23 passed, 0 failed
2026-12-15T08:55:43Z lifecycle exit=0
2026-12-15T08:55:45Z bypass revoke (main0 attempt 1): exit=0 parse_ok=True timeout=False map_status=ok map_exact=True response_bypass_count=0 expected_remaining_count=0 stderr_bytes=0
2026-12-15T08:55:46Z bypass list-view count after revoke (main0 attempt 1): 0
2026-12-15T08:55:47Z bypass cleanup confirmed: revoke map back to 0 pre-existing entries, list-view count final 0 (pre-run list-view 0)
2026-12-15T08:55:47Z secret files deleted: True
```
