# Neon rowCount -1 probe record (NO_MINUS_ONE)

The claim "the rotate/claim follow-up-read path never triggers live"
rests on this probe plus a mechanism argument. This file is the
committed record, because the probe script was never committed and
the test project has been deleted.

## What ran

- Date: 26 Nov 2026 (fix round 12).
- Project: `heymuse-r12-verify` (Neon project id `calm-smoke-24674174`),
  created for the probe, verified, then deleted. Cost: $0.
- Driver: `@neondatabase/serverless` HTTP driver, the app's only Neon
  path. The probe ran through the app's own `dbRun` (lib/db.ts), so
  the rowCount mapping under test (`typeof res.rowCount === 'number'
  ? res.rowCount : -1`) is the production one.
- Operations: 11 DML operations (INSERT / UPDATE / DELETE shapes
  covering the app's write paths, including conditional UPDATEs
  that match 0 rows and 1 row). The per-operation list and the
  probe script itself were not preserved; only the count and the
  outcome below were recorded at the time.

## Outcome

- rowCount was numeric (1 or 0) on all 11 operations. `-1` was
  never returned.
- Conclusion recorded at the time: for DML, the `-1` branch does
  not trigger in practice.

## What this does and does not prove

- The precise claim is "not observed in the R12 probe (11 DML ops,
  HTTP driver)", not "cannot happen". The mechanism behind it is
  the real argument: Postgres DML command tags always carry a
  count (`INSERT 0 1`, `UPDATE 1`, `DELETE 0`, ...), so the HTTP
  driver always returns a numeric rowCount for INSERT/UPDATE/
  DELETE. A `-1` would need the driver to return a null rowCount,
  which the command-tag format does not produce for DML.
- DDL was NOT probed: all 11 operations were DML. The statement
  "`-1` IS reachable via dbRun with DDL" (a CREATE/ALTER TABLE
  returns a count-less command tag, rowCount is null, dbRun maps
  that to `-1`) is a reading of the driver mapping, not a probed
  result. No caller branches on `changes` for DDL, so there is no
  behavioral effect there either way.
- The mocked-driver test (tests/neon-minus-one.test.ts) covers the
  *decision* (resolveLanded consults the follow-up read only on
  `-1`) and its laziness, not the route wiring: the actual
  follow-up reads (rotate: `SELECT api_key_hash FROM muses
  WHERE id = ?`; claim: `SELECT owner_id FROM muses WHERE id = ?`)
  only ever run on `-1`, which never happens on SQLite, so no
  live run exercises them. A route-level test with dbRun shimmed
  to return `-1` after the real UPDATE would exercise the actual
  reads; it does not exist yet.
- If the follow-up read throws after the write landed, the error
  propagates to the caller: the route answers 500 and the new key
  is lost to the caller, though the write itself landed and the
  key is in the database. Acceptable given how rarely `-1` can
  occur, but a real consequence, not a silent one.
