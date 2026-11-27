// Unit tests for updateLanded() (lib/db.ts), the N-R4-04 decision for a
// conditional UPDATE whose affected-row count is unknown on Neon.
//
// On Neon the adapter returns changes === -1 ("rowCount unknown"), so
// `changes !== 1 -> 409` alone answers a false 409 for a write that
// landed. The rotate and claim routes re-read the row when changes
// is -1 and pass whether the read proves THIS request's update landed;
// updateLanded() is that decision, kept pure so it can be tested here
// in isolation.
//
// How the -1 branch was tested, exactly: this file tests the decision
// helper in isolation (every changes value x verified true/false).
// It does NOT test the route wiring: the follow-up read SQL in the
// rotate/claim routes only runs when changes is -1, which never
// happens on SQLite (changes is always 0 or 1 there). The SQLite
// path of both routes (changes === 1 success, changes === 0 409)
// is verified live in the round-11 smoke run. The -1 decision
// itself, including that the follow-up read is only consulted on
// -1, is covered by the mocked-driver test in
// tests/neon-minus-one.test.ts (resolveLanded with a run returning
// -1). R13 (NO_MINUS_ONE, round 12): a live probe of 11 DML
// operations on a real Neon database never returned rowCount -1,
// so the -1 branch was not observed to trigger for DML (R14,
// R13-NEW-12: "not observed", not "cannot happen"; see
// docs/neon-minus-one-probe.md and the mechanism note in
// lib/db.ts); it stays as a safety net. The -1 value IS reachable
// via dbRun with DDL, but no caller branches on `changes` for DDL.
//
// The repo has no test runner, so this file is a self-running harness
// like tests/to-postgres.test.ts: it imports the real updateLanded
// from lib/db.ts, prints a per-case PASS/FAIL line and a summary, and
// exits non-zero if any case fails.
//
// How to run (offline, from the repo root, after `npm install`):
//   ./node_modules/.bin/tsc -p tests/tsconfig.json
//   node .test-out/tests/n-r4-04.test.js

import assert from 'node:assert/strict';
import { updateLanded } from '../lib/db.js';

const cases: Array<[name: string, changes: number, verified: boolean, expected: boolean]> = [
  // Definite success: changes === 1 lands regardless of the read
  // (the read never runs in this case).
  ['changes 1, read not consulted (verified false)', 1, false, true],
  ['changes 1, read not consulted (verified true)', 1, true, true],
  // Definite failure: changes === 0 (lost race) never lands, even
  // if a follow-up read somehow says otherwise.
  ['changes 0, verified false', 0, false, false],
  ['changes 0, verified true still fails', 0, true, false],
  // Unknown count: the follow-up read decides.
  ['changes -1, read proves the update landed', -1, true, true],
  ['changes -1, read proves the update did NOT land', -1, false, false],
  // Defensive: any other count is not a landing (no caller here
  // expects a multi-row update).
  ['changes 2 still fails', 2, true, false],
  ['changes -2 still fails', -2, true, false],
];

let passed = 0;
let failed = 0;
for (const [name, changes, verified, expected] of cases) {
  try {
    assert.strictEqual(updateLanded(changes, verified), expected);
    passed++;
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`  changes: ${changes}, verified: ${verified}`);
    console.log(`  expected: ${expected}, actual: ${updateLanded(changes, verified)}`);
    console.log(`  ${(e as Error).message.split('\n')[0]}`);
  }
}
console.log(`\n${passed} passed, ${failed} failed, ${cases.length} total`);
process.exitCode = failed === 0 ? 0 : 1;
