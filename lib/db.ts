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
import { neon } from '@neondatabase/serverless';

let sqliteDb: DatabaseSync | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let neonSql: any = null;
let schemaPromise: Promise<void> | null = null;

function getSqlite(): DatabaseSync {
  if (!sqliteDb) {
    const dataDir = path.join(process.cwd(), 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    sqliteDb = new DatabaseSync(path.join(dataDir, 'heymuse.db'));
  }
  return sqliteDb;
}

function getNeon() {
  if (!neonSql) {
    neonSql = neon(process.env.DATABASE_URL as string);
  }
  return neonSql;
}

function toPostgres(sqlText: string): string {
  let i = 0;
  return sqlText.replace(/\?/g, () => `$${++i}`);
}

export function usingNeon(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

/** Run a SELECT-style query, return rows as plain objects. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function dbQuery<T = any>(sqlText: string, params: any[] = []): Promise<T[]> {
  if (usingNeon()) {
    const rows = await getNeon()(toPostgres(sqlText), params);
    return rows as T[];
  }
  return getSqlite().prepare(sqlText).all(...params) as T[];
}

/** Run an INSERT / UPDATE / DELETE / DDL statement. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function dbRun(sqlText: string, params: any[] = []): Promise<{ changes: number }> {
  if (usingNeon()) {
    await getNeon()(toPostgres(sqlText), params);
    return { changes: 1 };
  }
  const info = getSqlite().prepare(sqlText).run(...params);
  return { changes: Number(info.changes) };
}

/** Apply lib/schema.sql idempotently. Safe to call from every handler. */
export function ensureSchema(): Promise<void> {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const schemaPath = path.join(process.cwd(), 'lib', 'schema.sql');
      const schema = fs.readFileSync(schemaPath, 'utf8');
      // Strip full-line `--` comments FIRST: the header comment block sits
      // in the same chunk as the first CREATE TABLE before the first ';',
      // so filtering chunks that start with '--' would drop that table.
      const cleaned = schema
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');
      const statements = cleaned
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (const stmt of statements) {
        await dbRun(stmt);
      }
    })().catch((err) => {
      // Let a later call retry instead of caching a failure forever.
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}
