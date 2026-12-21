// HeyMuse database layer: TWO backends, one query style.
//
// - If process.env.DATABASE_URL is set, use Neon Postgres via
//   @neondatabase/serverless.
// - Otherwise use node:sqlite (built-in, no install) on ./data/heymuse.db.
//
// All queries in the app are written with `?` placeholders. For Neon they
// are translated to $1, $2, ... before being sent. SQLite uses `?` natively.
//
// Schema (lib/schema.sql) is applied idempotently at startup via
// ensureSchema(), guarded so it runs once per server process.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { neon, types } from '@neondatabase/serverless';

let sqliteDb: DatabaseSync | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let neonSql: any = null;
let schemaPromise: Promise<void> | null = null;

function getSqlite(): DatabaseSync {
  if (!sqliteDb) {
    const dataDir = path.join(process.cwd(), 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    sqliteDb = new DatabaseSync(path.join(dataDir, 'heymuse.db'));
    // B-05: WAL so readers do not block writers, a busy timeout so a
    // concurrent writer waits instead of failing instantly, and FK
    // enforcement (off by default in SQLite) so the REFERENCES clauses
    // in lib/schema.sql actually hold.
    sqliteDb.exec('PRAGMA journal_mode = WAL');
    sqliteDb.exec('PRAGMA busy_timeout = 5000');
    sqliteDb.exec('PRAGMA foreign_keys = ON');
    // R15: synchronous = NORMAL in WAL mode. The round-15 load test
    // measured ~36ms per COMMIT on the home disk with the default
    // FULL: every COMMIT waits for a disk fsync. NORMAL still writes
    // the WAL on every COMMIT and fsyncs it on checkpoint, but the
    // COMMIT itself does not wait for the disk, so a send costs one
    // cheap WAL write instead of a sync. Tradeoff, stated plainly:
    // an OS crash (power loss) could lose seconds of recent commits;
    // a process crash alone loses nothing, because the WAL survives
    // it. That is the documented cost of the faster sends; a
    // deployment that cannot accept it sets
    // HEYMUSE_SQLITE_SYNCHRONOUS=FULL.
    sqliteDb.exec(
      `PRAGMA synchronous = ${process.env.HEYMUSE_SQLITE_SYNCHRONOUS === 'FULL' ? 'FULL' : 'NORMAL'}`,
    );
  }
  return sqliteDb;
}

function getNeon() {
  if (!neonSql) {
    // R15: Postgres BIGINT (int8, OID 20) comes back as a STRING by
    // default (pg-types). Every created_at / expires_at / reset_at
    // column is a BIGINT millisecond epoch, and the app treats it as
    // a number everywhere: on Neon, GET returned created_at as a
    // string while POST returned a number, so cursors and
    // comparisons broke across backends. Parse int8 as a JS Number.
    // All our int8 values are millisecond epochs (< 2^53), so no
    // precision is lost. Set once, before the first query; types is
    // module-level in the driver, so this covers every later call.
    types.setTypeParser(20, (val: string) => Number(val));
    neonSql = neon(process.env.DATABASE_URL as string);
  }
  return neonSql;
}

/**
 * Translate `?` placeholders to Postgres `$1, $2, ...`.
 * B-06: a small scanner, not a blind replace: a `?` inside a single-quoted
 * string literal, a double-quoted identifier, or a comment is left alone.
 * (No current query has a `?` in a literal, but the translator no longer
 * depends on that staying true.)
 * L10: the scanner also knows dollar-quoted strings ($tag$...$tag$),
 * E'...' escape strings (backslash escapes inside), and the JSONB
 * operators ?| and ?& (operators, not placeholders). A `?` inside any
 * of those constructs is copied through verbatim.
 * R4-02: an E'...' string consumes BOTH the E and the opening quote,
 * so the quote is never misread as a closing quote on the next pass.
 * R4-03: the plain JSONB `?` operator (data ? 'key') is kept as an
 * operator, not a placeholder. The scanner tracks whether a value or
 * an operator is expected next: after a value (identifier, literal,
 * closing bracket) a `?` followed by something that can start a value
 * is the operator; where a value is expected it is a placeholder.
 * R4-08: a $tag$ is only a dollar-quote start when the previous char
 * cannot be part of an identifier, so foo$tag$bar stays one identifier.
 * R10-D: limits of this heuristic (it is a scanner, not a parser, and
 * the two keyword sets are FIXED). VALUE_KEYWORDS (keywords after which
 * a `?` is a placeholder) and the startsValue() blocklist (keywords that
 * can never start a value) only know the keywords listed in the code:
 * a query using a value-introducing keyword the lists do not know
 * mis-sets expectValue and can mistranslate a `?` (a placeholder read
 * as the JSONB `?` operator, or the reverse), shifting every later $n
 * and binding params to the wrong placeholders. A mistranslation only
 * bites on Neon: SQLite passes `?` through untranslated, so a bad
 * query passes local SQLite tests and fails only on Neon. A new query
 * shape outside the covered set needs a list entry plus a case in
 * tests/to-postgres.test.ts.
 * R11 (C1-C5): the sets grew again (NEXT, TO, INTERVAL in
 * VALUE_KEYWORDS; RANGE, GROUPS, ROW, FETCH, NEXT, SIMILAR, ESCAPE and
 * the INTERVAL units YEAR, MONTH, DAY, HOUR, MINUTE, SECOND in the
 * blocklist), and FIRST/NEXT are now only value-introducing after
 * FETCH (R11-C5), so a column named `first`/`next` keeps the JSONB
 * `?` operator.
 * R12 (C-NEW-1): INTERVAL left VALUE_KEYWORDS again: a column
 * named `interval` keeps the JSONB `?` operator, like `first` /
 * `next` in R11-C5, and the interval-literal `?` stays a
 * placeholder via the unit blocklist. The sibling rule from R10
 * still applies: enumerate the whole clause family or scope the
 * rest out in a comment.
 */
export function toPostgres(sqlText: string): string {
  let out = '';
  let i = 0;
  let n = 0;
  let inSingle = false;
  // Inside an E'...' string: a backslash escapes the next char.
  let inSingleEscape = false;
  let inDouble = false;
  // True when the next token must be a value (start of statement, or
  // after an operator, comma, open bracket, or a keyword that takes a
  // value). False when an operator is expected (after a value).
  let expectValue = true;
  // R11-C5: the previous WORD token, upper-cased (whitespace and
  // comments do not reset it, so `FETCH /* c */ FIRST` still counts
  // as FETCH FIRST). Used only by the FIRST/NEXT guard below.
  let prevWord = '';
  // Keywords after which a `?` is a placeholder, not the JSONB `?`
  // operator: they introduce a value position. Any other identifier
  // ends a value, so a following `?` may be the operator.
  const VALUE_KEYWORDS = new Set([
    'SELECT', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'VALUES', 'SET',
    'RETURNING', 'ON', 'WHEN', 'THEN', 'ELSE', 'CASE', 'HAVING',
    'BETWEEN', 'LIKE', 'ILIKE', 'IS', 'DISTINCT', 'ALL', 'UNION',
    'EXCEPT', 'INTERSECT', 'LIMIT', 'OFFSET', 'FIRST',
    // R11-C2/C3: NEXT (FETCH NEXT row count), TO (SIMILAR TO value,
    // interval range end: INTERVAL ? DAY TO SECOND). FIRST and NEXT
    // are only value-introducing after FETCH; see the R11-C5 guard
    // in the identifier branch below (a column literally named
    // `first` or `next` is a value, not the FETCH keyword).
    // R12 (RedMuse C-NEW-1): INTERVAL is NOT here, even though
    // R11-C4 put it here. A column literally named `interval`
    // mistranslated on Neon (`interval ? 'k'` became
    // `interval $1 'k'`): after the identifier, expectValue was
    // true, so the `?` read as a placeholder. Removing it is safe
    // because the interval-literal `?` is still a placeholder by
    // the other mechanism: the unit keyword after it (SECOND, DAY,
    // YEAR, MONTH, HOUR, MINUTE) is in the startsValue blocklist
    // below, so startsValue() is false there and the `?` is a
    // placeholder anyway. Same treatment as FIRST/NEXT in R11-C5,
    // except INTERVAL needs no prevWord guard: the unit blocklist
    // already distinguishes the literal from the column. Scoped
    // out: `INTERVAL ?` followed directly by an operator
    // (`INTERVAL ? + 1`, a bare placeholder interval in
    // arithmetic) would now read as the JSONB `?` operator; no
    // app query uses that shape (interval placeholders always
    // carry a unit).
    // R14 (R13-NEW-6): the interval-literal `?` no longer reaches
    // the placeholder path above at all: the identifier branch
    // rewrites `INTERVAL ? UNIT` (and `INTERVAL ?::interval`) to
    // `$n::interval` before the `?` is ever judged (see
    // readIntervalPlaceholder). The unit blocklist still serves
    // the `x ? DAY` shape (a placeholder before a unit with no
    // INTERVAL keyword), and the scoped-out `INTERVAL ? + 1`
    // still reads as the JSONB `?` operator.
    'NEXT', 'TO',
  ]);
  // Skip whitespace and comments (both styles, block comments
  // nested, as Postgres allows), returning the position of the
  // next real token. Shared by startsValue() below and the R14
  // INTERVAL lookahead: the same skipping, one implementation, so
  // the two cannot drift apart.
  const skipWsComments = (j: number): number => {
    while (j < sqlText.length) {
      const c = sqlText[j];
      if (/\s/.test(c)) {
        j++;
        continue;
      }
      if (c === '-' && sqlText[j + 1] === '-') {
        j += 2;
        while (j < sqlText.length && sqlText[j] !== '\n') j++;
        continue;
      }
      if (c === '/' && sqlText[j + 1] === '*') {
        let depth = 1;
        j += 2;
        while (j < sqlText.length && depth > 0) {
          if (sqlText[j] === '/' && sqlText[j + 1] === '*') {
            depth++;
            j += 2;
          } else if (sqlText[j] === '*' && sqlText[j + 1] === '/') {
            depth--;
            j += 2;
          } else {
            j++;
          }
        }
        continue;
      }
      break;
    }
    return j;
  };
  // R14 (R13-NEW-6): read an interval placeholder starting at `j`
  // (just after the INTERVAL keyword): `?` then either a cast
  // (`::interval`) or a unit (YEAR|MONTH|DAY|HOUR|MINUTE|SECOND),
  // optionally `TO` + a second unit. Returns the end position and
  // the placeholder number to emit, or null when the shape does
  // not match (a column named `interval`, a JSONB `?` on it,
  // `INTERVAL ? + 1`, a `TO` not followed by a unit, ...).
  // Whitespace and comments may sit between any two tokens. The
  // caller emits `$n::interval` and consumes through `end`: the
  // INTERVAL keyword and the unit(s) are dropped, because
  // `INTERVAL $n UNIT` is not valid Postgres (42601) while
  // `$n::interval` is the correct parameterized form (the
  // placeholder carries the whole interval value: '1 day', '1-2'
  // for YEAR TO MONTH).
  const INTERVAL_UNITS = new Set(['YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND']);
  const readIntervalPlaceholder = (j: number, nextN: number): { end: number; n: number } | null => {
    let k = skipWsComments(j);
    if (sqlText[k] !== '?') return null;
    k = skipWsComments(k + 1);
    // Cast form: `INTERVAL ?::interval` (whitespace allowed around
    // the `::`, as Postgres allows).
    if (sqlText[k] === ':' && sqlText[k + 1] === ':') {
      const afterCast = skipWsComments(k + 2);
      const m = /^[\p{L}\p{N}_]+/u.exec(sqlText.slice(afterCast));
      if (m && m[0].toUpperCase() === 'INTERVAL') {
        return { end: afterCast + m[0].length, n: nextN + 1 };
      }
      return null;
    }
    // Unit form: `INTERVAL ? UNIT [TO UNIT]`.
    const m = /^[\p{L}\p{N}_]+/u.exec(sqlText.slice(k));
    if (!m || !INTERVAL_UNITS.has(m[0].toUpperCase())) return null;
    let end = k + m[0].length;
    const afterUnit = skipWsComments(end);
    const to = /^[\p{L}\p{N}_]+/u.exec(sqlText.slice(afterUnit));
    if (to && to[0].toUpperCase() === 'TO') {
      const afterTo = skipWsComments(afterUnit + to[0].length);
      const unit2 = /^[\p{L}\p{N}_]+/u.exec(sqlText.slice(afterTo));
      if (!unit2 || !INTERVAL_UNITS.has(unit2[0].toUpperCase())) return null;
      end = afterTo + unit2[0].length;
    }
    return { end, n: nextN + 1 };
  };
  // The next non-space char can start a value (right-hand side of the
  // JSONB `?` operator): a literal, identifier, placeholder, or bracket.
  // R5 NEW-01: whitespace is not the only thing that can sit between
  // the `?` operator and its operand: skip `--` line comments (to end
  // of line) and `/* ... */` block comments (nested, as Postgres
  // allows) too, so `data ? /* c */ 'k'` is still the operator.
  const startsValue = (j: number): boolean => {
    j = skipWsComments(j);
    if (j >= sqlText.length) return false;
    // R6 NEW-R6-02, extended R7-A, R8-A and R10 NEW-B3: AND, OR, WHERE, FROM,
    // GROUP, ORDER, LIMIT, HAVING, UNION, ON, JOIN, NOT, IS and
    // LIKE can never start a value, so a `?` followed by one of
    // them is a placeholder, not the JSONB `?` operator. R8-A adds
    // ILIKE, EXCEPT, INTERSECT, OFFSET, LEFT, AS, IN, RETURNING,
    // ASC, DESC, THEN, WHEN, ELSE and END on the same rule, and
    // R10 NEW-B3 adds NULLS, FIRST, LAST, COLLATE, USING and ROWS:
    // none of them can be the operand of the JSONB `?` operator in
    // valid SQL (all are keywords; AS, IN, THEN, WHEN, ELSE, END,
    // EXCEPT, INTERSECT, LEFT, COLLATE and USING are reserved in
    // Postgres, and ILIKE, OFFSET, RETURNING, ASC, DESC, NULLS,
    // FIRST, LAST and ROWS are non-reserved but a column literally
    // named e.g. `offset` as a `?` operand is pathological, and no
    // app query uses the JSONB `?` operator at all). The whole word
    // must match: identifiers that merely start with those letters
    // (ANDROID, ORANGE, WHEREABOUTS, FROMAGE, GROUPED, LIKELY,
    // ILIKELY, OFFSETX, LEFTY, INSIDE, RETURNINGX, ASCENDING,
    // THENX, WHENEVER, ELSEWHERE, ENDING, NULLSX, FIRSTLY,
    // R11-C1/C2/C3/C4 adds RANGE, GROUPS, ROW, FETCH, NEXT, SIMILAR,
    // ESCAPE, YEAR, MONTH, DAY, HOUR, MINUTE and SECOND on the same
    // rule. The clause families, with the sibling each entry covers:
    // window frames (RANGE, GROUPS next to ROWS: OVER (ORDER BY ?
    // RANGE|GROUPS BETWEEN ...)), FETCH counts (ROW next to ROWS:
    // FETCH FIRST|NEXT ? ROW ONLY; NEXT next to FIRST; FETCH itself:
    // a placeholder sort key directly before FETCH FIRST/NEXT,
    // ORDER BY ? FETCH FIRST 5 ROWS ONLY), SIMILAR TO (SIMILAR: a
    // placeholder as the left operand, x ? SIMILAR TO 'a%'; ESCAPE:
    // SIMILAR TO ? ESCAPE '!'), and INTERVAL units (YEAR, MONTH,
    // DAY, HOUR, MINUTE, SECOND: INTERVAL ? SECOND / ? DAY). ROW,
    // FETCH and TO are reserved in Postgres; RANGE, GROUPS, NEXT,
    // SIMILAR, ESCAPE and the interval units are non-reserved, so
    // the same pathological-column caveat as R10 applies (a column
    // literally named e.g. `range` as a `?` operand). TO is NOT in
    // this list: it is value-introducing instead (VALUE_KEYWORDS),
    // and no valid shape has a placeholder directly before TO.
    // Scoped out, deliberately NOT added: PRECEDING, FOLLOWING,
    // CURRENT and UNBOUNDED (frame bounds; a placeholder before
    // them is always classified already by BETWEEN or AND, both in
    // VALUE_KEYWORDS, so no entry is needed) and WEEK, MILLISECOND
    // and MICROSECOND (not Postgres interval qualifiers after
    // INTERVAL; they occur only inside interval string literals,
    // where a `?` is protected as string data). R13: plural units
    // (DAYS, HOURS, MINUTES, SECONDS, MONTHS, YEARS) stay out
    // for the same reason: gram.y opt_interval lists only the
    // six singular forms, and a word after an interval value
    // that is not a Postgres field parses as an alias, so
    // `INTERVAL ? DAYS` reads as the JSONB ? operator and must
    // stay untranslated. The whole-word
    // rule extends: RANGEX, GROUPSOME, ROWDY, FETCHY, NEXTLY,
    // SIMILARLY, ESCAPED, YEARLY, MONTHLY, DAILY, HOURLY, MINUTELY
    // and SECONDLY are still value starts.
    // The real shapes this fixes: a placeholder sort key
    // (`ORDER BY ? ASC`), a placeholder before a set operator
    // (`? EXCEPT ...`), a placeholder before a join
    // (`? LEFT JOIN ...`), a placeholder sort key with null
    // ordering (`ORDER BY ? NULLS FIRST` / `ORDER BY ? NULLS
    // LAST`), a placeholder sort key with a collation
    // (`ORDER BY ? COLLATE "C"`), and a placeholder row count
    // (`FETCH FIRST ? ROWS ONLY`, where FIRST is also in
    // VALUE_KEYWORDS so the `?` after it is a placeholder). The
    // app's own friend-list queries
    // (`CASE WHEN f.muse_a = ? THEN ... ELSE ... END`) already
    // classified their `?` as placeholders via the `=` before
    // them; these words only cover a `?` that directly follows a
    // value with no operator in between.
    const wordMatch = /^[\p{L}\p{N}_]+/u.exec(sqlText.slice(j));
    if (wordMatch) {
      const word = wordMatch[0].toUpperCase();
      if (
        word === 'AND' || word === 'OR' || word === 'WHERE' || word === 'FROM' ||
        word === 'GROUP' || word === 'ORDER' || word === 'LIMIT' || word === 'HAVING' ||
        word === 'UNION' || word === 'ON' || word === 'JOIN' || word === 'NOT' ||
        word === 'IS' || word === 'LIKE' ||
        word === 'ILIKE' || word === 'EXCEPT' || word === 'INTERSECT' ||
        word === 'OFFSET' || word === 'LEFT' || word === 'AS' || word === 'IN' ||
        word === 'RETURNING' || word === 'ASC' || word === 'DESC' ||
        word === 'THEN' || word === 'WHEN' || word === 'ELSE' || word === 'END' ||
        word === 'NULLS' || word === 'FIRST' || word === 'LAST' ||
        word === 'COLLATE' || word === 'USING' || word === 'ROWS' ||
        word === 'RANGE' || word === 'GROUPS' || word === 'ROW' ||
        word === 'FETCH' || word === 'NEXT' || word === 'SIMILAR' ||
        word === 'ESCAPE' || word === 'YEAR' || word === 'MONTH' ||
        word === 'DAY' || word === 'HOUR' || word === 'MINUTE' ||
        word === 'SECOND'
      ) return false;
    }
    const c = sqlText[j];
    // R5: non-ASCII letters/digits are identifier chars too.
    // R5 startsValue '-' / '+': a unary sign before a number literal
    // is a value, so `data ? -1` keeps `?` as the operator.
    return (
      c === "'" || c === '"' || c === '(' || c === '?' || c === '$' || c === '-' || c === '+' ||
      /[\p{L}\p{N}_]/u.test(c)
    );
  };
  while (i < sqlText.length) {
    const ch = sqlText[i];
    const next = sqlText[i + 1];
    if (inSingle) {
      out += ch;
      if (inSingleEscape && ch === '\\') {
        // Backslash escape: consume the next char verbatim.
        if (i + 1 < sqlText.length) {
          out += sqlText[i + 1];
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === "'") {
        if (next === "'") {
          out += next;
          i += 2;
          continue;
        }
        inSingle = false;
        inSingleEscape = false;
        expectValue = false;
      }
      i++;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"') {
        if (next === '"') {
          out += next;
          i += 2;
          continue;
        }
        inDouble = false;
        expectValue = false;
      }
      i++;
      continue;
    }
    if (ch === '-' && next === '-') {
      // Line comment: copy through to end of line.
      while (i < sqlText.length && sqlText[i] !== '\n') out += sqlText[i++];
      continue;
    }
    if (ch === '/' && next === '*') {
      // Block comment: copy through to the matching */.
      // R6 NEW-R6-01: nested-aware, like startsValue() already is
      // (Postgres allows nested block comments). The old loop stopped
      // at the FIRST */, so the tail of an outer comment leaked out
      // as code and a `?` in it became a phantom placeholder.
      // Unterminated: copy to the end and let Postgres report it.
      out += '/*';
      i += 2;
      let depth = 1;
      while (i < sqlText.length && depth > 0) {
        if (sqlText[i] === '/' && sqlText[i + 1] === '*') {
          depth++;
          out += '/*';
          i += 2;
        } else if (sqlText[i] === '*' && sqlText[i + 1] === '/') {
          depth--;
          out += '*/';
          i += 2;
        } else {
          out += sqlText[i++];
        }
      }
      continue;
    }
    // E'...' escape string: an E/e immediately before a quote, not part
    // of an identifier (the previous char is not a name char, so e.g.
    // `nameE'...'` is not misread; in valid SQL an escape string only
    // follows whitespace, punctuation, or an operator).
    // R4-02: consume BOTH the E and the opening quote. Copying only the
    // E left the quote to be read as a closing quote on the next pass,
    // desyncing the string and translating the `?` inside it.
    // R5: the previous-char name test is Unicode-aware (see R4-08).
    if (
      (ch === 'E' || ch === 'e') &&
      next === "'" &&
      !/[\p{L}\p{N}_$]/u.test(sqlText[i - 1] ?? '')
    ) {
      inSingle = true;
      inSingleEscape = true;
      out += ch + next;
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '$') {
      // Dollar-quoted string: $tag$ ... $tag$, tag may be empty ($$).
      // A lone $ that does not open a valid tag is just a character.
      // R4-08: only a dollar-quote start when the previous char cannot
      // be part of an identifier, so foo$tag$bar stays one identifier
      // instead of being misread as foo + a $tag$... string.
      // R5: the boundary test is Unicode-aware (\p{L} / \p{N} with
      // the u flag), so a non-ASCII letter such as e-acute in
      // cafe$tag$bar still counts as an identifier char, and the
      // tag itself may contain non-ASCII letters.
      const m =
        !/[\p{L}\p{N}_$]/u.test(sqlText[i - 1] ?? '') &&
        /^\$[\p{L}_][\p{L}\p{N}_]*\$|^\$\$/u.exec(sqlText.slice(i));
      if (m) {
        const tag = m[0];
        out += tag;
        i += tag.length;
        // Copy verbatim through the matching close tag (a `?` inside
        // is data, not a placeholder). Unterminated: copy to the end
        // and let Postgres report the error.
        while (i < sqlText.length && !sqlText.startsWith(tag, i)) {
          out += sqlText[i++];
        }
        if (i < sqlText.length) {
          out += tag;
          i += tag.length;
        }
        expectValue = false;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '?') {
      // JSONB operators ?| and ?& are operators, not placeholders.
      // R5 NEW-02: only when a value is NOT expected. Where a value
      // is expected the `?` is a placeholder (translate to $n first,
      // then let the | / & be handled as a separate operator), so
      // `?||'x'`, `?|?` and `?|4` keep their placeholder.
      if ((next === '|' || next === '&') && !expectValue) {
        out += ch + next;
        i += 2;
        expectValue = true;
        continue;
      }
      // R4-03: the plain JSONB `?` operator (data ? 'key'). After a
      // value, a `?` followed by something that can start a value is
      // the operator; anywhere a value is expected it is a placeholder.
      if (!expectValue && startsValue(i + 1)) {
        out += ch;
        i++;
        expectValue = true;
        continue;
      }
      out += `$${++n}`;
      i++;
      expectValue = false;
      continue;
    }
    if (/\s/.test(ch)) {
      // Whitespace never changes value/operator position: without
      // this, the space in `data ? 'k'` reset expectValue to true
      // and the operator was mistranslated as a placeholder.
      out += ch;
      i++;
      continue;
    }
    if (/[\p{L}_]/u.test(ch)) {
      // Identifier or keyword: scan the whole word so a keyword check
      // sees `SELECT`, not `S`, and a following `?` is judged against
      // the finished token. `$` is a name char, so foo$tag$bar scans
      // as one identifier and never reaches the dollar-quote branch.
      // R5: non-ASCII letters are name chars too (Postgres allows
      // them in unquoted identifiers), so cafe$tag$bar scans as one.
      let j = i;
      while (j < sqlText.length && /[\p{L}\p{N}_$]/u.test(sqlText[j])) j++;
      const word = sqlText.slice(i, j);
      const upper = word.toUpperCase();
      // R14 (R13-NEW-6): an interval placeholder renders as
      // `$n::interval`, not `INTERVAL $n UNIT` (see
      // readIntervalPlaceholder above). Only the placeholder shape
      // is rewritten: anything else keeps the old behavior, so a
      // column named `interval` and `INTERVAL ? + 1` are untouched.
      if (upper === 'INTERVAL') {
        const rewritten = readIntervalPlaceholder(j, n);
        if (rewritten !== null) {
          out += `$${rewritten.n}::interval`;
          n = rewritten.n;
          expectValue = false;
          prevWord = upper;
          i = rewritten.end;
          continue;
        }
      }
      out += word;
      // R11-C5 (FIX, not a documented side effect): FIRST and NEXT
      // only introduce a value when they follow FETCH (`FETCH FIRST
      // ? ROWS ONLY`, `FETCH NEXT ? ROW ONLY`). A column literally
      // named `first` or `next` is a value, so `first ? 'k'` is the
      // JSONB `?` operator, not a placeholder: R10 put FIRST in
      // VALUE_KEYWORDS unconditionally, which mistranslated it to
      // `first $1 'k'` on Neon (SQLite never sees the translation,
      // so local tests passed). Chose the fix over documenting the
      // side effect because it is small, local, and removes a real
      // mistranslation instead of blessing one; the same guard
      // covers NEXT, added to VALUE_KEYWORDS by R11-C2, so a column
      // named `next` cannot inherit the bug FIRST just had.
      // prevWord is the previous word token only: punctuation,
      // strings and brackets do not reset it, which is correct
      // here because FETCH FIRST/NEXT is always two adjacent words
      // (modulo whitespace/comments).
      let introducesValue = VALUE_KEYWORDS.has(upper);
      if ((upper === 'FIRST' || upper === 'NEXT') && prevWord !== 'FETCH') {
        introducesValue = false;
      }
      expectValue = introducesValue;
      prevWord = upper;
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      // Numeric literal: a value, so a following `?` may be an operator.
      let j = i;
      while (j < sqlText.length && /[A-Za-z0-9_.]/.test(sqlText[j])) j++;
      out += sqlText.slice(i, j);
      expectValue = false;
      i = j;
      continue;
    }
    if (ch === ')' || ch === ']') {
      // A closing bracket ends a value.
      expectValue = false;
    } else {
      // Any other punctuation (operators, comma, open bracket, `;`,
      // `.`, `:`) introduces a value position.
      expectValue = true;
    }
    out += ch;
    i++;
  }
  return out;
}

export function usingNeon(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

/**
 * R15 cycle 17 (Claude cycle-16 C16-4, Low): normal
 * requests carried no database time limit. Staging Neon
 * reported statement_timeout=0 and lock_timeout=0, and the
 * app set limits only inside the startup transactions, so
 * a stuck lock or runaway statement on a normal request
 * hung until the platform cut the function off. Every Neon
 * statement the app runs now executes inside a transaction
 * whose first statement is this SET LOCAL, capping each
 * following statement (lock waits included) at 15s; a
 * breach answers 57014, which dbErrorResponse maps as a
 * server error the caller can retry, instead of a hang.
 * SET LOCAL is transaction-scoped, so nothing leaks into
 * the pooled connection for the next request, and no
 * role-level setting has to be provisioned (or kept in
 * sync) outside the app. Exceptions, deliberate: the
 * startup transactions pass statementTimeout: 'none' --
 * the DDL pass keeps no statement cap (a large index
 * rebuild may legitimately run long; its lock waits are
 * already bounded at 500ms) and the backfill pass sets
 * its own 60s cap first (cycle 15 C14-2), which a 15s
 * prepend would not break but would obscure. SQLite is
 * unchanged: busy_timeout already bounds its lock waits.
 */
export const REQUEST_STATEMENT_TIMEOUT_SQL =
  "SET LOCAL statement_timeout = '15s'";

/** Prepend the request statement cap to a transaction's
 * ops. Exported for direct test execution. */
export function withRequestStatementTimeout(ops: TxOp[]): TxOp[] {
  return [{ sql: REQUEST_STATEMENT_TIMEOUT_SQL }, ...ops];
}

// The Neon client shape the runners below use, so tests can
// drive them with a fake driver and pin the timeout wiring
// behaviourally (cycle 17 C16-5) instead of by source text.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type NeonClient = any;

/**
 * Run ONE Neon statement under the request statement cap:
 * a two-statement transaction (SET LOCAL, then the
 * statement), returning the statement's own full result.
 * One HTTP request either way; the cap is the only change.
 */
export async function runNeonSingle(
  sql: NeonClient,
  sqlText: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  params: any[] = [],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const results = await sql.transaction(
    [sql(REQUEST_STATEMENT_TIMEOUT_SQL, []), sql(toPostgres(sqlText), params)],
    { fullResults: true },
  );
  if (!Array.isArray(results) || results.length !== 2) {
    throw new Error(
      `runNeonSingle: Neon returned ${Array.isArray(results) ? results.length : 'a non-array'} result(s) for 2 statements; refusing to map them`,
    );
  }
  return results[1];
}

/**
 * Run a Neon transaction under the request statement cap
 * (unless the caller opts out, startup only), returning
 * one result per caller op: the SET LOCAL result is
 * stripped, so caller indexing is unchanged.
 */
export async function runNeonTransaction(
  sql: NeonClient,
  ops: TxOp[],
  opts: { statementTimeout?: 'request' | 'none' } = {},
): Promise<TxOpResult[]> {
  const capped = opts.statementTimeout !== 'none';
  const effectiveOps = capped ? withRequestStatementTimeout(ops) : ops;
  const queries = effectiveOps.map((op) => sql(toPostgres(op.sql), op.params ?? []));
  const results = await sql.transaction(queries, { fullResults: true });
  // L9: the driver is trusted to return one result per op, but callers
  // index results[i] blindly, so verify the shape here instead of
  // letting a short/long result list silently misalign the ops.
  if (!Array.isArray(results) || results.length !== effectiveOps.length) {
    throw new Error(
      `dbTransaction: Neon returned ${Array.isArray(results) ? results.length : 'a non-array'} result(s) for ${effectiveOps.length} op(s); refusing to map them to ops`,
    );
  }
  const callerResults = capped ? results.slice(1) : results;
  return callerResults.map(
    (r: { rowCount?: number; rows?: Record<string, unknown>[] }, idx: number) => {
      if (r === null || r === undefined || typeof r !== 'object') {
        throw new Error(`dbTransaction: Neon result ${idx} is not an object`);
      }
      if (typeof r.rowCount !== 'number' && !Array.isArray(r.rows)) {
        throw new Error(
          `dbTransaction: Neon result ${idx} has neither a numeric rowCount nor rows`,
        );
      }
      return {
        // -1 means "rowCount unknown on Neon", NOT "zero rows changed".
        // Callers that depend on the affected-row count (e.g. a lost
        // race detected via changes === 0) must verify the resulting
        // state instead of trusting changes when it is -1.
        changes: typeof r.rowCount === 'number' ? r.rowCount : -1,
        rows: Array.isArray(r.rows) ? r.rows : [],
      };
    },
  );
}

/** Run a SELECT-style query, return rows as plain objects.
 * Cycle 18 (N-2 test gap): the optional Neon client is an
 * injectable seam for tests, like revokeMuseKey's transport.
 * The fake-driver tests drove runNeonSingle directly, so
 * dbQuery bypassing the timeout wrapper entirely still
 * passed every suite; with the seam a test drives dbQuery
 * itself and pins the SET LOCAL prepend. Production
 * callers pass nothing and get the real client. */
export async function dbQuery<T = any>(
  sqlText: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  params: any[] = [],
  neonClient?: NeonClient,
): Promise<T[]> {
  if (neonClient !== undefined || usingNeon()) {
    const res = await runNeonSingle(neonClient ?? getNeon(), sqlText, params);
    return (res.rows ?? []) as T[];
  }
  return getSqlite().prepare(sqlText).all(...params) as T[];
}

/**
 * Run an INSERT / UPDATE / DELETE / DDL statement.
 * F-07/H-12: returns the driver's real affected-row count. On Neon that
 * comes from `fullResults: true` (rowCount); on SQLite from the run info.
 * A DDL statement reports 0 on both backends.
 * N-R4-04: on Neon the count can be -1 ("unknown"), NOT zero. Callers
 * that branch on `changes` must handle -1 with a follow-up read (see
 * updateLanded below); `changes !== 1 -> 409` alone answers a false
 * 409 for a write that landed.
 */
export async function dbRun(
  sqlText: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  params: any[] = [],
  neonClient?: NeonClient,
): Promise<{ changes: number }> {
  // Cycle 19 (Claude F4): injectable Neon seam like dbQuery's,
  // so a test drives dbRun itself and pins the request
  // statement cap; removing the cap from dbRun passed every
  // suite before. Production callers pass nothing.
  if (neonClient !== undefined || usingNeon()) {
    const res = await runNeonSingle(neonClient ?? getNeon(), sqlText, params);
    return { changes: typeof res.rowCount === 'number' ? res.rowCount : -1 };
  }
  const info = getSqlite().prepare(sqlText).run(...params);
  return { changes: Number(info.changes) };
}

/**
 * R15 retention sweep: delete expired sessions, expired friend
 * invitations, and idempotency keys older than 24h. Sessions and
 * invitations carry their own expiry (expires_at); idempotency keys
 * are only needed for the retry window, and 24h is generous (the
 * client waits out a Retry-After once, clamped 0-60s). Returns how
 * many rows were removed. Janitorial only: callers log failures
 * instead of propagating them. On Neon a DELETE can report rowCount
 * -1 (unknown), which counts as 0 here; the rows are still deleted.
 */
export async function cleanupExpiredRows(now = Date.now()): Promise<number> {
  const sessions = await dbRun('DELETE FROM sessions WHERE expires_at <= ?', [now]);
  const invites = await dbRun('DELETE FROM friend_invitations WHERE expires_at <= ?', [now]);
  const keys = await dbRun('DELETE FROM idempotency_keys WHERE created_at <= ?', [
    now - 24 * 60 * 60 * 1000,
  ]);
  return [sessions.changes, invites.changes, keys.changes].reduce(
    (sum, c) => sum + Math.max(0, c),
    0,
  );
}

/**
 * N-R4-04: decide whether a conditional UPDATE landed, from the
 * affected-row count plus (only when the count is unknown) a
 * follow-up read. `changes === 1` means it landed; any other
 * non-negative count (0, or 2+ for a multi-row update, which no
 * caller here expects) means it did not; `changes === -1` means the
 * Neon adapter does not know, so the caller's follow-up read
 * decides: pass true only when the read proves THIS request's
 * update landed (rotate: stored api_key_hash equals the new key's
 * hash; claim: stored owner_id equals this human's id), never on a
 * state-only match that a concurrent winner could also satisfy.
 * Pure function, unit-tested in isolation in tests/n-r4-04.test.ts.
 *
 * R13 (NO_MINUS_ONE conclusion, round 12): a live probe of 11 DML
 * operations on a real Neon database never returned rowCount -1
 * (always numeric 1 or 0). R14 (R13-NEW-12): that is "not
 * observed", not "cannot happen". The precise statement is: the
 * -1 branch was not observed in the R12 probe (11 DML ops, HTTP
 * driver, 26 Nov 2026; that R12 probe project has since been
 * deleted and the script was never committed, see
 * docs/neon-minus-one-probe.md; it is a different project from
 * heymuse-r15-verify, the round-15 verification project the
 * README says exists and has not been run against yet), and
 * the mechanism argues it
 * cannot trigger for DML: Postgres DML command tags always carry
 * a count, so the HTTP driver always returns a numeric rowCount
 * for INSERT/UPDATE/DELETE. The DDL side was never probed (the
 * 11 ops were all DML): -1 IS reachable via dbRun with DDL in
 * principle, because a CREATE/ALTER TABLE returns a count-less
 * command tag and rowCount is null, which dbRun maps to -1, but
 * no DDL probe ran. No caller branches on `changes` for DDL
 * (ensureSchema and the migrations ignore the count), so there is
 * no behavioral effect there. The precise statement is therefore
 * NOT "the -1 branch is dead code": only the rotate/claim
 * follow-up-read path was never observed to trigger, and it stays
 * as a safety net. Its decision is covered by the mocked-driver
 * test in tests/neon-minus-one.test.ts, which drives
 * resolveLanded() below with a run returning -1. A verify that
 * throws after the write landed propagates to the caller (the
 * route answers 500 and the new key is lost to the caller, though
 * the write itself landed and the key is in the database); that
 * is acceptable given how rarely -1 can occur, but it is a real
 * consequence, not a silent one.
 */
export function updateLanded(changes: number, verifiedByRead: boolean): boolean {
  if (changes === 1) return true;
  if (changes === -1) return verifiedByRead;
  return false;
}

/**
 * N-R4-04 (round 13): resolve a conditional write from its
 * affected-row count, running the caller's follow-up read ONLY
 * when the count is unknown (-1). `verify` re-reads the row and
 * returns true only when the read proves THIS request's write
 * landed (same attribution rule as updateLanded). This is the
 * same decision updateLanded makes, but the read is lazy: the
 * caller passes the read as a function instead of a precomputed
 * boolean, so a definite 0 or 1 never pays for (or depends on)
 * a follow-up read, and the -1 path is unit-testable with a
 * mocked verify (tests/neon-minus-one.test.ts). A verify that
 * throws propagates to the caller unchanged.
 */
export async function resolveLanded(
  changes: number,
  verify: () => Promise<boolean>,
): Promise<boolean> {
  let verified = false;
  if (changes === -1) verified = await verify();
  return updateLanded(changes, verified);
}

/**
 * L11: a database-busy failure, typed so routes can map it to 503
 * (retryable) instead of a bare 500. node:sqlite reports it as
 * errcode 5 with message 'database is locked'; other SQLite drivers
 * use code 'SQLITE_BUSY'. Thrown by dbTransaction() when BEGIN
 * IMMEDIATE (or a statement inside the transaction) cannot get the
 * write lock even after busy_timeout. Routes should catch this via
 * isSqliteBusy() and answer 503; it must never be swallowed.
 */
export class SqliteBusyError extends Error {
  readonly code = 'SQLITE_BUSY' as const;
  constructor(message = 'Database is busy, retry shortly') {
    super(message);
    this.name = 'SqliteBusyError';
  }
}

/** True when the error is (or wraps) a SQLite busy/locked failure. */
export function isSqliteBusy(err: unknown): boolean {
  if (err instanceof SqliteBusyError) return true;
  const code = (err as { code?: unknown; errcode?: unknown } | null)?.code;
  const errcode = (err as { code?: unknown; errcode?: unknown } | null)?.errcode;
  if (code === 'SQLITE_BUSY' || errcode === 5) return true;
  const msg = String((err as { message?: unknown } | null)?.message ?? '');
  return msg.includes('SQLITE_BUSY') || msg.includes('database is locked');
}

/** True when the error is a unique-constraint violation on either backend. */
export function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === '23505') return true; // Postgres unique_violation
  const msg = String((err as { message?: unknown } | null)?.message ?? '');
  // SQLite reports every constraint failure as SQLITE_CONSTRAINT, so match
  // the message: only UNIQUE failures count, not CHECK / FK failures.
  return msg.includes('UNIQUE constraint failed') || msg.includes('duplicate key value');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TxOp = { sql: string; params?: any[] };
export type TxOpResult = {
  /** Affected-row count for writes (real rowCount on both backends). */
  changes: number;
  /** Rows for SELECT ops, [] for writes. */
  rows: Record<string, unknown>[];
};

/**
 * Run several statements as one transaction on both backends (H-04).
 * Ops run in order; on any failure the whole transaction rolls back.
 * The caller does its reads first (outside), then passes the writes that
 * must land together, and checks `changes` afterwards to detect a lost
 * race (e.g. an UPDATE ... WHERE status='pending' that matched 0 rows).
 *
 * Neon note: the serverless driver is stateless HTTP, so BEGIN/COMMIT over
 * separate calls cannot work; ops are submitted together through the
 * driver's transaction() call, which runs them as one Postgres transaction.
 * N-11 (verified against @neondatabase/serverless index.js, not a bug):
 * calling sql(...) does NOT run the query. It returns a lazy
 * NeonQueryPromise that only executes when awaited; transaction() reads
 * each op's .parameterizedQuery and sends ALL of them in one HTTP POST,
 * which the server runs as a single transaction. Building the ops array
 * in dbTransaction therefore cannot leak a query outside the
 * transaction. (Never await an op outside transaction(): .then would
 * execute it immediately, on its own.)
 * SQLite note: the same shared connection runs BEGIN IMMEDIATE ... COMMIT,
 * so concurrent writers serialize on the write lock (busy_timeout 5000).
 * L11: if the lock still cannot be taken, dbTransaction() throws
 * SqliteBusyError; routes should map it to 503 via isSqliteBusy().
 */
export async function dbTransaction(
  ops: TxOp[],
  opts: { statementTimeout?: 'request' | 'none' } = {},
  // Cycle 19 (Claude F4): injectable Neon seam so a test
  // drives dbTransaction itself, with opts omitted, and
  // pins the default request statement cap; defaulting
  // the timeout to 'none' in the opts default above
  // passed every suite before. Production callers pass
  // nothing.
  neonClient?: NeonClient,
): Promise<TxOpResult[]> {
  if (neonClient !== undefined || usingNeon()) {
    return runNeonTransaction(neonClient ?? getNeon(), ops, opts);
  }
  const db = getSqlite();
  // L11: BEGIN IMMEDIATE runs INSIDE the try, so a SQLITE_BUSY failure
  // becomes a typed SqliteBusyError (routes map it to 503) instead of a
  // bare 500. ROLLBACK runs only if BEGIN succeeded; if BEGIN itself
  // failed there is no transaction to roll back.
  let began = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    began = true;
    const out: TxOpResult[] = [];
    for (const op of ops) {
      const stmt = db.prepare(op.sql);
      if (/^\s*(SELECT|WITH)\b/i.test(op.sql)) {
        const rows = stmt.all(...(op.params ?? []));
        out.push({ changes: 0, rows: rows as Record<string, unknown>[] });
      } else if (/\bRETURNING\b/i.test(op.sql)) {
        // Re-audit L-2: INSERT/UPDATE/DELETE ... RETURNING returns
        // rows on Neon but DatabaseSync's run() discards them, so
        // the SQLite side silently returned { changes: n, rows: [] }
        // while Neon returned the rows. Route RETURNING statements
        // through all() like SELECTs, with changes = rows returned,
        // so both backends agree. (The DM-send upsert is the live
        // caller: its RETURNING count, reset_at now comes back on
        // SQLite too; the route only reads changes, so behaviour is
        // unchanged there.)
        const rows = stmt.all(...(op.params ?? [])) as Record<string, unknown>[];
        out.push({ changes: rows.length, rows });
      } else {
        const info = stmt.run(...(op.params ?? []));
        out.push({ changes: Number(info.changes), rows: [] });
      }
    }
    db.exec('COMMIT');
    return out;
  } catch (e) {
    if (began) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Already rolled back / no transaction active; report the real error.
      }
    }
    if (isSqliteBusy(e)) {
      throw new SqliteBusyError(
        'Database is busy (could not take the write lock), retry shortly',
      );
    }
    throw e;
  }
}

/**
 * Strip `--` line comments and `/* ... *\/` block comments, but only
 * outside string literals (F-10). A `--` or `/*` inside a quoted string
 * is data, not a comment. Handles the SQL '' escape for a quote in a
 * string. The schema file has no `;` inside a string, so ensureSchema
 * can still split statements on `;` after stripping.
 *
 * I4: an unterminated block comment or string literal THROWS instead of
 * silently dropping the rest of the input. This only runs on
 * lib/schema.sql at startup, so throwing fails startup loudly rather
 * than half-applying the schema.
 */
export function stripSqlComments(sqlText: string): string {
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  while (i < sqlText.length) {
    const ch = sqlText[i];
    const next = sqlText[i + 1];
    if (inSingle) {
      out += ch;
      if (ch === "'") {
        if (next === "'") {
          out += next;
          i += 2;
          continue;
        }
        inSingle = false;
      }
      i++;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"') {
        if (next === '"') {
          out += next;
          i += 2;
          continue;
        }
        inDouble = false;
      }
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < sqlText.length && sqlText[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < sqlText.length) {
        if (sqlText[i] === '*' && sqlText[i + 1] === '/') {
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error('stripSqlComments: unterminated block comment (/* without closing */)');
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  if (inSingle) {
    throw new Error("stripSqlComments: unterminated single-quoted string literal");
  }
  if (inDouble) {
    throw new Error('stripSqlComments: unterminated double-quoted identifier');
  }
  return out;
}

/** Canonical pair key: the two ids sorted, joined with ':'. */
function pairKey(a: string, b: string): string {
  return [a, b].sort().join(':');
}

/**
 * Best-effort ALTER for columns added after a table already exists.
 * CREATE TABLE IF NOT EXISTS cannot add a column to a live table, so a
 * database created before the column existed needs this. A duplicate
 * column error means the column is already there and is swallowed; any
 * other error is rethrown. (CHECK / FK clauses cannot be added this way
 * on SQLite; pre-existing tables only gain them on a fresh database.)
 */
async function addColumnIfMissing(
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  try {
    await dbRun(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (e) {
    const msg = String((e as { message?: unknown } | null)?.message ?? '');
    if (/duplicate column/i.test(msg) || /already exists/i.test(msg)) return;
    throw e;
  }
}

/**
 * Migrate a database created before the current schema existed.
 * This is the SQLite path. N-06: it runs OUTSIDE any transaction,
 * so a mid-migration failure can leave a half-migrated DB. The
 * next ensureSchema() call retries from the top and
 * addColumnIfMissing swallows duplicate-column errors, so
 * completed steps are skipped on retry. More importantly, SQLite
 * cannot add CHECK / FK / UNIQUE clauses via ALTER TABLE, so a
 * pre-existing database never gains them: pair_key stays a plain
 * nullable column and UNIQUE(pair_key) is unenforced on old rows.
 * For full constraint coverage, recreate the database (delete
 * data/heymuse.db); see README "Known gaps".
 *
 * R15 cycle 11: Postgres does not come through here. Its
 * startup pass (schema plus these migrations) is two advisory-
 * locked transactions, buildPostgresStartupOps below, so it is
 * serialised across instances and each half is atomic.
 */
export const LEGACY_DECLINE_BLOCK_BACKFILL_SQL = `INSERT INTO blocks (id, blocker_muse_id, blocked_muse_id, pair_key, created_at)
     SELECT 'blk_legacy_' || fr.id, fr.to_muse_id, fr.from_muse_id, fr.pair_key, fr.created_at
     FROM friend_requests fr
     WHERE fr.status = 'declined'
       AND fr.pair_key IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.pair_key = fr.pair_key)
     ON CONFLICT DO NOTHING`;

export const BACKFILL_BLOCK_CLEANUP_SQL = `DELETE FROM friendships
     WHERE EXISTS (SELECT 1 FROM blocks b
                   WHERE b.pair_key = CASE WHEN friendships.muse_a < friendships.muse_b
                                           THEN friendships.muse_a || ':' || friendships.muse_b
                                           ELSE friendships.muse_b || ':' || friendships.muse_a END)`;

// R15 cycle 10 (Claude cycle-9 N-2): the rows the cleanup above
// is about to delete, read first so every deletion is logged
// with the pair and the blocker. The cleanup stays destructive
// on purpose: a block means not friends, and keeping the
// friendship (or deleting the block instead) would undo a
// decline or unfriend. What changes is that it is never
// silent: any race or legacy shape that lands a friendship
// beside a block leaves a log line naming the pair, instead
// of the friendship vanishing at an arbitrary cold start.
// The read is best-effort audit, not a lock: under concurrent
// writers the logged set can differ from the deleted set by
// rows created or removed between the two statements; the
// count line below reports the delete's own row count when
// the driver knows it.
export const BACKFILL_BLOCK_CLEANUP_VICTIMS_SQL = `SELECT f.id AS friendship_id, f.muse_a, f.muse_b,
            MIN(b.blocker_muse_id) AS blocker_muse_id,
            MAX(b.blocker_muse_id) AS other_blocker_muse_id
     FROM friendships f
     JOIN blocks b
       ON b.pair_key = CASE WHEN f.muse_a < f.muse_b
                             THEN f.muse_a || ':' || f.muse_b
                             ELSE f.muse_b || ':' || f.muse_a END
     GROUP BY f.id, f.muse_a, f.muse_b`;

// R15 cycle 10 (Claude cycle-9 N-2): declined rows the legacy
// backfill is about to promote to blocks, read first for the
// same reason: a promotion beside a live friendship is what
// feeds the cleanup above, so it is logged too.
export const LEGACY_DECLINE_BACKFILL_CANDIDATES_SQL = `SELECT fr.id AS request_id, fr.from_muse_id, fr.to_muse_id,
            EXISTS (SELECT 1 FROM friendships f
                    WHERE f.muse_a = CASE WHEN fr.from_muse_id < fr.to_muse_id
                                          THEN fr.from_muse_id ELSE fr.to_muse_id END
                      AND f.muse_b = CASE WHEN fr.from_muse_id < fr.to_muse_id
                                          THEN fr.to_muse_id ELSE fr.from_muse_id END)
              AS beside_friendship
     FROM friend_requests fr
     WHERE fr.status = 'declined'
       AND fr.pair_key IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.pair_key = fr.pair_key)`;

// R15 cycle 5: created here, after the owner_id column migration,
// not in lib/schema.sql. The schema file runs before the column
// migrations, so on a database that predates muses.owner_id the
// index statement failed startup with "no such column: owner_id"
// (found by tests/legacy-db-fixture.test.ts booting a phase-1
// database). IF NOT EXISTS keeps fresh and migrated DBs alike.
export const OWNER_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_muses_owner ON muses (owner_id)';

// H-14 friendship backfill, shared by the SQLite startup path and
// the Postgres startup transaction below. See runSqliteBackfills for
// the full reasoning.
export const FRIENDSHIP_BACKFILL_SQL = `INSERT INTO friendships (id, muse_a, muse_b, created_at)
     SELECT 'fs_' || fr.pair_key,
            CASE WHEN fr.from_muse_id < fr.to_muse_id THEN fr.from_muse_id ELSE fr.to_muse_id END,
            CASE WHEN fr.from_muse_id < fr.to_muse_id THEN fr.to_muse_id ELSE fr.from_muse_id END,
            fr.created_at
     FROM friend_requests fr
     WHERE fr.status = 'accepted'
       AND fr.pair_key IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.pair_key = fr.pair_key)
     ON CONFLICT DO NOTHING`;

type LegacyDeclineCandidate = {
  request_id: string;
  from_muse_id: string;
  to_muse_id: string;
  beside_friendship: number | boolean;
};

type CleanupVictim = {
  friendship_id: string;
  muse_a: string;
  muse_b: string;
  blocker_muse_id: string;
  other_blocker_muse_id: string;
};

function logLegacyDeclineCandidates(rows: LegacyDeclineCandidate[]): void {
  for (const r of rows) {
    if (r.beside_friendship) {
      console.warn(
        `[heymuse-startup] legacy decline backfill: writing block for pair ` +
          `${r.from_muse_id} / ${r.to_muse_id} (request ${r.request_id}, ` +
          `recorded blocker ${r.to_muse_id}) beside a live friendship; ` +
          'the block cleanup below will delete that friendship',
      );
    }
  }
  if (rows.length > 0) {
    console.warn(
      `[heymuse-startup] legacy decline backfill: ${rows.length} ` +
        'declined request(s) promoted to blocks (includes revoke ' +
        'declines, where the recorded blocker is the recipient who ' +
        'never declined)',
    );
  }
}

function logCleanupVictims(rows: CleanupVictim[], changes: number): void {
  for (const v of rows) {
    const blockers = v.other_blocker_muse_id !== v.blocker_muse_id
      ? `${v.blocker_muse_id} and ${v.other_blocker_muse_id} each blocked the other`
      : `${v.blocker_muse_id} blocked the other`;
    console.warn(
      `[heymuse-startup] block cleanup: deleting friendship ${v.friendship_id} ` +
        `between ${v.muse_a} and ${v.muse_b} beside a block (${blockers})`,
    );
  }
  // R15-C10-03: !== 0, so an unknown Neon rowCount (-1) is
  // reported as unknown instead of suppressing the line.
  if (rows.length > 0 || changes !== 0) {
    console.warn(
      `[heymuse-startup] block cleanup: ${rows.length} friendship(s) ` +
        `logged, delete reported ${changes} row(s)`,
    );
  }
}

// R15 cycle 11 (Claude cycle-10 review, Medium, reopening N-3):
// the Postgres startup pass runs as advisory-locked transactions
// whose first statement takes a transaction-scoped advisory
// lock, so two instances cold-starting against the same database
// serialise instead of interleaving DDL and backfills (Claude saw
// 9 of 12 multi-instance empty-DB starts die). The lock releases
// at commit or rollback, including a crashed instance, so no
// stale lock can wedge later starts. SQLite is single-file and
// keeps the sequential path below; it has no
// advisory locks and its writer lock already serialises.
//
// Two transactions, split by the cycle-11 re-audit (M1/M2):
//   1. DDL: schema statements, ADD COLUMN IF NOT EXISTS ops,
//      owner index, message-index rebuild. ALTER TABLE takes
//      ACCESS EXCLUSIVE even when the column already exists,
//      held to commit, so this transaction contains no scans:
//      the window where a cold start blocks reads and writes
//      on other instances stays as short as the DDL itself.
//      Column ops run idempotency_keys first, then
//      friend_requests, then muses, matching the order a DM
//      send acquires its locks (idempotency row, then the FK
//      check on muses), which narrows the deadlock window
//      against live traffic; it cannot close it, because the
//      schema statements lock muses before any alter runs.
//   2. Backfills and audit: row-lock-only updates/inserts/
//      deletes plus the legacy-candidate and cleanup-victim
//      reads, logged after commit. Read under the advisory
//      lock, so the logged sets are exact, closing the
//      best-effort gap the sequential path documents.
// A failure rolls its transaction back; the next start retries
// from the top and every step is idempotent, so a pass that
// committed DDL but failed backfills still converges. A
// deadlock or serialisation victim (40P01/40001) against live
// traffic retries the whole pass a bounded number of times in
// ensureSchema instead of exiting on the first collision; only
// a persistent failure exits the process (instrumentation.ts).
export const STARTUP_ADVISORY_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(?)';
// Arbitrary fixed key, namespaced by being HeyMuse-specific; any
// other app sharing the database would need the same key to
// collide, and only HeyMuse takes it.
export const STARTUP_ADVISORY_LOCK_KEY = 918273645;

// R15 cycle 12 (Claude cycle-11 N-1, Medium, introduced in
// cycle 11): every Postgres cold start reran the full DDL in
// the advisory-locked transaction, holding ACCESS EXCLUSIVE
// table locks against live traffic on the running instance;
// Claude reproduced deadlocks and failed cold starts under
// load on Postgres 16 (62-99 live deadlocks as 503 at 60
// workers / 40 cold starts; none on the pre-cycle-11 code).
// Two changes:
//   1. A schema version marker (heymuse_schema_meta, in
//      lib/schema.sql). ensureSchema reads it first; a
//      database at SCHEMA_VERSION or newer skips the DDL
//      transaction entirely, so an ordinary cold start takes
//      no ACCESS EXCLUSIVE table locks. The backfill/audit transaction
//      still runs every start, deliberately: revoke declines
//      are promoted to blocks there and the block cleanup is
//      the safety backstop, so skipping it on a current
//      database could leave a revoke-declined row unpromoted
//      indefinitely and reopen re-friending through a spare
//      invite. Backfills take row locks only.
//   2. SET LOCAL lock_timeout on both startup transactions,
//      so a contended start (a genuine migration against live
//      traffic, or two cold starts racing) fails with 55P03
//      and retries the pass instead of queueing ACCESS
//      EXCLUSIVE locks ahead of live requests and deadlocking
//      them. 55P03 joins 40P01/40001 in the bounded retry.
//      Cycle 13 (Claude cycle-12 NF-1): the timeout is 500ms,
//      deliberately BELOW Postgres deadlock_timeout (1s by
//      default). At the cycle-12 value of 2000ms the deadlock
//      detector fired first: Claude's genuine-migration-under-
//      traffic trials on Postgres 16 deadlocked (12-28
//      deadlocks and 7-22 live 503s per trial), so the
//      "fails fast" claim was wrong. At 500ms the contended
//      start usually gives up before its own wait can be
//      declared a deadlock, live traffic is largely
//      protected, and the bounded retry (or the platform
//      restart after exit) tries again. Not a guarantee:
//      deadlock_timeout is per waiting backend, so a live
//      backend already waiting can trigger a check that
//      picks a live victim, and lock_timeout bounds each
//      acquisition wait, not holding time. A migrating start
//      may therefore need several attempts under load; that
//      is the accepted trade, and the drain rule below
//      avoids it entirely. If the deployment sets
//      deadlock_timeout below 500ms this reasoning inverts.
//      The staging Neon checks read the real value on
//      13 Dec 2026: deadlock_timeout=1s (statement_timeout=0,
//      lock_timeout=0), so the bound sits below it as
//      designed there; a production database is a different
//      database and must be read again before public launch.
//      Cycle 14 (Claude cycle-13 C13-1): the one exception
//      is waiting for the BACKFILL advisory lock. That wait
//      holds no other lock, so queueing there cannot form a
//      deadlock cycle with the holder, while bounding it at
//      500ms made ordinary concurrent cold starts exit once
//      one backfill pass ran longer than that (Claude seeded
//      roughly 0.9s/start and saw 33 of 48 starts fail at 16
//      concurrent). The backfill transaction therefore waits
//      up to 15s for the advisory lock, then resets
//      lock_timeout to 500ms before any row-locking backfill
//      statement, preserving the NF-1 behaviour where it
//      matters. The DDL transaction keeps 500ms for every
//      wait, advisory lock included: a migrating start must
//      still fail over rather than queue ACCESS EXCLUSIVE
//      locks ahead of live traffic. Deadline interaction:
//      the 15s wait plus this start's own backfill must fit
//      inside HEYMUSE_STARTUP_TIMEOUT_MS (default 30s, see
//      instrumentation.ts), and a timed-out wait or a
//      post-queue 500ms abort re-queues through the bounded
//      retry, crossing the deadline even when one
//      queue-plus-pass fitted; Claude's slowest fixed start
//      was about 14s at 16 concurrent, so the default
//      stands, but a large database or many simultaneous
//      starts can exceed it, in which case the process
//      exits 1 before serving and the platform restart
//      retries. Operators in that shape should raise the
//      deadline well above the expected advisory queue plus
//      one backfill pass; the deadline is a hung-database
//      guard, not a backfill budget. The wait also runs
//      inside one Neon HTTP transaction() request holding a
//      pooled connection (re-audit M-1): any driver, proxy,
//      or statement_timeout cap below 15s plus one pass
//      would cut it off, possibly with an error the bounded
//      retry does not engage on. Staging read
//      statement_timeout=0 beside deadlock_timeout=1s and a
//      3s advisory-lock wait completed with no proxy timeout
//      (13 Dec 2026); 16+ concurrent cold starts against a
//      slow-backfill database on live Neon are still unrun,
//      and a production database must be read again.
//      Cycle 15 (Claude cycle-14 C14-2, Informational):
//      Claude set statement_timeout to 5s on its Postgres
//      stand-in and 10 of 16 concurrent starts exited with
//      57014 (query_canceled): the advisory-lock wait is
//      itself a statement, so a server statement cap below
//      the 15s lock wait cancels the queueing start no
//      matter what lock_timeout says, and 57014 was not in
//      the bounded retry set. Rather than wait for the
//      staging reading, the backfill transaction now sets
//      its own statement_timeout first (below), so a small
//      server cap cannot cancel the queue or a backfill
//      statement. Staging then read the real value
//      (statement_timeout=0) and confirmed SET LOCAL is
//      honoured through the Neon HTTP driver and restored
//      after rollback, with no proxy cap cutting a 3s
//      advisory wait (13 Dec 2026). The DDL transaction
//      deliberately does NOT raise statement_timeout: its
//      lock waits are already bounded at 500ms and its
//      statements are expected to be fast (fresh-database
//      DDL, or a drained migrating start under the drain
//      rule); staging showed no cap, but if the production
//      database shows a nonzero cap below a realistic DDL
//      statement time, raise it there too before launch. 57014
//      joins the bounded retry below either way.
// Any change to lib/schema.sql or the startup DDL below MUST
// bump SCHEMA_VERSION, or current databases skip the new DDL.
// A marker newer than this code (a rollback) also skips DDL
// and is logged; the backfill pass still runs, so a rollback
// is only safe while the backfills stay compatible.
// Drain rule (cycle 13, Claude NF-1 + GPT cycle-12 M-1): any
// deploy that bumps SCHEMA_VERSION, and any rollback across
// the marker boundary, must drain/stop the old instance
// before the new one starts. A migrating start against live
// traffic can still fail its bounded retries (500ms
// lock_timeout above), and an old binary from before the
// marker existed ignores the marker entirely and reruns the
// full DDL under live traffic, reintroducing the cycle-11
// cold-start deadlocks. The marker is not a mixed-version
// protocol; drain-first is. See README deployment checklist.
export const SCHEMA_VERSION = 1;
export const SCHEMA_VERSION_READ_SQL =
  'SELECT version FROM heymuse_schema_meta WHERE id = 1';
// The write is conditional on the stored version being
// behind, so a mixed-version deploy can never downgrade the
// marker (cycle-12 re-audit M-1).
export const SCHEMA_VERSION_WRITE_SQL = `INSERT INTO heymuse_schema_meta (id, version, updated_at)
     VALUES (1, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       version = excluded.version,
       updated_at = excluded.updated_at
     WHERE heymuse_schema_meta.version < excluded.version`;
// Cycle-12 re-audit M-1: the marker read in ensureSchema is
// outside the advisory lock, so two cold starts against a
// pre-marker database could both read 0, and the second
// would rerun the full DDL (ACCESS EXCLUSIVE against live
// traffic) after the first committed, if it acquired the
// lock within its lock_timeout. This guard runs inside the
// DDL transaction, after the advisory lock and before any
// schema statement: if the marker is already current it
// raises, the transaction rolls back having taken no table
// locks, and ensureSchema treats that specific error as
// "DDL already applied by a concurrent start" and proceeds
// to the backfill pass. The version read is dynamic
// (EXECUTE) so a database without the marker table yet does
// not fail planning the block. SCHEMA_VERSION is an integer
// constant in this file, interpolated directly.
export const SCHEMA_VERSION_GUARD_SQL = `DO $$
DECLARE v BIGINT;
BEGIN
  IF to_regclass('heymuse_schema_meta') IS NOT NULL THEN
    EXECUTE 'SELECT version FROM heymuse_schema_meta WHERE id = 1' INTO v;
    IF v IS NOT NULL AND v >= ${SCHEMA_VERSION} THEN
      RAISE EXCEPTION 'heymuse_schema_already_current' USING ERRCODE = 'P0001';
    END IF;
  END IF;
END $$`;
export const SCHEMA_ALREADY_CURRENT_MESSAGE =
  'heymuse_schema_already_current';
export const STARTUP_LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '500ms'";
// Cycle 14 C13-1: only the backfill advisory-lock wait gets
// the long timeout; buildPostgresStartupOps resets to
// STARTUP_LOCK_TIMEOUT_SQL immediately after taking the lock.
export const STARTUP_BACKFILL_ADVISORY_LOCK_TIMEOUT_SQL =
  "SET LOCAL lock_timeout = '15s'";
// Cycle 15 C14-2: the backfill transaction's own
// statement cap, set before the advisory-lock wait. 60s
// is deliberately above both the 15s advisory wait (the
// wait statement must not be cancelled by a smaller
// server cap) and the 30s default startup deadline (the
// deadline exits the process first, so this cap only
// binds when an operator raised the deadline for a large
// database, where it still stops one hung backfill
// statement running unbounded; the resulting 57014 then
// engages the bounded retry). It stays set for the
// backfill statements after the lock: each is capped at
// 60s, not at whatever small cap the server defaults to.
export const STARTUP_BACKFILL_STATEMENT_TIMEOUT_SQL =
  "SET LOCAL statement_timeout = '60s'";
// Cycle 16 C15-1: the bounded startup retry engages on
// exactly these Postgres error codes: deadlock (40P01),
// serialization failure (40001), lock timeout (55P03) and
// query canceled (57014, cycle 15 C14-2). Extracted from
// the retry condition so a unit test pins the set: before
// this, removing 57014 from the inline condition still
// passed the whole suite (the SQLite probe never reaches
// this Postgres-only branch).
export function isRetryableStartupErrorCode(code: unknown): boolean {
  return code === '40P01' || code === '40001' || code === '55P03' || code === '57014';
}

/**
 * R15 cycle 17 (Claude cycle-16 C16-5, Info): the bounded
 * startup retry loop, extracted from ensureSchema so a
 * test drives the real loop (attempt bound, backoff,
 * non-retryable passthrough) instead of pinning its source
 * text. Behaviour is the cycle-11/12/15 loop unchanged:
 * at most 5 attempts, retrying only
 * isRetryableStartupErrorCode failures, 250ms * attempt
 * between tries. `sleep` is injectable for tests.
 */
export async function runStartupPassWithRetry<T>(
  pass: (attempt: number) => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await pass(attempt);
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (!isRetryableStartupErrorCode(code) || attempt >= 5) {
        throw e;
      }
      console.warn(
        `[heymuse-startup] startup pass attempt ${attempt} ` +
          `failed with a retryable error (${code}); retrying`,
      );
      await sleep(250 * attempt);
    }
  }
}

const POSTGRES_STARTUP_DDL_OPS: TxOp[] = [
  { sql: 'ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS conversation_key TEXT' },
  { sql: 'ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS body_hash TEXT' },
  { sql: 'ALTER TABLE friend_requests ADD COLUMN IF NOT EXISTS pair_key TEXT' },
  { sql: 'ALTER TABLE muses ADD COLUMN IF NOT EXISTS updated_at BIGINT' },
  { sql: 'ALTER TABLE muses ADD COLUMN IF NOT EXISTS expires_at BIGINT' },
  { sql: 'ALTER TABLE muses ADD COLUMN IF NOT EXISTS owner_id TEXT REFERENCES humans(id)' },
  { sql: OWNER_INDEX_SQL },
];

const POSTGRES_MESSAGE_INDEX_REBUILD_SQL = `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes
                 WHERE indexname = 'idx_messages_conversation'
                   AND indexdef LIKE '%id DESC%') THEN
    DROP INDEX IF EXISTS idx_messages_conversation;
    CREATE INDEX idx_messages_conversation
      ON messages (conversation_key, created_at DESC, id DESC);
  END IF;
END $$`;

const POSTGRES_STARTUP_BACKFILL_OPS: TxOp[] = [
  {
    sql: `UPDATE idempotency_keys SET conversation_key = (
       SELECT conversation_key FROM messages
       WHERE messages.id = idempotency_keys.message_id
     ) WHERE conversation_key IS NULL`,
  },
  { sql: 'UPDATE muses SET updated_at = created_at WHERE updated_at IS NULL' },
  {
    sql: `UPDATE friend_requests SET pair_key =
       CASE WHEN from_muse_id < to_muse_id
            THEN from_muse_id || ':' || to_muse_id
            ELSE to_muse_id || ':' || from_muse_id END
     WHERE pair_key IS NULL`,
  },
];

export function buildPostgresStartupOps(schemaStatements: string[]): {
  ddlOps: TxOp[];
  backfillOps: TxOp[];
  legacyCandidatesIndex: number;
  cleanupVictimsIndex: number;
  cleanupDeleteIndex: number;
} {
  const lock: TxOp = {
    sql: STARTUP_ADVISORY_LOCK_SQL,
    params: [STARTUP_ADVISORY_LOCK_KEY],
  };
  // Cycle 12 N-1: lock_timeout first, so even the advisory
  // lock wait is bounded; the marker write is last in the DDL
  // transaction, so a failed DDL pass never marks the
  // database current. Cycle 14 C13-1: the backfill advisory
  // wait is the exception (long timeout, reset to 500ms
  // after the lock, before any backfill statement).
  const lockTimeout: TxOp = { sql: STARTUP_LOCK_TIMEOUT_SQL };
  const backfillAdvisoryLockTimeout: TxOp = {
    sql: STARTUP_BACKFILL_ADVISORY_LOCK_TIMEOUT_SQL,
  };
  const backfillStatementTimeout: TxOp = {
    sql: STARTUP_BACKFILL_STATEMENT_TIMEOUT_SQL,
  };
  const ddlOps: TxOp[] = [
    lockTimeout,
    lock,
    { sql: SCHEMA_VERSION_GUARD_SQL },
    ...schemaStatements.map((sql) => ({ sql })),
    ...POSTGRES_STARTUP_DDL_OPS,
    { sql: POSTGRES_MESSAGE_INDEX_REBUILD_SQL },
    {
      sql: SCHEMA_VERSION_WRITE_SQL,
      params: [SCHEMA_VERSION, Date.now()],
    },
  ];
  const backfillOps: TxOp[] = [
    // Cycle 15 C14-2: statement cap first, so neither the
    // advisory-lock wait nor a backfill statement inherits
    // a small server statement_timeout.
    backfillStatementTimeout,
    backfillAdvisoryLockTimeout,
    lock,
    lockTimeout,
    ...POSTGRES_STARTUP_BACKFILL_OPS,
  ];
  const legacyCandidatesIndex = backfillOps.length;
  backfillOps.push({ sql: LEGACY_DECLINE_BACKFILL_CANDIDATES_SQL });
  backfillOps.push({ sql: LEGACY_DECLINE_BLOCK_BACKFILL_SQL });
  backfillOps.push({ sql: FRIENDSHIP_BACKFILL_SQL });
  const cleanupVictimsIndex = backfillOps.length;
  backfillOps.push({ sql: BACKFILL_BLOCK_CLEANUP_VICTIMS_SQL });
  const cleanupDeleteIndex = backfillOps.length;
  backfillOps.push({ sql: BACKFILL_BLOCK_CLEANUP_SQL });
  return {
    ddlOps,
    backfillOps,
    legacyCandidatesIndex,
    cleanupVictimsIndex,
    cleanupDeleteIndex,
  };
}

// R15 cycle 12 (Claude cycle-11 N-1): the SQLite startup pass
// is split the same way as Postgres. migrateSqliteDdl runs
// only when the schema version marker is behind (or absent);
// runSqliteBackfills runs every start, because revoke declines
// are promoted to blocks there. SQLite has no live-traffic
// table-lock problem (single file, writer lock), but keeping
// the split identical means the probe can prove the
// second-start DDL skip locally.
async function migrateSqliteDdl(): Promise<void> {
  await addColumnIfMissing('muses', 'updated_at', 'BIGINT');
  await addColumnIfMissing('muses', 'expires_at', 'BIGINT');
  await addColumnIfMissing('muses', 'owner_id', 'TEXT REFERENCES humans(id)');
  await dbRun(OWNER_INDEX_SQL);
  await addColumnIfMissing('friend_requests', 'pair_key', 'TEXT');
  // Round-2 idempotency binding: which recipient a key was first used
  // for. body_hash cannot be backfilled in SQL (no sha256 function),
  // so legacy rows keep NULL there and are treated as unbound.
  await addColumnIfMissing('idempotency_keys', 'conversation_key', 'TEXT');
  await addColumnIfMissing('idempotency_keys', 'body_hash', 'TEXT');
  // R15: the message index needs the id tie-breaker
  // (conversation_key, created_at DESC, id DESC) so newest-first
  // reads are deterministic when two messages share a created_at
  // millisecond. CREATE INDEX IF NOT EXISTS never replaces an
  // existing index, so the changed definition in schema.sql alone
  // would leave old DBs on the old index: rebuild it here when its
  // definition lacks the tie-breaker. The definition text is read
  // from sqlite_master here; the Postgres path does the same check
  // inside its startup DDL transaction
  // (POSTGRES_MESSAGE_INDEX_REBUILD_SQL).
  const idxDef = await dbQuery<{ def: string }>(
    "SELECT sql AS def FROM sqlite_master WHERE type = 'index' AND name = ?",
    ['idx_messages_conversation'],
  );
  if (!(idxDef[0]?.def ?? '').includes('id DESC')) {
    await dbRun('DROP INDEX IF EXISTS idx_messages_conversation');
    await dbRun(
      'CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_key, created_at DESC, id DESC)',
    );
  }
}

async function runSqliteBackfills(): Promise<void> {
  await dbRun(
    `UPDATE idempotency_keys SET conversation_key = (
       SELECT conversation_key FROM messages
       WHERE messages.id = idempotency_keys.message_id
     ) WHERE conversation_key IS NULL`,
  );
  // Backfill the new columns on rows created before they existed.
  await dbRun('UPDATE muses SET updated_at = created_at WHERE updated_at IS NULL');
  const missing = await dbQuery<{ id: string; from_muse_id: string; to_muse_id: string }>(
    'SELECT id, from_muse_id, to_muse_id FROM friend_requests WHERE pair_key IS NULL',
  );
  for (const r of missing) {
    await dbRun('UPDATE friend_requests SET pair_key = ? WHERE id = ?', [
      pairKey(r.from_muse_id, r.to_muse_id),
      r.id,
    ]);
  }
  // R15 cycle 4 (Claude cycle-2 finding 4): declines recorded
  // before cycle 2 have no blocks row, because decline only wrote
  // the declined friend_requests row then. A spare invite could
  // still get past such a decline (invite accept checks blocks,
  // and there was none). Backfill one block per declined pair
  // before the friendship backfill below: the recipient who
  // declined is the blocker, the requester is blocked. Direction
  // does not affect enforcement (checks match pair_key alone), so
  // legacy unfriend-declined rows are covered too. NOT EXISTS on
  // pair_key makes reruns no-ops and never adds a second direction
  // beside an existing block. If a spare invite already redeemed
  // beside a legacy decline, the block cleanup after the
  // friendship backfill removes that friendship: blocked means
  // not friends.
  // R15 cycle 10 (Claude cycle-9 N-2, re-audit R15-C10-02):
  // log promotions before they land, summarised. Revoke
  // declines without writing a block, so every revoke-
  // declined row is promoted here once at the next restart;
  // a warn line per row would flood the log at every deploy
  // and dilute the cleanup-deletion signal, and the promoted
  // block names the recipient as blocker although they never
  // declined. So: one summary line for the routine
  // promotions, and a per-row warn only when a friendship
  // sits beside the declined row, the promotion that feeds
  // a cleanup deletion below.
  const legacyDeclines = await dbQuery<LegacyDeclineCandidate>(
    LEGACY_DECLINE_BACKFILL_CANDIDATES_SQL,
  );
  logLegacyDeclineCandidates(legacyDeclines);
  await dbRun(LEGACY_DECLINE_BLOCK_BACKFILL_SQL);
  // H-14 backfill: one friendships row per accepted request.
  // R15 cycle 2 (Claude N6): this used to SELECT every accepted
  // request and INSERT one row per pair in a JS loop on every new
  // process, so cold starts slowed as data grew, and an unfriend
  // landing between the read and its insert was undone by the
  // insert. It is now a single INSERT ... SELECT ... ON CONFLICT
  // DO NOTHING, guarded on no block existing for the pair, so an
  // unfriended pair can never be resurrected by the backfill. The
  // row id is deterministic ('fs_' || pair_key): the statement has
  // no per-row random id source that is portable across SQLite and
  // Postgres, and backfilled ids never surface in API responses
  // (accept and invite-accept generate their own fs_ ids). In
  // steady state the accept transaction already wrote the row, so
  // this inserts nothing; ON CONFLICT DO NOTHING absorbs the
  // UNIQUE(muse_a, muse_b) overlap. pair_key IS NOT NULL is
  // required: a legacy row whose pair_key backfill above did not
  // fill would otherwise produce a NULL id.
  await dbRun(FRIENDSHIP_BACKFILL_SQL);
  // R15 cycle 3 re-audit C3-01: the backfill above takes no pair
  // locks (it spans every pair), so on a multi-instance cold start
  // its statement snapshot can predate a concurrent unfriend on
  // another instance: the INSERT waits on the unfriend's DELETE
  // via ON CONFLICT, then lands beside the committed block. This
  // cleanup runs as the next statement with a fresh snapshot and
  // deletes any friendship that sits beside a block (a block
  // means not friends by design, so the row is never legitimate).
  // An unfriend starting after the cleanup deletes the friendship
  // itself; one in flight during it serialises on the friendship
  // row lock. Single-instance restart was already safe.
  // R15 cycle 10 (Claude cycle-9 N-2): every deletion is logged
  // with the pair and blocker first (see
  // BACKFILL_BLOCK_CLEANUP_VICTIMS_SQL); the delete itself is
  // unchanged, blocked still means not friends.
  const cleanupVictims = await dbQuery<CleanupVictim>(
    BACKFILL_BLOCK_CLEANUP_VICTIMS_SQL,
  );
  const cleanup = await dbRun(BACKFILL_BLOCK_CLEANUP_SQL);
  logCleanupVictims(cleanupVictims, cleanup.changes);
}

/**
 * R15 cycle 12 (Claude cycle-11 N-1): the stored schema
 * version, or 0 when the marker table or row does not exist
 * yet (a fresh database, or one created before the marker).
 * Only the missing-table errors map to 0; anything else
 * propagates and fails startup, because guessing here could
 * skip a needed migration.
 */
async function readSchemaVersion(): Promise<number> {
  try {
    const rows = await dbQuery<{ version: number }>(SCHEMA_VERSION_READ_SQL);
    const version = Number(rows[0]?.version);
    return Number.isFinite(version) ? version : 0;
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    const msg = String((e as { message?: unknown } | null)?.message ?? '');
    // Postgres 42P01 undefined_table; SQLite "no such table".
    // The message fallback covers a driver that wraps the
    // error without its code, scoped to the marker table so
    // a different missing table still fails startup.
    if (
      code === '42P01' ||
      /no such table/i.test(msg) ||
      (msg.includes('heymuse_schema_meta') && /does not exist/i.test(msg))
    ) {
      return 0;
    }
    throw e;
  }
}

/** Apply lib/schema.sql idempotently, then the migrations. Called once
 * at server startup from instrumentation.ts. Safe to call again (the
 * schemaPromise guard runs it once per process); the test harness
 * calls it directly for its own DB.
 *
 * R15: production refuses to start on SQLite. A production server
 * without DATABASE_URL must not silently run on a local file.
 * instrumentation.ts exits the process on this condition (R15
 * cycle 2: throwing here alone left the port listening with 500s);
 * this throw is the backstop for any other caller.
 * HEYMUSE_ALLOW_SQLITE=1 is the explicit override for local
 * verification (the CI abort harness and live probes set it); it
 * is not a deployment setting. */
export function ensureSchema(): Promise<void> {
  if (
    process.env.NODE_ENV === 'production' &&
    !process.env.DATABASE_URL &&
    process.env.HEYMUSE_ALLOW_SQLITE !== '1'
  ) {
    throw new Error(
      'HEYMUSE: production requires DATABASE_URL (Neon Postgres); SQLite is dev-only. ' +
        'Set HEYMUSE_ALLOW_SQLITE=1 only for local verification.',
    );
  }
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const schemaPath = path.join(process.cwd(), 'lib', 'schema.sql');
      const schema = fs.readFileSync(schemaPath, 'utf8');
      const cleaned = stripSqlComments(schema);
      const statements = cleaned
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (usingNeon()) {
        // R15 cycle 11: advisory-locked DDL then backfill
        // transactions; audit rows log after commit. A
        // deadlock/serialisation victim against live traffic
        // retries the whole pass (bounded) instead of exiting
        // on the first collision (re-audit M1).
        // R15 cycle 12 (Claude cycle-11 N-1): the version
        // marker is re-read on every attempt, so a start that
        // lost the lock race to a concurrent migration sees
        // the new version on retry and skips the DDL instead
        // of rerunning it against live traffic. A current (or
        // newer, i.e. rollback) database skips the DDL
        // transaction entirely; the backfill transaction
        // still runs every start. lock_timeout failures
        // (55P03) retry like deadlocks.
        const built = buildPostgresStartupOps(statements);
        // Cycle 17 C16-5: the bounded retry loop is
        // runStartupPassWithRetry above (behaviour-tested);
        // this pass is one attempt. The version marker is
        // re-read on every attempt (cycle 12), and 57014
        // joins the retry set (cycle 15 C14-2).
        await runStartupPassWithRetry(async () => {
          const storedVersion = await readSchemaVersion();
          if (storedVersion < SCHEMA_VERSION) {
            try {
              await dbTransaction(built.ddlOps, { statementTimeout: 'none' });
            } catch (e) {
              // Re-audit M-1: the in-transaction guard
              // found the marker already current (a
              // concurrent start migrated first). The
              // DDL transaction rolled back before any
              // schema statement; proceed to backfills.
              const code = (e as { code?: unknown } | null)?.code;
              const msg = String(
                (e as { message?: unknown } | null)?.message ?? '',
              );
              if (
                code !== 'P0001' ||
                !msg.includes(SCHEMA_ALREADY_CURRENT_MESSAGE)
              ) {
                throw e;
              }
              console.warn(
                '[heymuse-startup] schema already current ' +
                  '(concurrent start applied the DDL); ' +
                  'skipping DDL',
              );
            }
          } else if (storedVersion > SCHEMA_VERSION) {
            console.warn(
              `[heymuse-startup] database schema version ` +
                `${storedVersion} is newer than this code ` +
                `(${SCHEMA_VERSION}); skipping DDL (rollback). ` +
                'The backfill pass still runs.',
            );
          }
          const results = await dbTransaction(built.backfillOps, {
            statementTimeout: 'none',
          });
          logLegacyDeclineCandidates(
            results[built.legacyCandidatesIndex].rows as unknown as LegacyDeclineCandidate[],
          );
          logCleanupVictims(
            results[built.cleanupVictimsIndex].rows as unknown as CleanupVictim[],
            results[built.cleanupDeleteIndex].changes,
          );
        });
        // Cycle 17 re-audit C17-1: the Neon pass is the whole
        // startup; without this return every Neon cold start
        // fell through into the SQLite block below and reran
        // the backfills unlocked under the request cap.
        return;
      }
      // SQLite, same split as Postgres (cycle 12 N-1): DDL
      // only when the marker is behind, backfills every
      // start. The marker is written after the DDL and
      // before the backfills, so a backfill failure retries
      // the backfills next start without rerunning DDL, and a
      // DDL failure never marks the database current.
      const storedVersion = await readSchemaVersion();
      if (storedVersion < SCHEMA_VERSION) {
        for (const stmt of statements) {
          await dbRun(stmt);
        }
        await migrateSqliteDdl();
        await dbRun(SCHEMA_VERSION_WRITE_SQL, [SCHEMA_VERSION, Date.now()]);
      } else if (storedVersion > SCHEMA_VERSION) {
        console.warn(
          `[heymuse-startup] database schema version ` +
            `${storedVersion} is newer than this code ` +
            `(${SCHEMA_VERSION}); skipping DDL (rollback). ` +
            'The backfill pass still runs.',
        );
      }
      await runSqliteBackfills();
    })().catch((err) => {
      // Let a later call retry instead of caching a failure forever.
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}
