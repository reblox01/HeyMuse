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
