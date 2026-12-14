// R15 cycle 16 (Claude cycle-15 C15-1, Low test gap):
// no test covered the 57014 startup retry. Removing 57014
// from the inline retry condition in lib/db.ts still passed
// the whole suite, because the SQLite probe never reaches
// that Postgres-only branch. The check is now extracted as
// isRetryableStartupErrorCode and pinned here, so dropping
// any of the four codes fails this file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  REQUEST_STATEMENT_TIMEOUT_SQL,
  dbQuery,
  dbRun,
  dbTransaction,
  isRetryableStartupErrorCode,
  runNeonSingle,
  runNeonTransaction,
  runStartupPassWithRetry,
  withRequestStatementTimeout,
} from '../lib/db.js';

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
check('startup retry call site uses the extracted loop', () => {
  const src = fs.readFileSync('lib/db.ts', 'utf8');
  assert.ok(
    src.includes('await runStartupPassWithRetry(async () => {'),
    'ensureSchema runs its Postgres pass through runStartupPassWithRetry',
  );
  // Re-audit C17-1: the Neon branch must return before the
  // SQLite block, or Neon starts rerun SQLite backfills.
  const neonBranch = src.slice(
    src.indexOf('await runStartupPassWithRetry(async () => {'),
    src.indexOf('// SQLite, same split as Postgres'),
  );
  assert.ok(
    /\n        return;\n      \}/.test(neonBranch),
    'Neon startup branch returns before the SQLite block',
  );
});

// Cycle 18 N-2: the startup DDL transaction must opt out
// of the 15s request statement cap (a large index rebuild
// may legitimately run long; lock waits stay bounded at
// 500ms), and so must the backfill transaction (its own
// 60s cap). Removing statementTimeout: 'none' from the
// DDL call passed every suite before this pin, because
// the opt-out behaviour was only driven on
// runNeonTransaction directly, never at the call site.
check('startup DDL and backfill transactions opt out of the request cap', () => {
  const src = fs.readFileSync('lib/db.ts', 'utf8');
  assert.ok(
    src.includes("await dbTransaction(built.ddlOps, { statementTimeout: 'none' });"),
    'startup DDL call passes statementTimeout none',
  );
  assert.ok(
    /await dbTransaction\(built\.backfillOps, \{\s*statementTimeout: 'none',\s*\}\);/.test(src),
    'startup backfill call passes statementTimeout none',
  );
});

// Cycle 17 C16-5: drive the real retry loop. A pass that
// fails 57014 twice then succeeds takes 3 attempts with
// 250/500ms backoff; a non-retryable code throws on the
// first attempt; a retryable code exhausts exactly 5.
async function loopChecks(): Promise<void> {
  const err = (code: string) => Object.assign(new Error(code), { code });
  await (async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const out = await runStartupPassWithRetry(
      async () => {
        attempts++;
        if (attempts < 3) throw err('57014');
        return 'ok';
      },
      async (ms) => { sleeps.push(ms); },
    );
    check('retry loop: 57014 twice then success, 3 attempts, backoff 250/500', () => {
      assert.equal(out, 'ok');
      assert.equal(attempts, 3);
      assert.deepEqual(sleeps, [250, 500]);
    });
  })();
  await (async () => {
    let attempts = 0;
    let thrown: unknown;
    try {
      await runStartupPassWithRetry(
        async () => { attempts++; throw err('23505'); },
        async () => {},
      );
    } catch (e) { thrown = e; }
    check('retry loop: non-retryable code throws on first attempt', () => {
      assert.equal(attempts, 1);
      assert.equal((thrown as { code?: string }).code, '23505');
    });
  })();
  await (async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    let thrown: unknown;
    try {
      await runStartupPassWithRetry(
        async () => { attempts++; throw err('40P01'); },
        async (ms) => { sleeps.push(ms); },
      );
    } catch (e) { thrown = e; }
    check('retry loop: retryable code exhausts exactly 5 attempts', () => {
      assert.equal(attempts, 5);
      assert.deepEqual(sleeps, [250, 500, 750, 1000]);
      assert.equal((thrown as { code?: string }).code, '40P01');
    });
  })();

  // Cycle 17 C16-4: Neon runners prepend the request
  // statement cap and strip its result, driven with a fake
  // driver. Startup opt-out sends ops untouched.
  const fakeNeon = () => {
    const seen: Array<{ text: string; params: unknown[] }> = [];
    const sql = (text: string, params: unknown[] = []) => ({ text, params });
    sql.transaction = async (queries: Array<{ text: string; params: unknown[] }>) => {
      seen.push(...queries);
      return queries.map((q, i) => ({
        rowCount: i,
        rows: [{ q: q.text }],
      }));
    };
    return { sql, seen };
  };
  await (async () => {
    const { sql, seen } = fakeNeon();
    const res = await runNeonSingle(sql, 'SELECT * FROM muses WHERE id = ?', ['m1']);
    check('neon single: SET LOCAL first, statement translated, own result returned', () => {
      assert.equal(seen.length, 2);
      assert.equal(seen[0].text, REQUEST_STATEMENT_TIMEOUT_SQL);
      assert.equal(seen[1].text, 'SELECT * FROM muses WHERE id = $1');
      assert.deepEqual(seen[1].params, ['m1']);
      assert.equal(res.rowCount, 1);
    });
  })();
  // Cycle 18 N-2: drive dbQuery itself through its
  // injectable Neon seam. Bypassing runNeonSingle inside
  // dbQuery (calling the client directly, no SET LOCAL
  // prepend) fails here; before the seam only the runner
  // was driven and that mutation stayed green.
  await (async () => {
    const { sql, seen } = fakeNeon();
    const rows = await dbQuery('SELECT id FROM muses WHERE id = ?', ['m1'], sql);
    check('dbQuery: runs under the request cap via runNeonSingle', () => {
      assert.equal(seen.length, 2);
      assert.equal(seen[0].text, REQUEST_STATEMENT_TIMEOUT_SQL);
      assert.equal(seen[1].text, 'SELECT id FROM muses WHERE id = $1');
      assert.deepEqual(seen[1].params, ['m1']);
      assert.deepEqual(rows, [{ q: 'SELECT id FROM muses WHERE id = $1' }]);
    });
  })();
  await (async () => {
    const { sql, seen } = fakeNeon();
    const results = await runNeonTransaction(sql, [
      { sql: 'UPDATE muses SET bio = ? WHERE id = ?', params: ['b', 'm1'] },
      { sql: 'SELECT id FROM muses WHERE id = ?', params: ['m1'] },
    ]);
    check('neon transaction: cap prepended, results stripped to caller ops', () => {
      assert.equal(seen.length, 3);
      assert.equal(seen[0].text, REQUEST_STATEMENT_TIMEOUT_SQL);
      assert.equal(results.length, 2);
      assert.equal(results[0].changes, 1);
      assert.equal(results[1].changes, 2);
    });
  })();
  await (async () => {
    const { sql, seen } = fakeNeon();
    const results = await runNeonTransaction(
      sql,
      [{ sql: "SET LOCAL statement_timeout = '60s'" }],
      { statementTimeout: 'none' },
    );
    check('neon transaction opt-out: startup ops untouched', () => {
      assert.equal(seen.length, 1);
      assert.equal(seen[0].text, "SET LOCAL statement_timeout = '60s'");
      assert.equal(results.length, 1);
    });
  })();
  // Cycle 19 (Claude F4): drive dbRun itself through its
  // injectable Neon seam. Removing the request statement
  // cap from dbRun (calling the client directly, no SET
  // LOCAL prepend) fails here; before the seam only
  // runNeonSingle/dbQuery were driven and that mutation
  // stayed green.
  await (async () => {
    const { sql, seen } = fakeNeon();
    const res = await dbRun('UPDATE muses SET bio = ? WHERE id = ?', ['b', 'm1'], sql);
    check('dbRun: runs under the request cap via runNeonSingle', () => {
      assert.equal(seen.length, 2);
      assert.equal(seen[0].text, REQUEST_STATEMENT_TIMEOUT_SQL);
      assert.equal(seen[1].text, 'UPDATE muses SET bio = $1 WHERE id = $2');
      assert.deepEqual(seen[1].params, ['b', 'm1']);
      assert.equal(res.changes, 1);
    });
  })();
  // Cycle 19 (Claude F4): drive dbTransaction itself with
  // NO statementTimeout option. Defaulting the timeout to
  // 'none' inside dbTransaction fails here; before the seam
  // only runNeonTransaction was driven, where the default
  // was already pinned, and the dbTransaction-level
  // mutation stayed green.
  await (async () => {
    const { sql, seen } = fakeNeon();
    const results = await dbTransaction(
      [
        { sql: 'UPDATE muses SET bio = ? WHERE id = ?', params: ['b', 'm1'] },
        { sql: 'SELECT id FROM muses WHERE id = ?', params: ['m1'] },
      ],
      undefined,
      sql,
    );
    check('dbTransaction default: request cap prepended, results stripped', () => {
      assert.equal(seen.length, 3);
      assert.equal(seen[0].text, REQUEST_STATEMENT_TIMEOUT_SQL);
      assert.equal(results.length, 2);
      assert.equal(results[0].changes, 1);
      assert.equal(results[1].changes, 2);
    });
  })();
  check('withRequestStatementTimeout prepends without mutating caller ops', () => {
    const ops = [{ sql: 'SELECT 1' }];
    const capped = withRequestStatementTimeout(ops);
    assert.equal(ops.length, 1);
    assert.equal(capped.length, 2);
    assert.equal(capped[0].sql, REQUEST_STATEMENT_TIMEOUT_SQL);
    assert.equal(capped[1], ops[0]);
  });
}

loopChecks()
  .then(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exitCode = failed === 0 ? 0 : 1;
  })
  .catch((e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  });
