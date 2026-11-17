// Unit tests for the human-password strength bar (lib/human-auth.ts):
// isStrongPassword() (keyboard walks, AZERTY, zigzags, single-column
// mashing) plus the scrypt-slot abort-listener cleanup (R7-L).
//
// The repo has no test runner, so this file is a self-running harness
// in the same style as tests/to-postgres.test.ts: it imports the real
// functions from lib/human-auth.ts, prints a per-case PASS/FAIL line
// and a summary, and exits non-zero if any case fails.
//
// How to run (offline, from the repo root): compile with the
// TypeScript in node_modules, then run the emitted JS:
//   ./node_modules/.bin/tsc -p /tmp/heymuse-r7-test/tsconfig.json
//   node /tmp/heymuse-r7-test/out/tests/human-auth-password.test.js
// The /tmp harness tsconfig compiles lib/db.ts, lib/helpers.ts,
// lib/human-auth.ts and tests/*.ts into /tmp/heymuse-r7-test/out,
// with /tmp/heymuse-r7-test/node_modules symlinked at the repo's
// node_modules so @neondatabase/serverless resolves. Importing
// lib/human-auth.ts is side-effect free for the DB (SQLite only
// opens lazily inside getSqlite()); it does run one scryptSync at
// module load for DUMMY_PASSWORD_HASH.

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { hashPassword, isStrongPassword } from '../lib/human-auth.js';

// [password, expected isStrongPassword, why]
const cases: Array<[string, boolean, string]> = [
  // R7-C: q1w2a3z4-style zigzags: strict alternation digit-row /
  // letter keys, digits stepping one column at a time, letter rows
  // monotonic, letters inside the digits' column range.
  ['q1w2a3z4', false, 'zigzag q1w2a3z4 rejected'],
  ['4z3a2w1q', false, 'reversed zigzag rejected'],
  // Already caught pre-fix as a QWERTY column walk (down columns 9
  // to 6); kept as a regression case for the zigzag family.
  ['p0o9i8u7', false, 'right-side zigzag rejected'],
  // R7-C: AZERTY rows (Morocco uses AZERTY): 'azerty' is the AZERTY
  // 'qwerty', 'wxcvbn' the AZERTY bottom row.
  ['azerty12', false, 'AZERTY row azerty rejected'],
  ['wxcvbn12', false, 'AZERTY row wxcvbn rejected'],
  // Already caught pre-fix through QWERTY row substrings ('rtyuio',
  // 'sdfghj'); kept as regression cases now the AZERTY rows exist.
  ['azertyuiop', false, 'AZERTY top row rejected'],
  ['qsdfghjklm', false, 'AZERTY home row rejected'],
  // R7-C: AZERTY column walk: down AZERTY column 0 (1/a/q/w), up
  // column 1 (2/z/s/x).
  ['1aqw2zsx', false, 'AZERTY column walk rejected'],
  // R7-C: single-column mashing: a 6-key run in one column needs
  // repeats, so it is mashing, not a password.
  ['1qaz1qaz', false, 'single-column repeat 1qaz1qaz rejected'],
  ['1111qqqq', false, 'single-column repeat 1111qqqq rejected'],
  // The five column walks already caught in round 6 (regression).
  ['1qazxsw2', false, 'column walk 1qazxsw2 still rejected'],
  ['qazwsxedc', false, 'column walk qazwsxedc still rejected'],
  ['zaq1xsw2', false, 'column walk zaq1xsw2 still rejected'],
  ['!qaz2wsx', false, 'column walk !qaz2wsx still rejected'],
  ['3edcvfr4', false, 'column walk 3edcvfr4 still rejected'],
  // QWERTY row walk (regression).
  ['qwerty12', false, 'row walk qwerty rejected'],
  // Ordinary / strong passwords must still pass: columns jump back
  // and forth, so they fail the monotonic-column test; no 6-window
  // is a row, column, zigzag, or single-column run.
  ['K7$mQ2!vX9pL4#z', true, 'strong password still accepted'],
  ['M0nkeyBusiness!', true, 'strong password containing a common word still accepted'],
  ['Treasure9!', true, 'ordinary word with digits still accepted'],
  ['BlueSky$42Falcon', true, 'ordinary mixed password still accepted'],
];

async function main(): Promise<void> {
  let passed = 0;
  let failed = 0;
  for (const [password, expected, name] of cases) {
    try {
      assert.strictEqual(isStrongPassword(password), expected);
      passed++;
      console.log(`PASS ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}`);
      console.log(`  password: ${JSON.stringify(password)}`);
      console.log(`  expected isStrongPassword: ${expected}`);
      console.log(`  actual:   ${isStrongPassword(password)}`);
      console.log(`  ${(e as Error).message.split('\n')[0]}`);
    }
  }

  // R7-L: withScryptSlot's abort listener must not outlive the
  // scrypt. hashPassword() with a shared AbortSignal exercises it:
  // 12 sequential calls on ONE signal must leave zero 'abort'
  // listeners behind. Before the fix each call left one (12
  // listeners after 12 calls, silently: Node 24 emits no
  // MaxListenersExceededWarning for an EventTarget AbortSignal, so
  // the count below is the proof, not a warning).
  {
    const ac = new AbortController();
    for (let i = 0; i < 12; i++) {
      await hashPassword('K7$mQ2!vX9pL4#z', ac.signal);
    }
    const left = getEventListeners(ac.signal, 'abort').length;
    try {
      assert.strictEqual(left, 0);
      passed++;
      console.log('PASS no abort listener left on shared signal after 12 scrypts');
    } catch (e) {
      failed++;
      console.log('FAIL no abort listener left on shared signal after 12 scrypts');
      console.log(`  abort listeners left: ${left}`);
      console.log(`  ${(e as Error).message.split('\n')[0]}`);
    }
  }

  const total = passed + failed;
  console.log(`\n${passed} passed, ${failed} failed, ${total} total`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
