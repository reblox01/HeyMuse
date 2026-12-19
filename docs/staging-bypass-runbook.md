# Staging protection-bypass runbook

Private staging only: project `heymuse-staging`,
https://heymuse-staging.vercel.app, deployment protection
(SSO, all deployments) on. Never hand a bypass secret to
testers or invitees, never print or log one, and never
promote the staging database to production.

## List standing bypass entries (default; standing list-only, not read-only)

```sh
VERCEL_TEAM_SLUG=<team-slug> python3 scripts/verify-zero-bypass.py
```

Default mode is standing-entries list-only, not read-only
overall: it generates a temporary bypass to reveal the full
entry map (`get_project` is blind to it), lists standing
entries by note and count, revokes only its own temporary,
and exits 7 without claiming zero when standing entries
exist. Protection decision basis is provider-side API state
only (`ssoProtection.enabled`, `deploymentType: all`, exact
project identity). The unauthenticated HTTP SSO shape is
supplementary evidence only, because application code can
forge every header/cookie; a forged exact shape cannot
authorise when provider state is off, and an HTTP mismatch
or curl error is warned about but does not veto a
provider-authorised run. Bypass notes carry a random UUID
per execution, so concurrent runs cannot collide. When
none exist it proves zero (fresh temporary map exactly 1,
revoke map exactly 0) and exits 0 with
`ZERO BYPASS ENTRIES CONFIRMED`. Every attempt is logged
in one numbered, gap-free sequence; keep the transcript.

## Revoke standing entries (explicit only)

```sh
VERCEL_TEAM_SLUG=<team-slug> python3 scripts/verify-zero-bypass.py --revoke-standing
```

Only with `--revoke-standing` does the procedure revoke
standing entries (before its temporary, each confirmed by
exact-map equality). Run it only when revoking every
standing entry on the project is intended.

## Non-staging targets (explicit override)

Both scripts refuse project/base pairs outside the
staging allowlist. Overriding is deliberate:
`--allow-non-staging` for verify-zero,
`ALLOW_NON_STAGING=1` for the lifecycle runner. Identity
(project name/id, deployment name/id/project) must still
be present and match exactly, SSO scope must be `all`,
target must be `production`. The unauthenticated HTTP
negative control is supplementary only (see above).

## Lifecycle proof

```sh
printf '%s\n' "$INVITE_CODE" | VERCEL_TEAM_SLUG=<team-slug> \
  EXPECTED_COMMIT=<exact deployed commit> \
  python3 scripts/cycle19-staging-api-run.py
```

Invite code on stdin only. The runner generates one
bypass, runs the 23-check lifecycle, revokes the bypass,
and confirms the map returns to its pre-existing set.

## Exit codes and recovery

- 0: zero confirmed / lifecycle passed, cleanup confirmed.
- 2: usage, or non-staging target without the override.
- 5/6: deployment or protection guard refused; no bypass
  was generated.
- 7: standing entries listed, left untouched (standing list-only; own temporary was generated and revoked).
- 10: cleanup or verification unconfirmed. Recovery info
  (including the secret) is in a 0600 file whose path is
  printed; revoke from the Vercel dashboard (project
  Settings, Deployment Protection, Protection Bypass for
  Automation) or the connector, re-run verify-zero, then
  delete the recovery file. Do not delete the temp dir
  the script kept for recovery until zero is confirmed.

Residual F5: each revoke call carries its secret in the
connector CLI argv for that one call, because the CLI has
no stdin/file arguments input. Nothing secret is printed
or logged.
