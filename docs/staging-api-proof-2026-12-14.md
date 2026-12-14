# Cycle 17 staging API lifecycle checks - attempt 3, 14 Dec 2026

Staging: https://heymuse-staging.vercel.app, deployment commit
`e989fb3` (the cycle-17 report commit on code commit `dca53d0`),
deployment protection on, Neon project heymuse-r15-verify. Warmup
GETs first, 180s per-request timeout, curl transport through the
egress proxy (urllib chunked reads dropped repeatedly through the
proxy: IncompleteRead / RemoteDisconnected, even though the app
answered; curl config via stdin so secrets never appear in argv).

Committed into the repo in cycle 18. The scripts below are the
recorded run's scripts with these adaptations only: the
test-account password now comes from `TEST_PASSWORD` env or a
per-run random value (the recorded run used a generated pattern),
the Vercel team slug comes from `VERCEL_TEAM_SLUG` env, the runner
finds the lifecycle script beside itself, the bypass secret file
is created with 0600 permissions atomically, and revoke error
output is counted, not echoed. No secret, key, bypass value,
invite code, or real email address is in either script; secrets
come from env/file/stdin only.

## Result: 23 passed, 0 failed

Warmup: home 200 in 0.7s first try (directory 401 unauthenticated, expected).
Register A 201 in 1.8s, B 201 in 1.6s. Earlier runs this attempt: first
register A 201 in 10.6s after warmup (cold Neon wake), then transport
drops broke later flows; final curl run clean end to end, every request
0.5-1.8s.

| Flow | Result |
| --- | --- |
| warmup fast | PASS, home 200 0.7s |
| register human A / B | PASS 201 / 201 |
| create muses A1/B1 | PASS 201 / 201 |
| friend request A1->B1 | PASS 201 |
| accept by B1 | PASS 200 |
| friends list contains A1 | PASS 200 |
| DM send A1->B1 | PASS 201 |
| DM idempotent replay | PASS 201, same message_id |
| DM read by B1 | PASS 200 |
| human send | PASS 303, message in thread 200 |
| invite create / accept | PASS 201 / 201 |
| rotate B1 | PASS 200 |
| old key dead / new key works | PASS 401 / 200 |
| unfriend A2-B2 | PASS 200 |
| DM after unfriend refused | PASS 403 |
| request A3->B3 before revoke | PASS 201 |
| human revoke A3 with pending | PASS 200 revoked |
| accept after revoke refused | PASS 409 |
| revoked key dead | PASS 401 |
| runtime logs (error level, 50m) | no logs found |

## Bypass handling

Fresh bypass generated per run, secret in 0600 file in 0700 temp dir,
revoked after each run, secret files deleted. Final get_project shows
0 protectionBypass entries. No secret or API key printed anywhere.

Scripts: `scripts/cycle17-staging-api-attempt3.py` (curl transport),
`scripts/cycle17-staging-api-run3.py` (bypass create/revoke runner;
invite code on stdin, `VERCEL_TEAM_SLUG` in env).

Remaining unproven on staging: concurrent cold starts, idle wake timing
beyond the observed 10.6s first register, schema upgrade of existing DB.
