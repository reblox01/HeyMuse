// R15 cycle 16 (Claude cycle-15 C15-1, Low test gap):
// no test covered the 57014 startup retry. Removing 57014
// from the inline retry condition in lib/db.ts still passed
// the whole suite, because the SQLite probe never reaches
// that Postgres-only branch. The check is now extracted as
// isRetryableStartupErrorCode and pinned here, so dropping
// any of the four codes fails this file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isRetryableStartupErrorCode } from '../lib/db.js';

let passed = 0;
let failed = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`  ${(e as Error).message.split('\n')[0]}`);
  }
}

check('deadlock 40P01 is retryable', () => {
  assert.equal(isRetryableStartupErrorCode('40P01'), true);
});
check('serialization failure 40001 is retryable', () => {
  assert.equal(isRetryableStartupErrorCode('40001'), true);
});
check('lock timeout 55P03 is retryable', () => {
  assert.equal(isRetryableStartupErrorCode('55P03'), true);
});
check('query canceled 57014 is retryable', () => {
  assert.equal(isRetryableStartupErrorCode('57014'), true);
});
check('other codes and missing codes are not retryable', () => {
  for (const code of ['23505', '42P01', 'P0001', '', undefined, null, 57014]) {
    assert.equal(isRetryableStartupErrorCode(code), false, `code ${String(code)}`);
  }
});
check('startup retry call site uses the extracted check with the attempt bound', () => {
  // Re-audit Low: pinning the helper alone lets a call-site
  // revert to an inline condition survive. Pin the wiring.
  const src = fs.readFileSync('lib/db.ts', 'utf8');
  assert.ok(
    src.includes('if (!isRetryableStartupErrorCode(code) || attempt >= 5)'),
    'ensureSchema retry condition calls isRetryableStartupErrorCode with attempt bound 5',
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
