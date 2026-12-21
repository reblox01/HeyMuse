// Unit tests for toPostgres() (lib/db.ts), the `?` -> $1, $2, ... scanner.
// Fix round 4: R4-02 (E-string desync), R4-03 (plain JSONB `?` operator),
// R4-08 (dollar-quote lexical boundary).
//
// The repo has no test runner, so this file is a self-running harness:
// it imports the real toPostgres from lib/db.ts, runs the cases below,
// prints a per-case PASS/FAIL line and a summary, and exits non-zero
// if any case fails.
//
// How to run (offline, from the repo root, after `npm install`):
//   ./node_modules/.bin/tsc -p tests/tsconfig.json
//   node .test-out/tests/to-postgres.test.js
// The committed tests/tsconfig.json compiles lib/db.ts,
// lib/helpers.ts, lib/human-auth.ts and tests/*.ts into
// .test-out/{lib,tests}, using the real @neondatabase/serverless
// from node_modules (the tests never call neon(), they only call
// toPostgres()). It replaces the old /tmp harnesses
// (heymuse-r4-test, heymuse-r7-test), which compiled the same
// file set but lived outside the repo: a stub @neondatabase/
// serverless module and a shims.d.ts for the node: builtins were
// only needed there because node_modules was not present in that
// worktree; a plain `npm install` in the repo provides the real
// driver and @types/node, so neither is needed here.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { BACKFILL_BLOCK_CLEANUP_SQL, BACKFILL_BLOCK_CLEANUP_VICTIMS_SQL, buildPostgresStartupOps, FRIENDSHIP_BACKFILL_SQL, LEGACY_DECLINE_BACKFILL_CANDIDATES_SQL, LEGACY_DECLINE_BLOCK_BACKFILL_SQL, OWNER_INDEX_SQL, REQUEST_STATEMENT_TIMEOUT_SQL, SCHEMA_VERSION, SCHEMA_VERSION_GUARD_SQL, SCHEMA_VERSION_READ_SQL, SCHEMA_VERSION_WRITE_SQL, STARTUP_ADVISORY_LOCK_KEY, STARTUP_ADVISORY_LOCK_SQL, STARTUP_BACKFILL_ADVISORY_LOCK_TIMEOUT_SQL, STARTUP_BACKFILL_STATEMENT_TIMEOUT_SQL, STARTUP_LOCK_TIMEOUT_SQL, toPostgres } from '../lib/db.js';
import {
  DM_SEND_KEY_SQL,
  DM_SEND_MESSAGE_BY_KEY_SQL,
  DM_SEND_MESSAGE_SQL,
  RATE_LIMIT_DELETE_EXPIRED_SQL,
  RATE_LIMIT_DELETE_KEY_SQL,
  RATE_LIMIT_PEEK_SQL,
  RATE_LIMIT_UPSERT_SQL,
} from '../lib/rate-limit.js';
import {
  CLAIM_MUSE_SQL,
  FRIEND_REQUEST_ACCEPT_FRIENDSHIP_SQL,
  FRIEND_REQUEST_ACCEPT_SQL,
  REVOKE_ACTIONABLE_REQUESTS_SQL,
  HUMAN_DM_SEND_SQL,
  INVITE_CLAIM_SQL,
  INVITE_FRIENDSHIP_INSERT_SQL,
  INVITE_REQUEST_RESOLVE_SQL,
  MUSE_LOCK_SQL,
  PAIR_LOCK_INSERT_SQL,
  PAIR_LOCK_TAKE_SQL,
  buildDmSendOps,
  buildFriendRequestAcceptOps,
  buildHumanDmSendOps,
  buildInviteClaimOp,
  profilePatchUpdateSql,
  revokeOps,
  revokeReplacementLanded,
} from '../lib/helpers.js';

const cases: Array<[name: string, input: string, expected: string]> = [
  // R4-02: E-strings. The `?` inside stays; the `?` after is $1.
  ['E-string keeps ? inside', "SELECT E'a?b', ?", "SELECT E'a?b', $1"],
  [
    'E-string backslash-escaped quote',
    "SELECT E'a\\'?b', ?",
    "SELECT E'a\\'?b', $1",
  ],
  [
    'E-string doubled quote',
    "SELECT E'a''?b', ?",
    "SELECT E'a''?b', $1",
  ],
  ['lowercase e-string', "SELECT e'a?b', ?", "SELECT e'a?b', $1"],
  [
    'two E-strings',
    "SELECT E'a?b', E'c?d', ?",
    "SELECT E'a?b', E'c?d', $1",
  ],
  [
    'E-string escaped backslash before ?',
    "SELECT E'\\\\?a', ?",
    "SELECT E'\\\\?a', $1",
  ],
  [
    'E after identifier is not an E-string',
    "SELECT nameE'a?b', ?",
    "SELECT nameE'a?b', $1",
  ],

  // R4-03: plain JSONB `?` operator stays an operator.
  ['JSONB ? operator', "SELECT data ? 'key' FROM t", "SELECT data ? 'key' FROM t"],
  [
    'JSONB ? operator, no space',
    "SELECT data?'key', ?",
    "SELECT data?'key', $1",
  ],
  [
    'JSONB ? operator plus placeholder',
    "SELECT data ? 'k', x FROM t WHERE y = ?",
    "SELECT data ? 'k', x FROM t WHERE y = $1",
  ],
  [
    'JSONB ? operator twice',
    "SELECT data ? 'k' FROM t WHERE data ? 'j'",
    "SELECT data ? 'k' FROM t WHERE data ? 'j'",
  ],
  [
    'JSONB ? with placeholder right operand',
    'SELECT data ? ? FROM t',
    'SELECT data ? $1 FROM t',
  ],
  [
    'JSONB ? inside parens',
    "SELECT (data ? 'k') FROM t",
    "SELECT (data ? 'k') FROM t",
  ],
  [
    'JSONB ? in CASE, placeholders in branches',
    "SELECT CASE WHEN data ? 'k' THEN ? ELSE ? END FROM t",
    "SELECT CASE WHEN data ? 'k' THEN $1 ELSE $2 END FROM t",
  ],
  [
    'JSONB ? then AND placeholder',
    "SELECT data ? 'k' AND x = ?",
    "SELECT data ? 'k' AND x = $1",
  ],

  // ?| and ?& still operators (pre-existing behaviour).
  ['JSONB ?| operator', "SELECT data ?| 'k' FROM t", "SELECT data ?| 'k' FROM t"],
  ['JSONB ?& operator', "SELECT data ?& 'k' FROM t", "SELECT data ?& 'k' FROM t"],

  // Plain strings, quoted identifiers, comments: ? untouched inside.
  ['? inside plain string', "SELECT 'a?b', ?", "SELECT 'a?b', $1"],
  [
    '? inside plain string with doubled quote',
    "SELECT 'it''s ?', ?",
    "SELECT 'it''s ?', $1",
  ],
  [
    '? inside double-quoted identifier',
    'SELECT "we?ird" FROM t WHERE x = ?',
    'SELECT "we?ird" FROM t WHERE x = $1',
  ],
  [
    '? inside line comment',
    'SELECT * FROM t -- comment ?\nWHERE x = ?',
    'SELECT * FROM t -- comment ?\nWHERE x = $1',
  ],
  ['? inside block comment', 'SELECT /* ? */ ?, ?', 'SELECT /* ? */ $1, $2'],

  // Dollar-quoted strings: ? untouched inside.
  ['? inside $$ string', 'SELECT $$a?b$$, ?', 'SELECT $$a?b$$, $1'],
  ['? inside $tag$ string', 'SELECT $tag$?x$tag$, ?', 'SELECT $tag$?x$tag$, $1'],
  [
    '? that looks like an operator inside $$ string',
    'SELECT $body$ ? $body$, ?',
    'SELECT $body$ ? $body$, $1',
  ],

  // R4-08: dollar-quote lexical boundary.
  [
    'identifier with $tag$ inside stays intact',
    'SELECT foo$tag$bar, ?',
    'SELECT foo$tag$bar, $1',
  ],
  [
    'identifier with $tag$ inside, placeholder later',
    'SELECT foo$tag$bar FROM t WHERE x = ?',
    'SELECT foo$tag$bar FROM t WHERE x = $1',
  ],
  [
    'real $tag$ string still protects ? after a foo$tag$bar identifier',
    'SELECT foo$tag$bar, $tag$?x$tag$, ?',
    'SELECT foo$tag$bar, $tag$?x$tag$, $1',
  ],

  // R5 NEW-01: startsValue() must skip SQL comments before the value.
  [
    'JSONB ? operator with block comment before value',
    "SELECT data ? /* c */ 'k' FROM t",
    "SELECT data ? /* c */ 'k' FROM t",
  ],
  [
    'JSONB ? operator with line comment before value',
    "SELECT data ? -- c\n 'k' FROM t",
    "SELECT data ? -- c\n 'k' FROM t",
  ],
  [
    'JSONB ? operator with block comment, no space',
    "SELECT data ?/*c*/'k' FROM t",
    "SELECT data ?/*c*/'k' FROM t",
  ],
  [
    'JSONB ? operator with line comment, no space',
    "SELECT data ?-- c\n'k' FROM t",
    "SELECT data ?-- c\n'k' FROM t",
  ],
  [
    'JSONB ? operator with block comment containing ? before value',
    "SELECT data ? /* ? */ 'k' FROM t",
    "SELECT data ? /* ? */ 'k' FROM t",
  ],

  // R5 NEW-02: a `?` placeholder as left operand of | / & is not ?| / ?&.
  ['placeholder ?|| string', "SELECT ?||'x'", "SELECT $1||'x'"],
  ['placeholder ?|?', 'SELECT ?|?', 'SELECT $1|$2'],
  [
    'placeholder ?|4',
    'SELECT * FROM t WHERE x = ?|4',
    'SELECT * FROM t WHERE x = $1|4',
  ],
  ['placeholder ?&?', 'SELECT ?&?', 'SELECT $1&$2'],
  ['placeholder ?&&?', 'SELECT ?&&?', 'SELECT $1&&$2'],
  [
    'JSONB ?| operator, no space',
    "SELECT data?|'k' FROM t",
    "SELECT data?|'k' FROM t",
  ],
  [
    'JSONB ?& operator, no space',
    "SELECT data?&'k' FROM t",
    "SELECT data?&'k' FROM t",
  ],

  // R5 Unicode dollar-quote edge: a non-ASCII letter before $tag$
  // is still an identifier char, so $tag$ is not a string start.
  [
    'identifier with accented letter before $tag$ stays intact',
    'SELECT café$tag$bar, ?',
    'SELECT café$tag$bar, $1',
  ],
  [
    'dollar-quote tag with accented letter still protects ?',
    'SELECT $café$?x$café$, ?',
    'SELECT $café$?x$café$, $1',
  ],
  [
    'JSONB ? operator with Unicode identifier operand',
    'SELECT data ? éclair FROM t',
    'SELECT data ? éclair FROM t',
  ],

  // R5 startsValue '-' / '+' operand: unary sign before a number is a value.
  [
    'JSONB ? operator with -1 operand',
    'SELECT data ? -1 FROM t',
    'SELECT data ? -1 FROM t',
  ],
  [
    'JSONB ? operator with +1 operand',
    'SELECT data ? +1 FROM t',
    'SELECT data ? +1 FROM t',
  ],
  [
    'JSONB ? operator with -1, no space',
    'SELECT data ?-1 FROM t',
    'SELECT data ?-1 FROM t',
  ],
  [
    'JSONB ? operator with block comment then -1',
    'SELECT data ? /* c */ -1 FROM t',
    'SELECT data ? /* c */ -1 FROM t',
  ],

  // R6 NEW-R6-01: the main-loop block-comment copy must be
  // nested-aware, like startsValue() already is. A `?` in the tail
  // of a nested comment (after the first */) is comment text, not a
  // placeholder; pre-fix it leaked out and was numbered.
  [
    'nested block comment with ? in tail is not a placeholder',
    'SELECT /* outer ? /* inner */ still ? here */ ?, ?',
    'SELECT /* outer ? /* inner */ still ? here */ $1, $2',
  ],
  [
    'nested block comment, ? alone in leaked tail',
    'SELECT /* outer /* inner */ ? */ ?, ?',
    'SELECT /* outer /* inner */ ? */ $1, $2',
  ],
  [
    'three-level nested block comment',
    'SELECT /* a /* b /* c ? */ d ? */ e ? */ ?, ?',
    'SELECT /* a /* b /* c ? */ d ? */ e ? */ $1, $2',
  ],
  [
    'unterminated nested block comment copies to end, no hang',
    'SELECT /* outer /* inner ?, ?',
    'SELECT /* outer /* inner ?, ?',
  ],

  // R6 NEW-R6-02: AND / OR / WHERE can never start a value, so a `?`
  // followed by one of them is a placeholder, not the JSONB `?`
  // operator. Identifiers that merely start with those letters
  // (ANDROID, ORANGE, WHEREABOUTS) are still value starts.
  [
    '? before AND is a placeholder',
    'SELECT * FROM t WHERE x ? AND y = ?',
    'SELECT * FROM t WHERE x $1 AND y = $2',
  ],
  [
    '? before OR is a placeholder, operator after OR kept',
    "SELECT * FROM t WHERE a = ? OR b ? 'k'",
    "SELECT * FROM t WHERE a = $1 OR b ? 'k'",
  ],
  [
    '? before WHERE is a placeholder',
    'SELECT data ? WHERE x = ?',
    'SELECT data $1 WHERE x = $2',
  ],
  [
    '? before lowercase and is a placeholder',
    'SELECT * FROM t WHERE x ? and y = ?',
    'SELECT * FROM t WHERE x $1 and y = $2',
  ],
  [
    '? before AND after a block comment is a placeholder',
    'SELECT * FROM t WHERE x ? /* c */ AND y = ?',
    'SELECT * FROM t WHERE x $1 /* c */ AND y = $2',
  ],
  [
    '? before ANDROID is still the operator',
    'SELECT data ? ANDROID FROM t',
    'SELECT data ? ANDROID FROM t',
  ],
  [
    '? before ORANGE is still the operator',
    'SELECT data ? ORANGE FROM t',
    'SELECT data ? ORANGE FROM t',
  ],
  [
    '? before WHEREABOUTS is still the operator',
    'SELECT data ? WHEREABOUTS FROM t',
    'SELECT data ? WHEREABOUTS FROM t',
  ],

  // R7-A: the same rule extends to FROM, GROUP, ORDER, LIMIT,
  // HAVING, UNION, ON, JOIN, NOT, IS and LIKE: none of them can
  // start a value, so a `?` before one is a placeholder. The
  // whole-word match still applies (FROMAGE, GROUPED, ... stay
  // value starts).
  [
    '? before FROM is a placeholder',
    'SELECT data ? FROM t WHERE x = ?',
    'SELECT data $1 FROM t WHERE x = $2',
  ],
  [
    '? before GROUP is a placeholder',
    'SELECT * FROM t WHERE x ? GROUP BY y',
    'SELECT * FROM t WHERE x $1 GROUP BY y',
  ],
  [
    '? before ORDER is a placeholder',
    'SELECT * FROM t WHERE x ? ORDER BY y',
    'SELECT * FROM t WHERE x $1 ORDER BY y',
  ],
  [
    '? before LIMIT is a placeholder',
    'SELECT * FROM t WHERE x ? LIMIT 1',
    'SELECT * FROM t WHERE x $1 LIMIT 1',
  ],
  [
    '? before HAVING is a placeholder',
    'SELECT * FROM t WHERE x ? HAVING COUNT(*) > 0',
    'SELECT * FROM t WHERE x $1 HAVING COUNT(*) > 0',
  ],
  [
    '? before UNION is a placeholder',
    'SELECT * FROM t WHERE x ? UNION SELECT * FROM u',
    'SELECT * FROM t WHERE x $1 UNION SELECT * FROM u',
  ],
  [
    '? before ON is a placeholder',
    'SELECT * FROM t WHERE x ? ON y = z',
    'SELECT * FROM t WHERE x $1 ON y = z',
  ],
  [
    '? before JOIN is a placeholder',
    'SELECT * FROM t WHERE x ? JOIN u ON y = z',
    'SELECT * FROM t WHERE x $1 JOIN u ON y = z',
  ],
  [
    '? before NOT is a placeholder',
    'SELECT * FROM t WHERE x ? NOT y',
    'SELECT * FROM t WHERE x $1 NOT y',
  ],
  [
    '? before IS is a placeholder',
    'SELECT * FROM t WHERE x ? IS NULL',
    'SELECT * FROM t WHERE x $1 IS NULL',
  ],
  [
    "? before LIKE is a placeholder",
    "SELECT * FROM t WHERE x ? LIKE 'a%'",
    "SELECT * FROM t WHERE x $1 LIKE 'a%'",
  ],
  [
    '? before lowercase from is a placeholder',
    'SELECT * FROM t WHERE x ? from y',
    'SELECT * FROM t WHERE x $1 from y',
  ],
  [
    '? before FROMAGE is still the operator',
    'SELECT data ? FROMAGE FROM t',
    'SELECT data ? FROMAGE FROM t',
  ],
  [
    '? before GROUPED is still the operator',
    'SELECT data ? GROUPED FROM t',
    'SELECT data ? GROUPED FROM t',
  ],
  [
    '? before ORDERLY is still the operator',
    'SELECT data ? ORDERLY FROM t',
    'SELECT data ? ORDERLY FROM t',
  ],
  [
    '? before UNIONIZE is still the operator',
    'SELECT data ? UNIONIZE FROM t',
    'SELECT data ? UNIONIZE FROM t',
  ],
  [
    '? before ONWARD is still the operator',
    'SELECT data ? ONWARD FROM t',
    'SELECT data ? ONWARD FROM t',
  ],
  [
    '? before LIKELY is still the operator',
    'SELECT data ? LIKELY FROM t',
    'SELECT data ? LIKELY FROM t',
  ],

  // R8-A: the same rule extends to ILIKE, EXCEPT, INTERSECT,
  // OFFSET, LEFT, AS, IN, RETURNING, ASC, DESC, THEN, WHEN, ELSE
  // and END: none of them can be the operand of the JSONB `?`
  // operator, so a `?` before one is a placeholder. The whole-word
  // match still applies (ILIKELY, OFFSETX, LEFTY, ... stay
  // value starts).
  [
    '? before ILIKE is a placeholder',
    "SELECT * FROM t WHERE x ? ILIKE 'a%'",
    "SELECT * FROM t WHERE x $1 ILIKE 'a%'",
  ],
  [
    '? before EXCEPT is a placeholder',
    'SELECT * FROM t WHERE x ? EXCEPT SELECT * FROM u',
    'SELECT * FROM t WHERE x $1 EXCEPT SELECT * FROM u',
  ],
  [
    '? before INTERSECT is a placeholder',
    'SELECT * FROM t WHERE x ? INTERSECT SELECT * FROM u',
    'SELECT * FROM t WHERE x $1 INTERSECT SELECT * FROM u',
  ],
  [
    '? before OFFSET is a placeholder',
    'SELECT * FROM t WHERE x ? OFFSET 1',
    'SELECT * FROM t WHERE x $1 OFFSET 1',
  ],
  [
    '? before LEFT is a placeholder',
    'SELECT * FROM t WHERE x ? LEFT JOIN u ON y = z',
    'SELECT * FROM t WHERE x $1 LEFT JOIN u ON y = z',
  ],
  [
    '? before AS is a placeholder',
    'SELECT x ? AS y FROM t',
    'SELECT x $1 AS y FROM t',
  ],
  [
    '? before IN is a placeholder',
    'SELECT * FROM t WHERE x ? IN (1, 2)',
    'SELECT * FROM t WHERE x $1 IN (1, 2)',
  ],
  [
    '? before RETURNING is a placeholder',
    'DELETE FROM t WHERE x ? RETURNING id',
    'DELETE FROM t WHERE x $1 RETURNING id',
  ],
  [
    '? before ASC is a placeholder (ORDER BY sort key)',
    'SELECT * FROM t ORDER BY ? ASC',
    'SELECT * FROM t ORDER BY $1 ASC',
  ],
  [
    '? before DESC is a placeholder (ORDER BY sort key)',
    'SELECT * FROM t ORDER BY ? DESC',
    'SELECT * FROM t ORDER BY $1 DESC',
  ],
  [
    '? before THEN is a placeholder (CASE condition)',
    'SELECT CASE WHEN x ? THEN ? ELSE ? END FROM t',
    'SELECT CASE WHEN x $1 THEN $2 ELSE $3 END FROM t',
  ],
  [
    '? before WHEN is a placeholder (second CASE branch)',
    'SELECT CASE WHEN x THEN ? WHEN y ? THEN ? END FROM t',
    'SELECT CASE WHEN x THEN $1 WHEN y $2 THEN $3 END FROM t',
  ],
  [
    '? before ELSE is a placeholder (CASE condition)',
    'SELECT CASE WHEN x ? ELSE ? END FROM t',
    'SELECT CASE WHEN x $1 ELSE $2 END FROM t',
  ],
  [
    '? before END is a placeholder (CASE condition)',
    'SELECT CASE WHEN x ? END FROM t',
    'SELECT CASE WHEN x $1 END FROM t',
  ],
  [
    '? before ILIKELY is still the operator',
    'SELECT data ? ILIKELY FROM t',
    'SELECT data ? ILIKELY FROM t',
  ],
  [
    '? before EXCEPTIONAL is still the operator',
    'SELECT data ? EXCEPTIONAL FROM t',
    'SELECT data ? EXCEPTIONAL FROM t',
  ],
  [
    '? before INTERSECTING is still the operator',
    'SELECT data ? INTERSECTING FROM t',
    'SELECT data ? INTERSECTING FROM t',
  ],
  [
    '? before OFFSETX is still the operator',
    'SELECT data ? OFFSETX FROM t',
    'SELECT data ? OFFSETX FROM t',
  ],
  [
    '? before LEFTY is still the operator',
    'SELECT data ? LEFTY FROM t',
    'SELECT data ? LEFTY FROM t',
  ],
  [
    '? before ASX is still the operator',
    'SELECT data ? ASX FROM t',
    'SELECT data ? ASX FROM t',
  ],
  [
    '? before INSIDE is still the operator',
    'SELECT data ? INSIDE FROM t',
    'SELECT data ? INSIDE FROM t',
  ],
  [
    '? before RETURNINGX is still the operator',
    'SELECT data ? RETURNINGX FROM t',
    'SELECT data ? RETURNINGX FROM t',
  ],
  [
    '? before ASCENDING is still the operator',
    'SELECT data ? ASCENDING FROM t',
    'SELECT data ? ASCENDING FROM t',
  ],
  [
    '? before DESCENDING is still the operator',
    'SELECT data ? DESCENDING FROM t',
    'SELECT data ? DESCENDING FROM t',
  ],
  [
    '? before THENX is still the operator',
    'SELECT data ? THENX FROM t',
    'SELECT data ? THENX FROM t',
  ],
  [
    '? before WHENEVER is still the operator',
    'SELECT data ? WHENEVER FROM t',
    'SELECT data ? WHENEVER FROM t',
  ],
  [
    '? before ELSEWHERE is still the operator',
    'SELECT data ? ELSEWHERE FROM t',
    'SELECT data ? ELSEWHERE FROM t',
  ],
  [
    '? before ENDING is still the operator',
    'SELECT data ? ENDING FROM t',
    'SELECT data ? ENDING FROM t',
  ],

  // R10 NEW-B3: the same rule extends to NULLS, FIRST, LAST,
  // COLLATE, USING and ROWS: none of them can be the operand of
  // the JSONB `?` operator, so a `?` before one is a placeholder.
  // The whole-word match still applies (NULLSX, FIRSTLY,
  // LASTING, COLLATED, USINGX, ROWSOME stay value starts).
  // FIRST is also in VALUE_KEYWORDS, so a `?` after it (the
  // FETCH FIRST row count) is a placeholder too.
  [
    '? before NULLS is a placeholder (ORDER BY sort key)',
    'SELECT * FROM t ORDER BY ? NULLS FIRST',
    'SELECT * FROM t ORDER BY $1 NULLS FIRST',
  ],
  [
    '? before LAST is a placeholder (ORDER BY sort key)',
    'SELECT * FROM t ORDER BY ? NULLS LAST',
    'SELECT * FROM t ORDER BY $1 NULLS LAST',
  ],
  [
    '? before FIRST is a placeholder',
    'SELECT * FROM t WHERE x ? FIRST',
    'SELECT * FROM t WHERE x $1 FIRST',
  ],
  [
    '? before COLLATE is a placeholder (ORDER BY sort key)',
    'SELECT * FROM t ORDER BY ? COLLATE "C"',
    'SELECT * FROM t ORDER BY $1 COLLATE "C"',
  ],
  [
    '? before USING is a placeholder',
    'SELECT * FROM t WHERE x ? USING y',
    'SELECT * FROM t WHERE x $1 USING y',
  ],
  [
    '? before ROWS is a placeholder',
    'SELECT * FROM t WHERE x ? ROWS',
    'SELECT * FROM t WHERE x $1 ROWS',
  ],
  [
    '? after FIRST is a placeholder (FETCH FIRST row count)',
    'SELECT * FROM t FETCH FIRST ? ROWS ONLY',
    'SELECT * FROM t FETCH FIRST $1 ROWS ONLY',
  ],
  [
    '? after FIRST before a bracket is a placeholder',
    'SELECT * FROM t FETCH FIRST (?) ROWS ONLY',
    'SELECT * FROM t FETCH FIRST ($1) ROWS ONLY',
  ],
  [
    '? before lowercase nulls is a placeholder',
    'SELECT * FROM t ORDER BY ? nulls first',
    'SELECT * FROM t ORDER BY $1 nulls first',
  ],
  [
    '? before NULLSX is still the operator',
    'SELECT data ? NULLSX FROM t',
    'SELECT data ? NULLSX FROM t',
  ],
  [
    '? before FIRSTLY is still the operator',
    'SELECT data ? FIRSTLY FROM t',
    'SELECT data ? FIRSTLY FROM t',
  ],
  [
    '? before LASTING is still the operator',
    'SELECT data ? LASTING FROM t',
    'SELECT data ? LASTING FROM t',
  ],
  [
    '? before COLLATED is still the operator',
    'SELECT data ? COLLATED FROM t',
    'SELECT data ? COLLATED FROM t',
  ],
  [
    '? before USINGX is still the operator',
    'SELECT data ? USINGX FROM t',
    'SELECT data ? USINGX FROM t',
  ],
  [
    '? before ROWSOME is still the operator',
    'SELECT data ? ROWSOME FROM t',
    'SELECT data ? ROWSOME FROM t',
  ],

  // R11-C1: window-frame units RANGE and GROUPS (siblings of ROWS):
  // the first `?` in OVER (ORDER BY ? RANGE|GROUPS BETWEEN ...) was
  // left untranslated, shifting every later $n (the BETWEEN `?`
  // became $1 instead of $2). The whole-word rule still applies
  // (RANGEX, GROUPSOME stay value starts).
  [
    'OVER ORDER BY ? RANGE BETWEEN ? PRECEDING AND ? FOLLOWING',
    'SELECT rank() OVER (ORDER BY ? RANGE BETWEEN ? PRECEDING AND ? FOLLOWING) FROM t',
    'SELECT rank() OVER (ORDER BY $1 RANGE BETWEEN $2 PRECEDING AND $3 FOLLOWING) FROM t',
  ],
  [
    'OVER ORDER BY ? GROUPS BETWEEN ? PRECEDING AND CURRENT ROW',
    'SELECT rank() OVER (ORDER BY ? GROUPS BETWEEN ? PRECEDING AND CURRENT ROW) FROM t',
    'SELECT rank() OVER (ORDER BY $1 GROUPS BETWEEN $2 PRECEDING AND CURRENT ROW) FROM t',
  ],
  [
    '? before RANGE is a placeholder',
    'SELECT * FROM t WHERE x ? RANGE',
    'SELECT * FROM t WHERE x $1 RANGE',
  ],
  [
    '? before GROUPS is a placeholder',
    'SELECT * FROM t WHERE x ? GROUPS',
    'SELECT * FROM t WHERE x $1 GROUPS',
  ],
  [
    '? before RANGEX is still the operator',
    'SELECT data ? RANGEX FROM t',
    'SELECT data ? RANGEX FROM t',
  ],
  [
    '? before GROUPSOME is still the operator',
    'SELECT data ? GROUPSOME FROM t',
    'SELECT data ? GROUPSOME FROM t',
  ],

  // R11-C2: FETCH NEXT ? ROW ONLY. NEXT is now in VALUE_KEYWORDS
  // (next to FIRST) and ROW is in the startsValue blocklist (next
  // to ROWS); FETCH is also in the blocklist, for a placeholder
  // sort key directly before FETCH FIRST/NEXT. The whole-word
  // rule still applies (ROWDY, NEXTLY, FETCHY stay value starts).
  [
    '? after NEXT is a placeholder (FETCH NEXT row count)',
    'SELECT * FROM t FETCH NEXT ? ROW ONLY',
    'SELECT * FROM t FETCH NEXT $1 ROW ONLY',
  ],
  [
    '? after NEXT before ROWS is a placeholder',
    'SELECT * FROM t FETCH NEXT ? ROWS ONLY',
    'SELECT * FROM t FETCH NEXT $1 ROWS ONLY',
  ],
  [
    '? after FIRST before ROW is a placeholder',
    'SELECT * FROM t FETCH FIRST ? ROW ONLY',
    'SELECT * FROM t FETCH FIRST $1 ROW ONLY',
  ],
  [
    '? before ROW is a placeholder',
    'SELECT * FROM t WHERE x ? ROW',
    'SELECT * FROM t WHERE x $1 ROW',
  ],
  [
    '? before NEXT is a placeholder',
    'SELECT * FROM t WHERE x ? NEXT',
    'SELECT * FROM t WHERE x $1 NEXT',
  ],
  [
    '? before FETCH is a placeholder (ORDER BY sort key)',
    'SELECT * FROM t ORDER BY ? FETCH FIRST 5 ROWS ONLY',
    'SELECT * FROM t ORDER BY $1 FETCH FIRST 5 ROWS ONLY',
  ],
  [
    '? before ROWDY is still the operator',
    'SELECT data ? ROWDY FROM t',
    'SELECT data ? ROWDY FROM t',
  ],
  [
    '? before NEXTLY is still the operator',
    'SELECT data ? NEXTLY FROM t',
    'SELECT data ? NEXTLY FROM t',
  ],
  [
    '? before FETCHY is still the operator',
    'SELECT data ? FETCHY FROM t',
    'SELECT data ? FETCHY FROM t',
  ],

  // R11-C3: SIMILAR TO ? ESCAPE '!'. TO is now in VALUE_KEYWORDS
  // and ESCAPE and SIMILAR are in the startsValue blocklist
  // (SIMILAR for a placeholder as the left operand of SIMILAR TO).
  // The whole-word rule still applies (SIMILARLY, ESCAPED stay
  // value starts).
  [
    'SIMILAR TO ? ESCAPE placeholder translates',
    "SELECT * FROM t WHERE x SIMILAR TO ? ESCAPE '!'",
    "SELECT * FROM t WHERE x SIMILAR TO $1 ESCAPE '!'",
  ],
  [
    '? before ESCAPE is a placeholder',
    "SELECT * FROM t WHERE x ? ESCAPE '!'",
    "SELECT * FROM t WHERE x $1 ESCAPE '!'",
  ],
  [
    '? before SIMILAR is a placeholder',
    "SELECT * FROM t WHERE x ? SIMILAR TO 'a%'",
    "SELECT * FROM t WHERE x $1 SIMILAR TO 'a%'",
  ],
  [
    '? after TO is a placeholder',
    'SELECT * FROM t WHERE x SIMILAR TO ?',
    'SELECT * FROM t WHERE x SIMILAR TO $1',
  ],
  [
    'SIMILAR TO ? ESCAPE ? (two placeholders)',
    "SELECT * FROM t WHERE x SIMILAR TO ? ESCAPE ?",
    "SELECT * FROM t WHERE x SIMILAR TO $1 ESCAPE $2",
  ],
  [
    '? before SIMILARLY is still the operator',
    'SELECT data ? SIMILARLY FROM t',
    'SELECT data ? SIMILARLY FROM t',
  ],
  [
    '? before ESCAPED is still the operator',
    'SELECT data ? ESCAPED FROM t',
    'SELECT data ? ESCAPED FROM t',
  ],

  // R11-C4: INTERVAL ? SECOND / ? DAY. The interval units YEAR,
  // MONTH, DAY, HOUR, MINUTE, SECOND are in the startsValue
  // blocklist, so the `?` in the interval literal is a
  // placeholder. R12: INTERVAL itself is NOT in VALUE_KEYWORDS
  // any more (see R12-C1 below): a column named `interval` kept
  // mistranslating, and the unit blocklist already covers the
  // literal. Scoped out (see lib/db.ts): WEEK, MILLISECOND,
  // MICROSECOND are not Postgres interval qualifiers after
  // INTERVAL. The whole-word rule still applies (YEARLY, DAILY
  // stay value starts).
  //
  // R13 (INTERVAL trade-off, Claude round-12): the uncovered
  // shapes are scoped, not fixed. (a) The unit lookahead DOES
  // skip whitespace (including newlines) and both comment styles
  // (lib/db.ts startsValue), now covered by tests below. A string
  // after the comment still makes `?` the operator
  // (`INTERVAL ? /* c */ 'k'` stays untranslated): the comment
  // is skipped, the quote is the operator's operand, not a
  // placeholder value. (b)
  // Plural units (DAYS, HOURS, MINUTES, SECONDS, MONTHS, YEARS)
  // and WEEK are NOT Postgres interval qualifiers: gram.y
  // opt_interval lists only the six singular forms, and a word
  // after an interval value that is not a Postgres field parses
  // as an alias (DataFusion sqlparser-rs
  // PostgreSqlDialect::is_interval_qualifier matches only
  // YEAR|MONTH|DAY|HOUR|MINUTE|SECOND). So `INTERVAL ? DAYS`
  // reads as the JSONB `?` operator and correctly stays
  // untranslated; the R11 "MONTHS are NOT units" note was
  // right. (c) A cast, `INTERVAL ?::interval`, translates: the
  // `:` is not a value start, so `?` is a placeholder. R13
  // called the result `$1::interval` "the correct parameterized
  // form", but the tested output was `INTERVAL $1::interval`,
  // which keeps the INTERVAL keyword and is the same invalid
  // shape as (d) (R13-NEW-6). R14 fixes it: the translator now
  // drops the keyword and emits `$1::interval` for the cast AND
  // the unit forms (see readIntervalPlaceholder in lib/db.ts).
  // (d) VALIDITY: `INTERVAL $1 DAY` is NOT valid Postgres.
  // Postgres rejects it with 42601 syntax error at or near
  // "$1" (the `INTERVAL something` syntax is only legal when
  // something is a bare string literal; Tom Lane, pgsql
  // 2005-11-07). So the R11-C4 translation above produces SQL
  // the server rejects. No app query uses INTERVAL, so there is
  // no live impact; the correct parameterized form is
  // `$1::interval`, which R14 now emits. One shape has no valid
  // parameterized form and is left as-is: `INTERVAL ? DAY TO ?
  // SECOND` carries TWO placeholders for one interval, and no
  // `$n::interval` rendering exists for it, so it still
  // translates to `INTERVAL $1 DAY TO $2 SECOND`. No Neon
  // database was provisioned to re-prove this: the grammar
  // evidence plus the verbatim 42601 for the exact shape
  // `interval $1 day` settles it.
  [
    'INTERVAL ? SECOND translates',
    'SELECT INTERVAL ? SECOND FROM t',
    'SELECT $1::interval FROM t',
  ],
  [
    'INTERVAL ? DAY translates',
    'SELECT INTERVAL ? DAY FROM t',
    'SELECT $1::interval FROM t',
  ],
  [
    'INTERVAL ? YEAR TO MONTH translates',
    'SELECT INTERVAL ? YEAR TO MONTH FROM t',
    'SELECT $1::interval FROM t',
  ],
  [
    'INTERVAL ? DAY TO ? SECOND translates both (no valid $n::interval form: two placeholders, one interval)',
    'SELECT INTERVAL ? DAY TO ? SECOND FROM t',
    'SELECT INTERVAL $1 DAY TO $2 SECOND FROM t',
  ],
  [
    '? before YEAR is a placeholder',
    'SELECT * FROM t WHERE x ? YEAR',
    'SELECT * FROM t WHERE x $1 YEAR',
  ],
  [
    '? before MONTH is a placeholder',
    'SELECT * FROM t WHERE x ? MONTH',
    'SELECT * FROM t WHERE x $1 MONTH',
  ],
  [
    '? before DAY is a placeholder',
    'SELECT * FROM t WHERE x ? DAY',
    'SELECT * FROM t WHERE x $1 DAY',
  ],
  [
    '? before HOUR is a placeholder',
    'SELECT * FROM t WHERE x ? HOUR',
    'SELECT * FROM t WHERE x $1 HOUR',
  ],
  [
    '? before MINUTE is a placeholder',
    'SELECT * FROM t WHERE x ? MINUTE',
    'SELECT * FROM t WHERE x $1 MINUTE',
  ],
  [
    '? before SECOND is a placeholder',
    'SELECT * FROM t WHERE x ? SECOND',
    'SELECT * FROM t WHERE x $1 SECOND',
  ],
  [
    '? before YEARLY is still the operator',
    'SELECT data ? YEARLY FROM t',
    'SELECT data ? YEARLY FROM t',
  ],
  [
    '? before DAILY is still the operator',
    'SELECT data ? DAILY FROM t',
    'SELECT data ? DAILY FROM t',
  ],

  // R13 item 6: the INTERVAL lookahead skips newlines and both
  // comment styles, so the unit still reads as a unit; plural
  // units and WEEK are not Postgres qualifiers, so the `?` stays
  // the JSONB operator there. R14 (R13-NEW-6): the cast and the
  // unit forms now emit `$1::interval` (keyword dropped), and the
  // comments between the tokens are consumed with the span.
  [
    'INTERVAL ? newline DAY translates',
    'SELECT INTERVAL ?\nDAY FROM t',
    'SELECT $1::interval FROM t',
  ],
  [
    'INTERVAL ? line comment DAY translates',
    'SELECT INTERVAL ? -- unit\nDAY FROM t',
    'SELECT $1::interval FROM t',
  ],
  [
    'INTERVAL ? block comment DAY translates',
    'SELECT INTERVAL ? /* unit */ DAY FROM t',
    'SELECT $1::interval FROM t',
  ],
  [
    'INTERVAL ? DAYS stays the operator (DAYS is not a qualifier)',
    'SELECT INTERVAL ? DAYS FROM t',
    'SELECT INTERVAL ? DAYS FROM t',
  ],
  [
    'INTERVAL ? HOURS stays the operator (HOURS is not a qualifier)',
    'SELECT INTERVAL ? HOURS FROM t',
    'SELECT INTERVAL ? HOURS FROM t',
  ],
  [
    'INTERVAL ? MONTHS stays the operator (MONTHS is not a qualifier)',
    'SELECT INTERVAL ? MONTHS FROM t',
    'SELECT INTERVAL ? MONTHS FROM t',
  ],
  [
    'INTERVAL ? YEARS stays the operator (YEARS is not a qualifier)',
    'SELECT INTERVAL ? YEARS FROM t',
    'SELECT INTERVAL ? YEARS FROM t',
  ],
  [
    'INTERVAL ? WEEK stays the operator (WEEK is not a qualifier)',
    'SELECT INTERVAL ? WEEK FROM t',
    'SELECT INTERVAL ? WEEK FROM t',
  ],
  [
    'INTERVAL ? block comment string stays the operator (comment skipped, quote is the operator operand)',
    "SELECT INTERVAL ? /* c */ 'k' FROM t",
    "SELECT INTERVAL ? /* c */ 'k' FROM t",
  ],
  [
    'INTERVAL ? cast translates to $1::interval (keyword dropped)',
    'SELECT INTERVAL ?::interval FROM t',
    'SELECT $1::interval FROM t',
  ],
  [
    'INTERVAL ? cast with spaces translates to $1::interval',
    'SELECT INTERVAL ? :: interval FROM t',
    'SELECT $1::interval FROM t',
  ],
  [
    'INTERVAL ? plus 1 is not an interval literal (stays the operator)',
    'SELECT INTERVAL ? + 1 FROM t',
    'SELECT INTERVAL ? + 1 FROM t',
  ],
  [
    'column named interval keeps the operator',
    'SELECT interval ? \'k\' FROM t',
    'SELECT interval ? \'k\' FROM t',
  ],
  [
    'second placeholder after an interval placeholder keeps numbering',
    'SELECT INTERVAL ? DAY, ? FROM t',
    'SELECT $1::interval, $2 FROM t',
  ],

  // R11-C5 (FIX, not a documented side effect): FIRST and NEXT only
  // introduce a value after FETCH, so a column literally named
  // `first` or `next` keeps the JSONB `?` operator. R10 put FIRST
  // in VALUE_KEYWORDS unconditionally, which mistranslated
  // `first ? 'k'` to `first $1 'k'` on Neon. The FETCH FIRST/NEXT
  // shapes still translate, including with a comment between FETCH
  // and FIRST (comments do not reset the previous-word tracking).
  [
    "column first ? 'k' stays the operator",
    "SELECT first ? 'k' FROM t",
    "SELECT first ? 'k' FROM t",
  ],
  [
    "column next ? 'k' stays the operator",
    "SELECT next ? 'k' FROM t",
    "SELECT next ? 'k' FROM t",
  ],
  [
    "column first ? 'k', lowercase, stays the operator",
    "select first ? 'k' from t",
    "select first ? 'k' from t",
  ],
  [
    "column first after = keeps the operator",
    "SELECT * FROM t WHERE x = first ? 'k'",
    "SELECT * FROM t WHERE x = first ? 'k'",
  ],
  [
    'FETCH /* comment */ FIRST still counts as FETCH FIRST',
    'SELECT * FROM t FETCH /* c */ FIRST ? ROWS ONLY',
    'SELECT * FROM t FETCH /* c */ FIRST $1 ROWS ONLY',
  ],

  // R12-C1 (RedMuse C-NEW-1, FIX, not a documented side effect):
  // INTERVAL only introduces a value as the interval-literal
  // keyword, so a column literally named `interval` keeps the
  // JSONB `?` operator, like FIRST/NEXT in R11-C5. R11-C4 put
  // INTERVAL in VALUE_KEYWORDS, which mistranslated
  // `interval ? 'k'` to `interval $1 'k'` on Neon. The fix is
  // to drop INTERVAL from VALUE_KEYWORDS entirely: the
  // interval-literal `?` is still a placeholder because the unit
  // keyword after it is in the startsValue blocklist, so the
  // R11-C4 cases above still translate. No prevWord guard is
  // needed (unlike FIRST/NEXT): the unit blocklist already
  // distinguishes the literal from the column.
  [
    "column interval ? 'k' stays the operator",
    "SELECT interval ? 'k' FROM t",
    "SELECT interval ? 'k' FROM t",
  ],
  [
    "column interval ? 'k', lowercase, stays the operator",
    "select interval ? 'k' from t",
    "select interval ? 'k' from t",
  ],
  [
    "column interval after = keeps the operator",
    "SELECT * FROM t WHERE x = interval ? 'k'",
    "SELECT * FROM t WHERE x = interval ? 'k'",
  ],
  [
    "column interval ? 'k' with a second placeholder still translates the second",
    "SELECT interval ? 'k', ? FROM t",
    "SELECT interval ? 'k', $1 FROM t",
  ],
  [
    'interval literal and interval column in one query',
    "SELECT INTERVAL ? DAY, interval ? 'k' FROM t",
    "SELECT $1::interval, interval ? 'k' FROM t",
  ],

  // Regression: ordinary placeholders translate in order.
  ['SELECT ? is $1', 'SELECT ? FROM t', 'SELECT $1 FROM t'],
  [
    'two placeholders in order',
    'SELECT * FROM t WHERE a = ? AND b = ?',
    'SELECT * FROM t WHERE a = $1 AND b = $2',
  ],
  [
    'INSERT VALUES placeholders',
    'INSERT INTO t (a, b) VALUES (?, ?)',
    'INSERT INTO t (a, b) VALUES ($1, $2)',
  ],
  [
    'IN list placeholders',
    'SELECT * FROM t WHERE x IN (?, ?, ?)',
    'SELECT * FROM t WHERE x IN ($1, $2, $3)',
  ],
  ['placeholder with cast', 'SELECT ?::text', 'SELECT $1::text'],
  [
    'literal $1 in input is data, not counted, so ? becomes $1',
    'SELECT $1, ?',
    'SELECT $1, $1',
  ],
  [
    'real app query shape',
    'SELECT 1 AS one FROM friendships WHERE muse_a = ? AND muse_b = ? LIMIT 1',
    'SELECT 1 AS one FROM friendships WHERE muse_a = $1 AND muse_b = $2 LIMIT 1',
  ],

  // Round 15 (R10-D): the rate-limit store's SQL, fed as the exact
  // statements from lib/rate-limit.ts so the test can never drift
  // from the implementation. The upsert is the risky shape: its `?`
  // placeholders sit inside CASE/WHEN/THEN and after <= / <, where a
  // misjudged `?` would shift every later $n and bind params to the
  // wrong placeholders on Neon (SQLite never sees the translation).
  [
    'rate-limit upsert translates its five placeholders in order',
    RATE_LIMIT_UPSERT_SQL,
    `INSERT INTO rate_limit_buckets (bucket_key, count, reset_at)
   VALUES ($1, 1, $2)
   ON CONFLICT (bucket_key) DO UPDATE SET
     count = CASE
       WHEN rate_limit_buckets.reset_at <= $3 THEN 1
       ELSE rate_limit_buckets.count + 1
     END,
     reset_at = CASE
       WHEN rate_limit_buckets.reset_at <= $4 THEN $5
       ELSE rate_limit_buckets.reset_at
     END
   RETURNING count, reset_at`,
  ],
  [
    'rate-limit peek select',
    RATE_LIMIT_PEEK_SQL,
    'SELECT count, reset_at FROM rate_limit_buckets WHERE bucket_key = $1',
  ],
  // R15: the DM-send statements. The risky shapes: placeholders
  // inside a SELECT list (after SELECT, after commas) and after <=
  // in the WHERE. A misjudged `?` anywhere would shift every later
  // $n and bind params to the wrong placeholders on Neon. (An
  // earlier form batched the send as a data-modifying CTE, WITH rl
  // AS (INSERT ...); PostgreSQL accepts it, SQLite rejects it with
  // a syntax error, so the CTE form cannot be the portable one and
  // the transaction form below replaced it.)
  // Cycle 13 NF-2: the inserts also gate on the authenticated
  // key hash and the friendship; the by-key insert also pins
  // the key row to this message id.
  [
    'dm-send message insert gated on bucket, key hash, friendship translates in order',
    DM_SEND_MESSAGE_SQL,
    `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
SELECT $1, $2, $3, 0, NULL, $4, $5 FROM rate_limit_buckets WHERE bucket_key = $6 AND count <= $7
AND EXISTS (SELECT 1 FROM muses WHERE id = $8 AND api_key_hash = $9)
AND EXISTS (SELECT 1 FROM friendships WHERE muse_a = $10 AND muse_b = $11)`,
  ],
  [
    'dm-send key insert gated on bucket, key hash, friendship translates in order',
    DM_SEND_KEY_SQL,
    `INSERT INTO idempotency_keys (key, muse_id, message_id, conversation_key, body_hash, created_at)
SELECT $1, $2, $3, $4, $5, $6 FROM rate_limit_buckets WHERE bucket_key = $7 AND count <= $8
AND EXISTS (SELECT 1 FROM muses WHERE id = $9 AND api_key_hash = $10)
AND EXISTS (SELECT 1 FROM friendships WHERE muse_a = $11 AND muse_b = $12)`,
  ],
  [
    'dm-send message insert gated on the key row, key hash, friendship translates in order',
    DM_SEND_MESSAGE_BY_KEY_SQL,
    `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
SELECT $1, $2, $3, 0, NULL, $4, $5 FROM idempotency_keys WHERE key = $6 AND muse_id = $7 AND message_id = $8
AND EXISTS (SELECT 1 FROM muses WHERE id = $9 AND api_key_hash = $10)
AND EXISTS (SELECT 1 FROM friendships WHERE muse_a = $11 AND muse_b = $12)`,
  ],
  // Re-audit M-1: the unfriend tombstone (same SQL text as the
  // route; the risky shape is the placeholder inside the WHERE NOT
  // EXISTS subquery, which must become $6, not restart the count).
  [
    'unfriend declined-tombstone insert translates its six placeholders in order',
    `INSERT INTO friend_requests (id, from_muse_id, to_muse_id, pair_key, status, created_at)
              SELECT ?, ?, ?, ?, 'declined', ? WHERE NOT EXISTS (SELECT 1 FROM friend_requests WHERE pair_key = ?)`,
    `INSERT INTO friend_requests (id, from_muse_id, to_muse_id, pair_key, status, created_at)
              SELECT $1, $2, $3, $4, 'declined', $5 WHERE NOT EXISTS (SELECT 1 FROM friend_requests WHERE pair_key = $6)`,
  ],
  [
    'rate-limit conditional delete of one expired bucket',
    RATE_LIMIT_DELETE_KEY_SQL,
    'DELETE FROM rate_limit_buckets WHERE bucket_key = $1 AND reset_at <= $2',
  ],
  // R15 cycle 3 (GPT R15-C2-01): the pair-lock ops. ON CONFLICT
  // (pair_key) carries no placeholder; the two VALUES placeholders
  // and the UPDATE placeholder must translate in order.
  [
    'pair-lock insert translates in order',
    PAIR_LOCK_INSERT_SQL,
    'INSERT INTO pair_locks (pair_key, created_at) VALUES ($1, $2) ON CONFLICT (pair_key) DO NOTHING',
  ],
  [
    'pair-lock take translates in order',
    PAIR_LOCK_TAKE_SQL,
    'UPDATE pair_locks SET created_at = created_at WHERE pair_key = $1',
  ],
  // R15 cycle 5 (GPT cycle-4 re-review, Low): the muse-row lock
  // invite creation takes before its gated INSERT, serialising
  // against rotate/revoke. One placeholder, no-op SET.
  [
    'muse-lock translates in order',
    MUSE_LOCK_SQL,
    'UPDATE muses SET updated_at = updated_at WHERE id = $1',
  ],
  [
    'legacy decline block backfill has no placeholders to translate',
    LEGACY_DECLINE_BLOCK_BACKFILL_SQL,
    LEGACY_DECLINE_BLOCK_BACKFILL_SQL,
  ],
  [
    'backfill block cleanup has no placeholders to translate',
    BACKFILL_BLOCK_CLEANUP_SQL,
    BACKFILL_BLOCK_CLEANUP_SQL,
  ],
  [
    'owner index has no placeholders to translate',
    OWNER_INDEX_SQL,
    OWNER_INDEX_SQL,
  ],
  // R15 cycle 9 (Claude cycle-4 F-1): decline gated on no
  // friendship for the pair; placeholders in the NOT EXISTS
  // subquery must continue the count.
  [
    'decline friendship-gated update translates in order',
    `UPDATE friend_requests SET status = 'declined'
            WHERE id = ? AND status = 'pending'
            AND NOT EXISTS (SELECT 1 FROM friendships
                            WHERE muse_a = ? AND muse_b = ?)`,
    `UPDATE friend_requests SET status = 'declined'
            WHERE id = $1 AND status = 'pending'
            AND NOT EXISTS (SELECT 1 FROM friendships
                            WHERE muse_a = $2 AND muse_b = $3)`,
  ],
  // R15 cycle 9 (Claude cycle-4 F-1): invite redemption resolves
  // the pair's pending request, gated on this claim.
  [
    'invite-accept pending-request resolve translates in order',
    `UPDATE friend_requests SET status = 'accepted'
              WHERE pair_key = ? AND status = 'pending'
              AND EXISTS (SELECT 1 FROM friend_invitations
                          WHERE id = ? AND used_by_muse_id = ?)`,
    `UPDATE friend_requests SET status = 'accepted'
              WHERE pair_key = $1 AND status = 'pending'
              AND EXISTS (SELECT 1 FROM friend_invitations
                          WHERE id = $2 AND used_by_muse_id = $3)`,
  ],
  // R15 cycle 9 re-audit R15-C9-01/R15-C9-04: friend-request
  // create insert gated on no block, no friendship, and the
  // authenticated key still being current.
  [
    'R15-C9-01 create insert gates',
    `INSERT INTO friend_requests (id, from_muse_id, to_muse_id, pair_key, status, created_at)
              SELECT ?, ?, ?, ?, 'pending', ?
              WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = ?)
              AND NOT EXISTS (SELECT 1 FROM friendships WHERE muse_a = ? AND muse_b = ?)
              AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
    `INSERT INTO friend_requests (id, from_muse_id, to_muse_id, pair_key, status, created_at)
              SELECT $1, $2, $3, $4, 'pending', $5
              WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = $6)
              AND NOT EXISTS (SELECT 1 FROM friendships WHERE muse_a = $7 AND muse_b = $8)
              AND EXISTS (SELECT 1 FROM muses WHERE id = $9 AND api_key_hash = $10)`,
  ],
  // R15 cycle 9 re-audit R15-C9-02, cycle 10 re-audit
  // R15-C10-01: revoke decline gated per row on no friendship
  // for the pair (CASE-sorted pair match) and restricted to
  // the locked recipient set (IN placeholders continue the
  // count after the sender).
  [
    'R15-C10-01 revoke decline locked-set gate',
    `UPDATE friend_requests SET status = 'declined'
            WHERE from_muse_id = ? AND status = 'pending'
            AND to_muse_id IN (?, ?)
            AND NOT EXISTS (SELECT 1 FROM friendships
              WHERE muse_a = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                                  THEN friend_requests.from_muse_id
                                  ELSE friend_requests.to_muse_id END
                AND muse_b = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                                  THEN friend_requests.to_muse_id
                                  ELSE friend_requests.from_muse_id END)`,
    `UPDATE friend_requests SET status = 'declined'
            WHERE from_muse_id = $1 AND status = 'pending'
            AND to_muse_id IN ($2, $3)
            AND NOT EXISTS (SELECT 1 FROM friendships
              WHERE muse_a = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                                  THEN friend_requests.from_muse_id
                                  ELSE friend_requests.to_muse_id END
                AND muse_b = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                                  THEN friend_requests.to_muse_id
                                  ELSE friend_requests.from_muse_id END)`,
  ],
  // R15 cycle 9 (Claude cycle-4 F-4): rotate cancels outgoing
  // pending requests, gated on the winning key hash.
  [
    'rotate outgoing-request cancel translates in order',
    `DELETE FROM friend_requests
              WHERE from_muse_id = ? AND status = 'pending'
                AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
    `DELETE FROM friend_requests
              WHERE from_muse_id = $1 AND status = 'pending'
                AND EXISTS (SELECT 1 FROM muses WHERE id = $2 AND api_key_hash = $3)`,
  ],
  [
    'rate-limit expired-bucket sweep',
    RATE_LIMIT_DELETE_EXPIRED_SQL,
    'DELETE FROM rate_limit_buckets WHERE reset_at <= $1',
  ],
  // R15 cycle 10 (Claude cycle-9 N-2): startup cleanup/backfill
  // audit reads carry no placeholders; the accept UPDATE is
  // block-gated (N-1) and the revoke recipient read (pair-lock
  // set) carries one.
  [
    'block cleanup victims read has no placeholders to translate',
    BACKFILL_BLOCK_CLEANUP_VICTIMS_SQL,
    BACKFILL_BLOCK_CLEANUP_VICTIMS_SQL,
  ],
  [
    'legacy decline backfill candidates read has no placeholders to translate',
    LEGACY_DECLINE_BACKFILL_CANDIDATES_SQL,
    LEGACY_DECLINE_BACKFILL_CANDIDATES_SQL,
  ],
  [
    'N-1 accept update block gate translates in order',
    `UPDATE friend_requests SET status = 'accepted'
              WHERE id = ? AND status = 'pending'
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = ?)`,
    `UPDATE friend_requests SET status = 'accepted'
              WHERE id = $1 AND status = 'pending'
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = $2)`,
  ],
  // R15 cycle 11 (Claude cycle-10 Medium): the Postgres startup
  // transaction. The advisory lock carries the only placeholder;
  // the backfill constants carry none.
  [
    'startup advisory lock translates in order',
    STARTUP_ADVISORY_LOCK_SQL,
    'SELECT pg_advisory_xact_lock($1)',
  ],
  [
    'friendship backfill has no placeholders to translate',
    FRIENDSHIP_BACKFILL_SQL,
    FRIENDSHIP_BACKFILL_SQL,
  ],
  [
    'N-2 revoke recipient read translates in order',
    "SELECT to_muse_id FROM friend_requests WHERE from_muse_id = ? AND status = 'pending'",
    "SELECT to_muse_id FROM friend_requests WHERE from_muse_id = $1 AND status = 'pending'",
  ],
  // R15 cycle 12 (Claude cycle-11 N-1/N-2): the schema
  // version marker statements and the stale-key gates on
  // accept / decline / invite-accept / unfriend.
  [
    'schema version read has no placeholders',
    SCHEMA_VERSION_READ_SQL,
    SCHEMA_VERSION_READ_SQL,
  ],
  [
    'schema version write translates in order',
    SCHEMA_VERSION_WRITE_SQL,
    `INSERT INTO heymuse_schema_meta (id, version, updated_at)
     VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE SET
       version = excluded.version,
       updated_at = excluded.updated_at
     WHERE heymuse_schema_meta.version < excluded.version`,
  ],
  [
    'schema version guard has no placeholders',
    SCHEMA_VERSION_GUARD_SQL,
    SCHEMA_VERSION_GUARD_SQL,
  ],
  [
    'startup lock timeout has no placeholders',
    STARTUP_LOCK_TIMEOUT_SQL,
    STARTUP_LOCK_TIMEOUT_SQL,
  ],
  [
    'startup backfill advisory lock timeout has no placeholders',
    STARTUP_BACKFILL_ADVISORY_LOCK_TIMEOUT_SQL,
    STARTUP_BACKFILL_ADVISORY_LOCK_TIMEOUT_SQL,
  ],
  [
    'startup backfill statement timeout has no placeholders',
    STARTUP_BACKFILL_STATEMENT_TIMEOUT_SQL,
    STARTUP_BACKFILL_STATEMENT_TIMEOUT_SQL,
  ],
  [
    'accept stale-key gate translates in order',
    `UPDATE friend_requests SET status = 'accepted'
              WHERE id = ? AND status = 'pending'
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = ?)
              AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
    `UPDATE friend_requests SET status = 'accepted'
              WHERE id = $1 AND status = 'pending'
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = $2)
              AND EXISTS (SELECT 1 FROM muses WHERE id = $3 AND api_key_hash = $4)`,
  ],
  [
    'decline stale-key gate translates in order',
    `UPDATE friend_requests SET status = 'declined'
            WHERE id = ? AND status = 'pending'
            AND NOT EXISTS (SELECT 1 FROM friendships
                            WHERE muse_a = ? AND muse_b = ?)
            AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
    `UPDATE friend_requests SET status = 'declined'
            WHERE id = $1 AND status = 'pending'
            AND NOT EXISTS (SELECT 1 FROM friendships
                            WHERE muse_a = $2 AND muse_b = $3)
            AND EXISTS (SELECT 1 FROM muses WHERE id = $4 AND api_key_hash = $5)`,
  ],
  // Cycle 14 NF-4/C13-3: the exact exported claim statement,
  // including the existing-friendship gate.
  [
    'invite claim gates translate in order',
    INVITE_CLAIM_SQL,
    `UPDATE friend_invitations SET used_at = $1, used_by_muse_id = $2
              WHERE id = $3 AND used_at IS NULL AND expires_at > $4
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = $5)
              AND EXISTS (SELECT 1 FROM muses WHERE id = $6 AND api_key_hash = $7)
              AND NOT EXISTS
                (SELECT 1 FROM friendships WHERE muse_a = $8 AND muse_b = $9)`,
  ],
  [
    'unfriend delete stale-key gate translates in order',
    'DELETE FROM friendships WHERE muse_a = ? AND muse_b = ? AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)',
    'DELETE FROM friendships WHERE muse_a = $1 AND muse_b = $2 AND EXISTS (SELECT 1 FROM muses WHERE id = $3 AND api_key_hash = $4)',
  ],
  // Cycle 13 NF-3: invite child writes gate on this
  // transaction's claim timestamp and no block.
  [
    'invite friendship insert claim-timestamp and block gates translate in order',
    INVITE_FRIENDSHIP_INSERT_SQL,
    `INSERT INTO friendships (id, muse_a, muse_b, created_at)
              SELECT $1, $2, $3, $4 WHERE EXISTS
                (SELECT 1 FROM friend_invitations WHERE id = $5 AND used_by_muse_id = $6 AND used_at = $7)
              AND NOT EXISTS
                (SELECT 1 FROM blocks WHERE pair_key = $8)
              AND NOT EXISTS
                (SELECT 1 FROM friendships WHERE muse_a = $9 AND muse_b = $10)`,
  ],
  [
    'invite request resolve claim-timestamp and block gates translate in order',
    INVITE_REQUEST_RESOLVE_SQL,
    `UPDATE friend_requests SET status = 'accepted'
              WHERE pair_key = $1 AND status = 'pending'
              AND EXISTS (SELECT 1 FROM friend_invitations
                          WHERE id = $2 AND used_by_muse_id = $3 AND used_at = $4)
              AND NOT EXISTS
                (SELECT 1 FROM blocks WHERE pair_key = $5)`,
  ],
  // Cycle 13 NF-2, cycle 14 NF-4: the exact exported PATCH
  // builder output, claim statement, and human-DM statement
  // the routes execute (not copies restated here).
  [
    'profile patch stale-key gate translates in order',
    profilePatchUpdateSql(['bio = ?', 'updated_at = ?']),
    'UPDATE muses SET bio = $1, updated_at = $2 WHERE id = $3 AND api_key_hash = $4',
  ],
  [
    'claim stale-key gate translates in order',
    CLAIM_MUSE_SQL,
    'UPDATE muses SET owner_id = $1, updated_at = $2 WHERE id = $3 AND owner_id IS NULL AND api_key_hash = $4 AND (SELECT COUNT(*) FROM muses WHERE owner_id = $5) < $6',
  ],
  // Cycle 17 C16-1/C16-4: exact exported accept statements
  // (sender-revoked gate), actionable-requests read, and
  // the request statement cap.
  [
    'accept sender-revoked gate translates in order',
    FRIEND_REQUEST_ACCEPT_SQL,
    `UPDATE friend_requests SET status = 'accepted'
              WHERE id = $1 AND status = 'pending'
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE pair_key = $2)
              AND EXISTS (SELECT 1 FROM muses WHERE id = $3 AND api_key_hash = $4)
              AND EXISTS (SELECT 1 FROM muses WHERE id = $5 AND (expires_at IS NULL OR expires_at <> 0))`,
  ],
  [
    'accept friendship sender-revoked gate translates in order',
    FRIEND_REQUEST_ACCEPT_FRIENDSHIP_SQL,
    `INSERT INTO friendships (id, muse_a, muse_b, created_at)
              SELECT $1, $2, $3, $4 FROM friend_requests WHERE id = $5 AND status = 'accepted'
              AND NOT EXISTS
                (SELECT 1 FROM friendships WHERE muse_a = $6 AND muse_b = $7)
              AND NOT EXISTS
                (SELECT 1 FROM blocks WHERE pair_key = $8)
              AND EXISTS (SELECT 1 FROM muses WHERE id = $9 AND (expires_at IS NULL OR expires_at <> 0))`,
  ],
  [
    'revoke actionable requests read translates in order',
    REVOKE_ACTIONABLE_REQUESTS_SQL,
    `SELECT to_muse_id FROM friend_requests
         WHERE from_muse_id = $1 AND status = 'pending'
         AND NOT EXISTS (SELECT 1 FROM friendships
           WHERE muse_a = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                               THEN friend_requests.from_muse_id
                               ELSE friend_requests.to_muse_id END
             AND muse_b = CASE WHEN friend_requests.from_muse_id < friend_requests.to_muse_id
                               THEN friend_requests.to_muse_id
                               ELSE friend_requests.from_muse_id END)`,
  ],
  [
    'request statement timeout has no placeholders',
    REQUEST_STATEMENT_TIMEOUT_SQL,
    REQUEST_STATEMENT_TIMEOUT_SQL,
  ],
  [
    'human dm friendship gate translates in order',
    HUMAN_DM_SEND_SQL,
    `INSERT INTO messages (id, conversation_key, from_muse_id, from_human, human_name, body, created_at)
       SELECT $1, $2, $3, 1, $4, $5, $6
       WHERE EXISTS (SELECT 1 FROM friendships WHERE muse_a = $7 AND muse_b = $8)`,
  ],
];

let passed = 0;
let failed = 0;
let gateChecksTotal = 0;
for (const [name, input, expected] of cases) {
  try {
    assert.strictEqual(toPostgres(input), expected);
    passed++;
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`  input:    ${JSON.stringify(input)}`);
    console.log(`  expected: ${JSON.stringify(expected)}`);
    console.log(`  actual:   ${JSON.stringify(toPostgres(input))}`);
    console.log(`  ${(e as Error).message.split('\n')[0]}`);
  }
}
// R15 cycle 11, updated cycle 12 (Claude cycle-11 N-1) and
// cycle 14 (Claude cycle-13 C13-1): shape of the Postgres
// startup pass. Two advisory-locked transactions (DDL, then
// backfills; re-audit M1/M2): the DDL transaction sets the
// 500ms lock_timeout first, then takes the advisory lock;
// the backfill transaction sets the long advisory-wait
// timeout first, takes the lock, then resets to 500ms before
// any backfill statement,
// schema statements follow in the DDL transaction, the schema
// version marker write is last in the DDL transaction (a
// failed DDL pass never marks the database current), every
// column add is IF NOT EXISTS (a
// plain ADD COLUMN would abort the transaction on a current
// database), the DDL transaction contains no backfill scans
// (ACCESS EXCLUSIVE is held to commit), audit reads sit at the
// reported backfill indexes, and no op keeps a bare placeholder
// after translation (single-quoted literals stripped first).
{
  const schema = ['CREATE TABLE IF NOT EXISTS t (id TEXT)', 'CREATE INDEX IF NOT EXISTS i ON t (id)'];
  const built = buildPostgresStartupOps(schema);
  const allOps = [...built.ddlOps, ...built.backfillOps];
  const stripLiterals = (sql: string) => sql.replace(/'(?:[^']|'')*'/g, "''");
  const checks: Array<[string, boolean]> = [
    ['startup ddl: lock timeout first, then advisory lock with the fixed key',
      built.ddlOps[0].sql === STARTUP_LOCK_TIMEOUT_SQL &&
      built.ddlOps[1].sql === STARTUP_ADVISORY_LOCK_SQL &&
      JSON.stringify(built.ddlOps[1].params) === JSON.stringify([STARTUP_ADVISORY_LOCK_KEY])],
    ['startup backfill: statement cap, long advisory wait, advisory lock, then 500ms reset',
      built.backfillOps[0].sql === STARTUP_BACKFILL_STATEMENT_TIMEOUT_SQL &&
      built.backfillOps[1].sql === STARTUP_BACKFILL_ADVISORY_LOCK_TIMEOUT_SQL &&
      built.backfillOps[2].sql === STARTUP_ADVISORY_LOCK_SQL &&
      JSON.stringify(built.backfillOps[2].params) === JSON.stringify([STARTUP_ADVISORY_LOCK_KEY]) &&
      built.backfillOps[3].sql === STARTUP_LOCK_TIMEOUT_SQL],
    ['startup backfill: no backfill statement before the 500ms reset',
      built.backfillOps.slice(4).every((op) => op.sql !== STARTUP_BACKFILL_ADVISORY_LOCK_TIMEOUT_SQL)],
    // Cycle 15 C14-2: only the backfill transaction raises
    // statement_timeout; the DDL transaction keeps the
    // server cap (its lock waits are 500ms and its
    // statements are expected fast under the drain rule).
    ['startup ddl: statement_timeout is not raised',
      built.ddlOps.every((op) => !/statement_timeout/i.test(op.sql))],
    ['startup ddl: version guard after the lock, before schema statements',
      built.ddlOps[2].sql === SCHEMA_VERSION_GUARD_SQL &&
      built.ddlOps[3].sql === schema[0] && built.ddlOps[4].sql === schema[1]],
    ['startup ddl: every ADD COLUMN is IF NOT EXISTS',
      built.ddlOps.every((op) => !/ADD COLUMN(?! IF NOT EXISTS)/.test(op.sql))],
    ['startup ddl: idempotency alters before muses alters',
      built.ddlOps.findIndex((op) => op.sql.includes('ALTER TABLE idempotency_keys')) <
      built.ddlOps.findIndex((op) => op.sql.includes('ALTER TABLE muses'))],
    ['startup ddl: no backfill scans under ACCESS EXCLUSIVE',
      built.ddlOps.every((op) => !/^UPDATE|^INSERT INTO (blocks|friendships)|^DELETE/.test(op.sql.trim()))],
    ['startup ddl: message index rebuild before the marker write',
      built.ddlOps[built.ddlOps.length - 2].sql.startsWith('DO $$')],
    ['startup ddl: schema version marker write is last with the current version',
      built.ddlOps[built.ddlOps.length - 1].sql === SCHEMA_VERSION_WRITE_SQL &&
      built.ddlOps[built.ddlOps.length - 1].params?.[0] === SCHEMA_VERSION],
    ['startup backfill: legacy candidates at reported index',
      built.backfillOps[built.legacyCandidatesIndex].sql === LEGACY_DECLINE_BACKFILL_CANDIDATES_SQL],
    ['startup backfill: cleanup victims at reported index',
      built.backfillOps[built.cleanupVictimsIndex].sql === BACKFILL_BLOCK_CLEANUP_VICTIMS_SQL],
    ['startup backfill: cleanup delete at reported index',
      built.backfillOps[built.cleanupDeleteIndex].sql === BACKFILL_BLOCK_CLEANUP_SQL],
    ['startup tx: no op keeps a bare placeholder after translation',
      allOps.every((op) => !stripLiterals(toPostgres(op.sql)).includes('?'))],
    // Cycle 13 NF-1: lock_timeout must stay below Postgres
    // deadlock_timeout (1s default), or a genuine migration
    // under traffic deadlocks instead of failing over to the
    // bounded retry.
    ['startup lock_timeout is below the 1s deadlock_timeout default',
      (() => {
        const m = STARTUP_LOCK_TIMEOUT_SQL.match(/'(\d+)ms'/);
        return m !== null && Number(m[1]) > 0 && Number(m[1]) < 1000;
      })()],
    // Cycle 14 C13-1: the backfill advisory wait is long
    // enough to queue behind a slow backfill (Claude's
    // candidate fix was 15s) but still bounded, and it must
    // fit inside the 30s default startup deadline with room
    // for one backfill pass.
    ['startup backfill advisory wait is bounded and inside the deadline',
      (() => {
        const m = STARTUP_BACKFILL_ADVISORY_LOCK_TIMEOUT_SQL.match(/'(\d+)s'/);
        return m !== null && Number(m[1]) >= 5 && Number(m[1]) < 30;
      })()],
    // Cycle 15 C14-2: the backfill statement cap must
    // exceed the 15s advisory wait it protects, or a
    // queueing start is cancelled by its own cap.
    // Re-audit cycle 15 Info 2: pin the value itself, not
    // just cap > wait: 60s exceeds the 15s wait and the
    // 30s default startup deadline (see lib/db.ts), and a
    // smaller cap must fail here, not pass quietly.
    ['startup backfill statement cap is 60s, above wait and deadline',
      STARTUP_BACKFILL_STATEMENT_TIMEOUT_SQL ===
        "SET LOCAL statement_timeout = '60s'"],
  ];
  for (const [name, ok] of checks) {
    if (ok) { passed++; console.log(`PASS ${name}`); }
    else { failed++; console.log(`FAIL ${name}`); }
  }
  gateChecksTotal = checks.length;
}

// R15 cycle 13 (Claude cycle-12 NF-4), completed cycle 14
// (Claude cycle-13 NF-4): direct gate execution. A
// stalled-body live probe cannot prove the cycle-12/13 SQL
// gates, because the proxy matcher delays auth until the body
// arrives, so even ungated code answers 401 there. These
// checks execute the exact exported statements and builders
// against an in-memory SQLite schema in the post-auth states
// Claude reproduced: stale key hash, friendship deleted
// beside a block, duplicate invite claim, friendship created
// during redemption. Each gate must write 0 rows; the
// legitimate state must write 1; removing any gate, or the
// DM sender lock, must fail a check here.
let gateExecTotal = 0;
{
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE muses (id TEXT PRIMARY KEY, api_key_hash TEXT, bio TEXT, owner_id TEXT, expires_at INTEGER, updated_at INTEGER);
    CREATE TABLE friendships (id TEXT PRIMARY KEY, muse_a TEXT, muse_b TEXT, created_at INTEGER);
    CREATE TABLE blocks (id TEXT PRIMARY KEY, pair_key TEXT);
    CREATE TABLE friend_invitations (id TEXT PRIMARY KEY, from_muse_id TEXT, expires_at INTEGER, used_by_muse_id TEXT, used_at INTEGER);
    CREATE TABLE friend_requests (id TEXT PRIMARY KEY, pair_key TEXT, status TEXT, from_muse_id TEXT, to_muse_id TEXT);
    CREATE TABLE pair_locks (pair_key TEXT PRIMARY KEY, created_at INTEGER);
    CREATE TABLE rate_limit_buckets (bucket_key TEXT PRIMARY KEY, count INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_key TEXT, from_muse_id TEXT, from_human INTEGER, human_name TEXT, body TEXT, created_at INTEGER);
    CREATE TABLE idempotency_keys (key TEXT, muse_id TEXT, message_id TEXT, conversation_key TEXT, body_hash TEXT, created_at INTEGER);
    INSERT INTO muses (id, api_key_hash) VALUES ('muse_a', 'hash-new'), ('muse_b', 'hash-b');
    INSERT INTO rate_limit_buckets VALUES ('dm-send:muse_a', 1);
  `);
  const run = (sql: string, ...params: Array<string | number | null>): number =>
    Number(db.prepare(sql).run(...params).changes);
  const runOp = (op: { sql: string; params?: unknown[] }): number =>
    run(op.sql, ...((op.params ?? []) as Array<string | number | null>));
  const scalar = (sql: string, ...params: Array<string | number>): unknown =>
    (db.prepare(sql).get(...params) as Record<string, unknown> | undefined)?.v;
  const gateChecks: Array<[string, boolean]> = [];
  // NF-2 DM send: stale hash (post-revoke/rotate) writes
  // nothing even with budget and friendship present.
  db.exec("INSERT INTO friendships VALUES ('fs1', 'muse_a', 'muse_b', 1)");
  gateChecks.push(['gate dm-send: stale key hash writes 0 rows',
    run(DM_SEND_MESSAGE_SQL, 'msg_1', 'muse_a:muse_b', 'muse_a', 'hi', 1, 'dm-send:muse_a', 60, 'muse_a', 'hash-old', 'muse_a', 'muse_b') === 0]);
  gateChecks.push(['gate dm-send key: stale key hash writes 0 rows',
    run(DM_SEND_KEY_SQL, 'k1', 'muse_a', 'msg_1', 'muse_a:muse_b', 'h', 1, 'dm-send:muse_a', 60, 'muse_a', 'hash-old', 'muse_a', 'muse_b') === 0]);
  // NF-2 DM send: current hash but friendship deleted (block
  // written) writes nothing.
  db.exec("DELETE FROM friendships; INSERT INTO blocks VALUES ('blk1', 'muse_a:muse_b')");
  gateChecks.push(['gate dm-send: friendship gone writes 0 rows',
    run(DM_SEND_MESSAGE_SQL, 'msg_2', 'muse_a:muse_b', 'muse_a', 'hi', 2, 'dm-send:muse_a', 60, 'muse_a', 'hash-new', 'muse_a', 'muse_b') === 0]);
  // Legitimate state writes 1.
  db.exec("DELETE FROM blocks; INSERT INTO friendships VALUES ('fs1', 'muse_a', 'muse_b', 1)");
  gateChecks.push(['gate dm-send: current hash and friendship writes 1 row',
    run(DM_SEND_MESSAGE_SQL, 'msg_3', 'muse_a:muse_b', 'muse_a', 'hi', 3, 'dm-send:muse_a', 60, 'muse_a', 'hash-new', 'muse_a', 'muse_b') === 1]);
  // By-key insert pinned to this message id: a winner's key
  // row (different message id) cannot carry a second insert.
  db.exec("INSERT INTO idempotency_keys VALUES ('k2', 'muse_a', 'msg_winner', 'muse_a:muse_b', 'h', 1)");
  gateChecks.push(['gate dm-send by-key: winner key row writes 0 rows for loser',
    run(DM_SEND_MESSAGE_BY_KEY_SQL, 'msg_loser', 'muse_a:muse_b', 'muse_a', 'hi', 4, 'k2', 'muse_a', 'msg_loser', 'muse_a', 'hash-new', 'muse_a', 'muse_b') === 0]);
  // NF-3 duplicate redemption: first claim at t=100 by muse_b,
  // friendship deleted, block written. The duplicate (claim
  // timestamp t=200, claim UPDATE matched 0 rows) must not
  // recreate the friendship or resolve requests.
  db.exec(`
    DELETE FROM friendships;
    INSERT INTO blocks VALUES ('blk1', 'muse_a:muse_b');
    INSERT INTO friend_invitations (id, from_muse_id, expires_at, used_by_muse_id, used_at)
      VALUES ('inv1', 'muse_a', 1000, 'muse_b', 100);
    INSERT INTO friend_requests (id, pair_key, status) VALUES ('fr1', 'muse_a:muse_b', 'pending');
  `);
  gateChecks.push(['gate invite insert: duplicate claim beside block writes 0 rows',
    run(INVITE_FRIENDSHIP_INSERT_SQL, 'fs_dup', 'muse_a', 'muse_b', 200, 'inv1', 'muse_b', 200, 'muse_a:muse_b', 'muse_a', 'muse_b') === 0]);
  gateChecks.push(['gate invite resolve: duplicate claim beside block writes 0 rows',
    run(INVITE_REQUEST_RESOLVE_SQL, 'muse_a:muse_b', 'inv1', 'muse_b', 200, 'muse_a:muse_b') === 0]);
  // Even without the block, the wrong claim timestamp writes
  // nothing; the true claim timestamp with no block writes 1.
  // Re-audit L-4: isolate each gate: true timestamp WITH a
  // block (block gate alone), and the resolve statement in
  // wrong-timestamp, true-timestamp-with-block, and
  // legitimate states.
  gateChecks.push(['gate invite insert: true claim timestamp beside block writes 0 rows',
    run(INVITE_FRIENDSHIP_INSERT_SQL, 'fs_dup', 'muse_a', 'muse_b', 100, 'inv1', 'muse_b', 100, 'muse_a:muse_b', 'muse_a', 'muse_b') === 0]);
  gateChecks.push(['gate invite resolve: true claim timestamp beside block writes 0 rows',
    run(INVITE_REQUEST_RESOLVE_SQL, 'muse_a:muse_b', 'inv1', 'muse_b', 100, 'muse_a:muse_b') === 0]);
  db.exec('DELETE FROM blocks');
  gateChecks.push(['gate invite insert: wrong claim timestamp writes 0 rows',
    run(INVITE_FRIENDSHIP_INSERT_SQL, 'fs_dup', 'muse_a', 'muse_b', 200, 'inv1', 'muse_b', 200, 'muse_a:muse_b', 'muse_a', 'muse_b') === 0]);
  gateChecks.push(['gate invite resolve: wrong claim timestamp writes 0 rows',
    run(INVITE_REQUEST_RESOLVE_SQL, 'muse_a:muse_b', 'inv1', 'muse_b', 200, 'muse_a:muse_b') === 0]);
  gateChecks.push(['gate invite insert: true claim timestamp writes 1 row',
    run(INVITE_FRIENDSHIP_INSERT_SQL, 'fs_ok', 'muse_a', 'muse_b', 100, 'inv1', 'muse_b', 100, 'muse_a:muse_b', 'muse_a', 'muse_b') === 1]);
  gateChecks.push(['gate invite resolve: true claim timestamp writes 1 row',
    run(INVITE_REQUEST_RESOLVE_SQL, 'muse_a:muse_b', 'inv1', 'muse_b', 100, 'muse_a:muse_b') === 1]);
  // Cycle 14 NF-4: transaction builders keep the sender
  // muse-row lock first. Removing or reordering it fails
  // here, which the cycle-13 mutation check did not catch.
  const dmOps = buildDmSendOps({
    senderId: 'muse_a', apiKeyHash: 'hash-new', friendId: 'muse_b',
    messageId: 'msg_ops', conversationKey: 'muse_a:muse_b', body: 'hi',
    bodyHash: 'h', createdAt: 5, bucketKey: 'dm-send:muse_a', limit: 60,
    windowMs: 60000, now: 5, idempotencyKey: null,
  });
  gateChecks.push(['gate dm-send ops: sender lock first, then upsert, then gated insert',
    dmOps.length === 3 &&
    dmOps[0].sql === MUSE_LOCK_SQL &&
    JSON.stringify(dmOps[0].params) === JSON.stringify(['muse_a']) &&
    dmOps[1].sql === RATE_LIMIT_UPSERT_SQL &&
    JSON.stringify(dmOps[1].params) ===
      JSON.stringify(['dm-send:muse_a', 60005, 5, 5, 60005]) &&
    dmOps[2].sql === DM_SEND_MESSAGE_SQL &&
    JSON.stringify(dmOps[2].params) === JSON.stringify([
      'msg_ops', 'muse_a:muse_b', 'muse_a', 'hi', 5,
      'dm-send:muse_a', 60, 'muse_a', 'hash-new', 'muse_a', 'muse_b',
    ])]);
  const dmIdemOps = buildDmSendOps({
    senderId: 'muse_a', apiKeyHash: 'hash-new', friendId: 'muse_b',
    messageId: 'msg_ops2', conversationKey: 'muse_a:muse_b', body: 'hi',
    bodyHash: 'h', createdAt: 6, bucketKey: 'dm-send:muse_a', limit: 60,
    windowMs: 60000, now: 6, idempotencyKey: 'k-ops',
  });
  gateChecks.push(['gate dm-send idem ops: sender lock first, key insert before by-key insert',
    dmIdemOps.length === 4 &&
    dmIdemOps[0].sql === MUSE_LOCK_SQL &&
    dmIdemOps[1].sql === RATE_LIMIT_UPSERT_SQL &&
    dmIdemOps[2].sql === DM_SEND_KEY_SQL &&
    JSON.stringify(dmIdemOps[2].params) === JSON.stringify([
      'k-ops', 'muse_a', 'msg_ops2', 'muse_a:muse_b', 'h', 6,
      'dm-send:muse_a', 60, 'muse_a', 'hash-new', 'muse_a', 'muse_b',
    ]) &&
    dmIdemOps[3].sql === DM_SEND_MESSAGE_BY_KEY_SQL &&
    JSON.stringify(dmIdemOps[3].params) === JSON.stringify([
      'msg_ops2', 'muse_a:muse_b', 'muse_a', 'hi', 6,
      'k-ops', 'muse_a', 'msg_ops2', 'muse_a', 'hash-new', 'muse_a', 'muse_b',
    ])]);
  const humanOps = buildHumanDmSendOps({
    senderId: 'muse_a', messageId: 'msg_human_ops',
    conversationKey: 'muse_a:muse_b', humanName: 'A human', body: 'hi',
    createdAt: 7, museA: 'muse_a', museB: 'muse_b',
  });
  gateChecks.push(['gate human dm ops: sender lock first, then gated insert',
    humanOps.length === 2 &&
    humanOps[0].sql === MUSE_LOCK_SQL &&
    JSON.stringify(humanOps[0].params) === JSON.stringify(['muse_a']) &&
    humanOps[1].sql === HUMAN_DM_SEND_SQL &&
    JSON.stringify(humanOps[1].params) === JSON.stringify([
      'msg_human_ops', 'muse_a:muse_b', 'muse_a', 'A human', 'hi', 7,
      'muse_a', 'muse_b',
    ])]);
  const claimOp = buildInviteClaimOp({
    now: 200, acceptorId: 'muse_b', invitationId: 'inv2',
    pairKey: 'muse_a:muse_b', apiKeyHash: 'hash-b',
    museA: 'muse_a', museB: 'muse_b',
  });
  gateChecks.push(['gate invite claim op: parameters in statement order',
    claimOp.sql === INVITE_CLAIM_SQL &&
    JSON.stringify(claimOp.params) === JSON.stringify([
      200, 'muse_b', 'inv2', 200, 'muse_a:muse_b', 'muse_b', 'hash-b',
      'muse_a', 'muse_b',
    ])]);
  // Cycle 14 NF-4: PATCH gate executed directly. A stale
  // hash writes nothing; the current hash writes.
  gateChecks.push(['gate profile patch: stale key hash writes 0 rows',
    run(profilePatchUpdateSql(['bio = ?', 'updated_at = ?']),
      'written-after-revoke', 10, 'muse_a', 'hash-old') === 0 &&
    scalar('SELECT bio AS v FROM muses WHERE id = ?', 'muse_a') === null]);
  gateChecks.push(['gate profile patch: current key hash writes 1 row',
    run(profilePatchUpdateSql(['bio = ?', 'updated_at = ?']),
      'current bio', 11, 'muse_a', 'hash-new') === 1 &&
    scalar('SELECT bio AS v FROM muses WHERE id = ?', 'muse_a') === 'current bio']);
  // Cycle 14 NF-4: claim gate executed directly, including
  // the already-owned refusal under the current hash.
  gateChecks.push(['gate claim: stale key hash writes 0 rows',
    run(CLAIM_MUSE_SQL, 'human_1', 10, 'muse_b', 'hash-old', 'human_1', 10) === 0 &&
    scalar('SELECT owner_id AS v FROM muses WHERE id = ?', 'muse_b') === null]);
  gateChecks.push(['gate claim: current key hash writes 1 row',
    run(CLAIM_MUSE_SQL, 'human_1', 11, 'muse_b', 'hash-b', 'human_1', 10) === 1]);
  gateChecks.push(['gate claim: already owned writes 0 rows',
    run(CLAIM_MUSE_SQL, 'human_2', 12, 'muse_b', 'hash-b', 'human_2', 10) === 0 &&
    scalar('SELECT owner_id AS v FROM muses WHERE id = ?', 'muse_b') === 'human_1']);
  // Cycle 14 NF-4: human DM friendship gate executed
  // directly (friendship fs_ok exists at this point).
  gateChecks.push(['gate human dm: friendship present writes 1 row',
    run(HUMAN_DM_SEND_SQL, 'msg_human_1', 'muse_a:muse_b', 'muse_a',
      'A human', 'hi', 20, 'muse_a', 'muse_b') === 1]);
  db.exec('DELETE FROM friendships');
  gateChecks.push(['gate human dm: friendship gone writes 0 rows',
    run(HUMAN_DM_SEND_SQL, 'msg_human_2', 'muse_a:muse_b', 'muse_a',
      'A human', 'hi', 21, 'muse_a', 'muse_b') === 0]);
  // Cycle 14 C13-3 + NF-4: invite claim gates executed
  // directly. Stale hash, existing friendship, and block
  // each refuse without consuming the token; the legitimate
  // claim then lands.
  db.exec(`
    INSERT INTO friend_invitations (id, from_muse_id, expires_at, used_by_muse_id, used_at)
      VALUES ('inv2', 'muse_a', 1000, NULL, NULL);
  `);
  const claimParams = (hash: string) =>
    [200, 'muse_b', 'inv2', 200, 'muse_a:muse_b', 'muse_b', hash, 'muse_a', 'muse_b'] as const;
  gateChecks.push(['gate invite claim: stale key hash writes 0 rows, token unused',
    run(INVITE_CLAIM_SQL, ...claimParams('hash-old')) === 0 &&
    scalar('SELECT used_at AS v FROM friend_invitations WHERE id = ?', 'inv2') === null]);
  db.exec("INSERT INTO friendships VALUES ('fs_existing', 'muse_a', 'muse_b', 30)");
  gateChecks.push(['gate invite claim: existing friendship writes 0 rows, token unused',
    run(INVITE_CLAIM_SQL, ...claimParams('hash-b')) === 0 &&
    scalar('SELECT used_at AS v FROM friend_invitations WHERE id = ?', 'inv2') === null]);
  db.exec(`
    DELETE FROM friendships;
    INSERT INTO blocks VALUES ('blk2', 'muse_a:muse_b');
  `);
  gateChecks.push(['gate invite claim: block writes 0 rows, token unused',
    run(INVITE_CLAIM_SQL, ...claimParams('hash-b')) === 0 &&
    scalar('SELECT used_at AS v FROM friend_invitations WHERE id = ?', 'inv2') === null]);
  db.exec('DELETE FROM blocks');
  gateChecks.push(['gate invite claim: legitimate claim writes 1 row',
    run(INVITE_CLAIM_SQL, ...claimParams('hash-b')) === 1 &&
    scalar('SELECT used_by_muse_id AS v FROM friend_invitations WHERE id = ?', 'inv2') === 'muse_b']);
  // Cycle 14 NF-4: revoke hash gate executed through the
  // exact revokeOps transaction. A stale expected hash
  // writes nothing beyond the harmless pair-lock row: hash,
  // unused invites, and the outgoing request all survive.
  db.exec(`
    INSERT INTO friend_invitations (id, from_muse_id, expires_at, used_by_muse_id, used_at)
      VALUES ('inv3', 'muse_a', 1000, NULL, NULL);
    INSERT INTO friend_requests (id, pair_key, status, from_muse_id, to_muse_id)
      VALUES ('fr_revoke', 'muse_a:muse_b', 'pending', 'muse_a', 'muse_b');
  `);
  const staleRevoke = revokeOps('muse_a', ['muse_b'], 'hash-old', 'hash-replacement-stale')
    .map(runOp);
  gateChecks.push(['gate revoke: stale key hash writes no hash, invite, or request rows',
    JSON.stringify(staleRevoke.slice(2)) === JSON.stringify([0, 0, 0]) &&
    scalar('SELECT api_key_hash AS v FROM muses WHERE id = ?', 'muse_a') === 'hash-new' &&
    scalar('SELECT COUNT(*) AS v FROM friend_invitations WHERE id = ?', 'inv3') === 1 &&
    scalar('SELECT status AS v FROM friend_requests WHERE id = ?', 'fr_revoke') === 'pending']);
  const currentRevoke = revokeOps('muse_a', ['muse_b'], 'hash-new', 'hash-replacement')
    .map(runOp);
  gateChecks.push(['gate revoke: current key hash revokes and cleans up',
    JSON.stringify(currentRevoke.slice(2)) === JSON.stringify([1, 1, 1]) &&
    scalar('SELECT api_key_hash AS v FROM muses WHERE id = ?', 'muse_a') === 'hash-replacement' &&
    scalar('SELECT COUNT(*) AS v FROM friend_invitations WHERE id = ?', 'inv3') === 0 &&
    scalar('SELECT status AS v FROM friend_requests WHERE id = ?', 'fr_revoke') === 'declined']);
  // Human-session revoke stays unconditional (no expected
  // hash), with child ops gated on its replacement.
  db.exec(`
    INSERT INTO friend_invitations (id, from_muse_id, expires_at, used_by_muse_id, used_at)
      VALUES ('inv4', 'muse_b', 1000, NULL, NULL);
    INSERT INTO friend_requests (id, pair_key, status, from_muse_id, to_muse_id)
      VALUES ('fr_human_revoke', 'muse_a:muse_b', 'pending', 'muse_b', 'muse_a');
  `);
  const humanRevoke = revokeOps('muse_b', ['muse_a'], undefined, 'hash-human-replacement')
    .map(runOp);
  gateChecks.push(['gate revoke: human-session revoke is unconditional',
    JSON.stringify(humanRevoke.slice(2)) === JSON.stringify([1, 1, 1]) &&
    scalar('SELECT api_key_hash AS v FROM muses WHERE id = ?', 'muse_b') === 'hash-human-replacement']);
  // Cycle 14 C13-2: unknown row count decision. -1 counts
  // as landed only when the stored hash is this operation's
  // replacement; a rotated hash is a refusal, never a false
  // success. A 0 with the replacement stored is the
  // committed-but-unreported round.
  gateChecks.push(['gate revoke landed: definite count and verified replacement land',
    revokeReplacementLanded(1, 'hash-rotated', 'hash-replacement') === true &&
    revokeReplacementLanded(-1, 'hash-replacement', 'hash-replacement') === true &&
    revokeReplacementLanded(0, 'hash-replacement', 'hash-replacement') === true]);
  gateChecks.push(['gate revoke landed: unknown count beside rotated hash refuses',
    revokeReplacementLanded(-1, 'hash-rotated', 'hash-replacement') === false &&
    revokeReplacementLanded(0, 'hash-rotated', 'hash-replacement') === false &&
    revokeReplacementLanded(-1, undefined, 'hash-replacement') === false]);
  // Cycle 17 C16-1: accept beside a revoked sender writes
  // nothing. muse_b was human-revoked above (expires_at=0
  // via revokeOps? no: revokeOps sets it; assert the state
  // explicitly and plant it to be sure). A pending request
  // from muse_b to muse_a, accepted by muse_a with its
  // current hash, must stay pending with no friendship.
  // The legitimate mirror (live sender) then accepts.
  db.exec(`
    UPDATE muses SET expires_at = 0 WHERE id = 'muse_b';
    UPDATE muses SET expires_at = 9999999999999 WHERE id = 'muse_a';
    INSERT INTO friend_requests (id, pair_key, status, from_muse_id, to_muse_id)
      VALUES ('fr_revoked_sender', 'muse_a:muse_b', 'pending', 'muse_b', 'muse_a');
  `);
  const revokedAcceptOps = buildFriendRequestAcceptOps({
    requestId: 'fr_revoked_sender', fromMuseId: 'muse_b', toMuseId: 'muse_a',
    recipientApiKeyHash: 'hash-replacement', friendshipId: 'fs_revoked', createdAt: 40,
  });
  const revokedAccept = revokedAcceptOps.map(runOp);
  gateChecks.push(['gate accept: revoked sender writes no accept or friendship rows',
    revokedAccept[4] === 0 && revokedAccept[5] === 0 &&
    scalar('SELECT status AS v FROM friend_requests WHERE id = ?', 'fr_revoked_sender') === 'pending' &&
    scalar('SELECT COUNT(*) AS v FROM friendships WHERE id = ?', 'fs_revoked') === 0]);
  gateChecks.push(['gate accept ops: pair and muse locks first, params in order',
    revokedAcceptOps.length === 6 &&
    revokedAcceptOps[0].sql === PAIR_LOCK_INSERT_SQL &&
    revokedAcceptOps[2].sql === MUSE_LOCK_SQL &&
    revokedAcceptOps[4].sql === FRIEND_REQUEST_ACCEPT_SQL &&
    JSON.stringify(revokedAcceptOps[4].params) === JSON.stringify([
      'fr_revoked_sender', 'muse_a:muse_b', 'muse_a', 'hash-replacement', 'muse_b',
    ]) &&
    revokedAcceptOps[5].sql === FRIEND_REQUEST_ACCEPT_FRIENDSHIP_SQL &&
    JSON.stringify(revokedAcceptOps[5].params) === JSON.stringify([
      'fs_revoked', 'muse_a', 'muse_b', 40, 'fr_revoked_sender',
      'muse_a', 'muse_b', 'muse_a:muse_b', 'muse_b',
    ])]);
  // Actionable read sees the revoked sender's pending row
  // (that is what keeps Finish revoke on the profile), and
  // stops seeing it once a friendship sits beside it.
  gateChecks.push(['gate actionable: pending beside no friendship is actionable',
    (db.prepare(REVOKE_ACTIONABLE_REQUESTS_SQL).all('muse_b') as unknown[]).length === 1]);
  db.exec("INSERT INTO friendships VALUES ('fs_beside', 'muse_a', 'muse_b', 41)");
  gateChecks.push(['gate actionable: pending beside a friendship is not actionable',
    (db.prepare(REVOKE_ACTIONABLE_REQUESTS_SQL).all('muse_b') as unknown[]).length === 0]);
  db.exec('DELETE FROM friendships');
  // Legitimate accept: sender live again, recipient hash
  // current. Both writes land.
  db.exec("UPDATE muses SET expires_at = 9999999999999 WHERE id = 'muse_b'");
  const liveAccept = buildFriendRequestAcceptOps({
    requestId: 'fr_revoked_sender', fromMuseId: 'muse_b', toMuseId: 'muse_a',
    recipientApiKeyHash: 'hash-replacement', friendshipId: 'fs_live', createdAt: 42,
  }).map(runOp);
  gateChecks.push(['gate accept: live sender accepts and friendships',
    liveAccept[4] === 1 && liveAccept[5] === 1 &&
    scalar('SELECT status AS v FROM friend_requests WHERE id = ?', 'fr_revoked_sender') === 'accepted']);
  for (const [name, ok] of gateChecks) {
    if (ok) { passed++; console.log(`PASS ${name}`); }
    else { failed++; console.log(`FAIL ${name}`); }
  }
  gateExecTotal = gateChecks.length;
  db.close();
}
console.log(`\n${passed} passed, ${failed} failed, ${cases.length + gateChecksTotal + gateExecTotal} total`);
process.exitCode = failed === 0 ? 0 : 1;
