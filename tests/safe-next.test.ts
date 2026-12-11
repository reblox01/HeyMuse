// Unit tests for safeNext() (lib/human-auth.ts), the `next` redirect
// target used by the login page and the register/login routes.
//
// R15: the old check (starts with '/' and not '//') accepted
// '/\evil.example': browsers normalize the backslash to a slash when
// following a redirect, turning it into the protocol-relative URL
// //evil.example (Claude and GPT round-15, live-confirmed). The new
// check rejects backslashes and control characters outright, requires
// a single leading slash, and verifies the result by parsing it
// against a fixed same-origin base. The returned value is the parsed
// pathname + search + hash, so dot segments come back normalized.
//
// R15 cycle 2 (Claude N2): dot-segment normalization still produced
// a protocol-relative pathname ('/.//evil.example' and family all
// normalize to '//evil.example' while parsing same-origin). A
// parsed pathname starting with '//' is now rejected; the cases
// below pin the whole family.
//
// The repo has no test runner, so this file is a self-running harness
// in the same style as tests/to-postgres.test.ts: it imports the real
// function from lib/human-auth.ts, prints a per-case PASS/FAIL line
// and a summary, and exits non-zero if any case fails.
//
// How to run (offline, from the repo root, after `npm install`):
//   ./node_modules/.bin/tsc -p tests/tsconfig.json
//   node .test-out/tests/safe-next.test.js

import assert from 'node:assert/strict';
import { safeNext } from '../lib/human-auth.js';

// [input, expected, why]
const cases: Array<[unknown, string, string]> = [
  // Accepted: same-origin paths, returned as parsed (search/hash kept).
  ['/', '/', 'root stays root'],
  ['/muses', '/muses', 'plain path accepted'],
  [
    '/muses/muse_0123456789abcdef/dms/muse_fedcba9876543210',
    '/muses/muse_0123456789abcdef/dms/muse_fedcba9876543210',
    'deep path accepted',
  ],
  ['/login?next=/muses', '/login?next=/muses', 'search kept'],
  ['/muses#section', '/muses#section', 'hash kept'],
  ['/a/./b', '/a/b', 'dot segment normalized, still same-origin'],
  ['/a/../b', '/b', 'dot-dot normalized, still same-origin'],
  ['/a//b', '/a//b', 'double slash mid-path stays same-origin'],
  ['/.hidden/path', '/.hidden/path', 'dotfile segment is not a dot segment'],
  ['/..hidden', '/..hidden', 'dot-dot prefix name is not a dot segment'],
  // Accepted but stays same-origin: an encoded backslash or slash in
  // the path is data, not a separator; the URL parser keeps it
  // encoded and the origin check holds.
  ['/%5cevil.example', '/%5cevil.example', 'encoded backslash stays a path char'],
  ['/%2Fevil.example', '/%2Fevil.example', 'encoded slash stays a path char'],
  ['/foo?next=https://evil.example', '/foo?next=https://evil.example', 'external URL inside the query is data'],
  // Rejected: the round-15 bypass and its family.
  ['/\\evil.example', '/', 'backslash bypass rejected'],
  ['/\\/evil.example', '/', 'slash-backslash bypass rejected'],
  ['\\\\evil.example', '/', 'leading backslashes rejected'],
  ['/foo\\bar', '/', 'backslash anywhere in the path rejected'],
  ['//evil.example', '/', 'protocol-relative rejected'],
  ['///evil.example', '/', 'triple slash rejected'],
  ['//evil.example/path', '/', 'protocol-relative with path rejected'],
  // Rejected: dot-segment normalization to a protocol-relative
  // pathname (Claude N2, reproduced live in cycle 1's re-review:
  // each of these parses same-origin but normalizes to
  // '//evil.example', which a browser follows off-site).
  ['/.//evil.example', '/', 'dot segment then double slash rejected'],
  ['/..//evil.example', '/', 'dot-dot then double slash rejected'],
  ['/%2e//evil.example', '/', 'encoded dot then double slash rejected'],
  ['/a/..//evil.example', '/', 'mid-path dot-dot then double slash rejected'],
  ['/%2e%2e//evil.example', '/', 'encoded dot-dot then double slash rejected'],
  ['/.%2e//evil.example', '/', 'mixed dot then double slash rejected'],
  ['/.//evil.example/path', '/', 'dot segment double slash with path rejected'],
  // Rejected: absolute URLs and schemes.
  ['https://evil.example', '/', 'absolute https URL rejected'],
  ['http://evil.example', '/', 'absolute http URL rejected'],
  ['javascript:alert(1)', '/', 'javascript scheme rejected'],
  ['//evil.example%2fpath', '/', 'protocol-relative with encoded slash rejected'],
  // Rejected: control characters (header-injection / smuggling).
  ['/foo\n/bar', '/', 'newline rejected'],
  ['/foo\r/bar', '/', 'carriage return rejected'],
  ['/foo\tbar', '/', 'tab rejected'],
  ['/foo\x7fbar', '/', 'DEL rejected'],
  // Rejected: not a string, or empty.
  ['', '/', 'empty string falls back to root'],
  [null, '/', 'null falls back to root'],
  [undefined, '/', 'undefined falls back to root'],
  [123, '/', 'number falls back to root'],
  [{}, '/', 'object falls back to root'],
];

async function main(): Promise<void> {
  let passed = 0;
  let failed = 0;
  for (const [input, expected, why] of cases) {
    try {
      assert.strictEqual(safeNext(input), expected);
      passed++;
      console.log(`PASS ${why}: ${JSON.stringify(input)} -> ${JSON.stringify(expected)}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${why}: ${JSON.stringify(input)} -> ${JSON.stringify(safeNext(input))}, expected ${JSON.stringify(expected)}`);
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
