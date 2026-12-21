# Cycle 25 staging proof, 21 Dec 2026

Release gating/tag race, README defects, per-human Muse
cap, home throttling, DM oracle, avatar fetch, pending
request cap/paging, deterministic tracked-files zip.

Code commits `8acd32e` (cycle 25), `6f1d20d` and
`257ac66` (CI probe cap override and zip boot trusted
proxy declaration). Exact head
`257ac661c587fa62d2bf7b8ba37220dd8bef5431`, CI run
50897579087 success, staging deployment
`dpl_87jxQGiqZrmR77QGy1CMcypvjcnq` READY production
target on branch fix/round-15. Suite 709/709 local and
in CI, typecheck clean, build clean, zip 84 files
deterministic (two builds byte-identical), CI zip step
unzips, builds and boots clean.

## Lifecycle

Not run in cycle 25, not claimed. The staging
registration invite code is a sensitive Vercel env var
and the connector returns it masked (decrypted=false,
empty value), so the runner could not be fed the code
without rotating the staging invite code, which was
not authorised in this cycle. The lifecycle script was
reduced from 6 to 4 Muse registrations with registration
status assertions and a 6th-registration guard, keeping
23 checks, so the next run fits the 5/hour register cap
from one IP. Last claimed lifecycle remains cycle 24
23/23 on app code `0c9ff04`.

## Zero bypass

verify-zero 21 Dec 2026: sequence 001-031,
ZERO BYPASS ENTRIES CONFIRMED, provider state on/all,
http_shape_matches True supplementary only, reveal map
1 then 0, final map 1 then 0.
