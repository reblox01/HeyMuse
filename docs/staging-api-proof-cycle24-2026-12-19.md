# Cycle 24 staging proof, 19 Dec 2026

Release zip fix (Claude cycle 23 N-1), verify-zero
docstring (GPT F23-01), README Neon honesty (GPT F23-02).
Code commit `0c9ff046c5776c3984259302a811f8fde4990791`,
CI run 50518530206 success, staging deployment
`dpl_5dc6gEoL7tTqd2TmrEW7sezuutQq` READY production,
exact commit and branch asserted by the runner,
protection decision basis provider_api_state,
http_shape_matches True (supplementary only).

## Lifecycle attempts, honestly recorded

No application code changed in cycle 24 (workflows,
README, staging scripts only), so the app under test is
the cycle 23 app already proven 23/23 on `dd32279`.
Two lifecycle attempts on exact deployed `0c9ff04` were
blocked by the register rate limit (5/hour per IP,
exhausted by today's earlier cycles from the same egress
IP): attempt 1 register A 201, register B 401, 6 passed
17 failed; attempt 2 register 400/400, 4 passed 19
failed. Both times bypass cleanup confirmed, revoke map
exactly 0, no recovery. A fresh 23/23 on this commit
remains to run after the register window resets; it is
not claimed here.

## Zero bypass

verify-zero after the attempts: sequence 001-031,
ZERO BYPASS ENTRIES CONFIRMED, provider state on,
http_shape_matches True supplementary only.

## Zip proof

Local: shared builder produced 71-file zip with
package.json, package-lock.json, proxy.ts,
instrumentation.ts, next.config.ts, tsconfig.json at
root, no staging proof transcripts, no .env. Unzipped
clean, npm ci and npm run build succeeded inside the
tree (Proxy middleware present). CI now runs the same
unzip-and-build step on every push.

## Lifecycle rerun, 20 Dec 2026

Register window reset. Guarded run with
EXPECTED_COMMIT `0c9ff04` refused before generating a
bypass (exit 5): staging now serves docs commit
`68bf663`, deployment `dpl_8h7ZonrGuaMqF4r9rDXqq7ETkSy5`
READY production. Diff `0c9ff04..68bf663` is docs only
(this proof and the round-15 report), so the deployed
app code is exactly cycle 24 code `0c9ff04`.

Rerun 2026-12-20T16:13:57Z to 16:14:31Z against
deployed `68bf663`: lifecycle 23 passed, 0 failed
(register A/B 201/201, muses, friend request/accept,
DM send, idempotent replay, read, human send, invite
create/accept, rotate, old key 401, new key 200,
unfriend, DM after unfriend 403, revoke with pending,
accept after revoke 409, revoked key 401). Generate
map exactly 1 (0 pre-existing), revoke map exactly 0,
cleanup confirmed. Protection decision basis
provider_api_state, http_shape_matches True
supplementary only. Runner sha256
3116774397acbbca00e20b9ac8598b86f14e0530436aa2b182fa02ee83d18b23,
lifecycle sha256
b280bd5f2cca927323ad0d5c6af776be002f572564245d8a028d50fbbc31f144.

Zero bypass re-verified after the rerun: sequence
001-031, ZERO BYPASS ENTRIES CONFIRMED.
