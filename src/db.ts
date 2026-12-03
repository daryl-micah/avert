import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import * as Q from './queries.js';

export type Row = Record<string, any>;

interface Db {
  exec(sql: string): Promise<unknown>;
  query(sql: string, params: unknown[], readOnly: boolean): Promise<Row[]>;
  close(): Promise<void>;
}

// DATABASE_URL (Postgres, e.g. Neon) when set; otherwise PGlite, Postgres compiled to WASM, in AVERT_DATA_DIR
// (default ~/.avert/db; `memory://` for tests). PGlite holds one process at a time; use DATABASE_URL to share a database.
function open(): Db {
  if (process.env.DATABASE_URL) {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5, ...(process.env.AVERT_READ_ONLY ? { statement_timeout: 15_000 } : {}) });
    return {
      exec: (sql) => pool.query(sql),
      async query(sql, params, readOnly) {
        if (!readOnly) return (await pool.query(sql, params as any[])).rows;
        const c = await pool.connect();
        try {
          await c.query('BEGIN READ ONLY');
          return (await c.query(sql, params as any[])).rows;
        } finally {
          await c.query('ROLLBACK').catch(() => {});
          c.release();
        }
      },
      close: () => pool.end(),
    };
  }
  const dir = process.env.AVERT_DATA_DIR ?? join(homedir(), '.avert', 'db');
  if (!dir.startsWith('memory:')) mkdirSync(dir, { recursive: true });
  const lite = new PGlite(dir);
  return {
    exec: (sql) => lite.exec(sql),
    query: async (sql, params, readOnly) => readOnly
      ? lite.transaction(async (tx) => { await tx.exec('SET TRANSACTION READ ONLY'); return (await tx.query(sql, params)).rows as Row[]; })
      : (await lite.query(sql, params)).rows as Row[],
    close: () => lite.close(),
  };
}

let db: Promise<Db> | undefined;

/** Numbered migrations in src/sql/, applied once each. The hosted read-only user cannot create tables, so it skips them. */
// shortcut: two processes migrating a brand-new database at the same moment can collide; run any command once first.
async function connect(): Promise<Db> {
  const d = open();
  if (process.env.AVERT_READ_ONLY) return d;
  await d.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
  const done = new Set((await d.query('SELECT name FROM schema_migrations', [], false)).map((r) => r.name));
  const dir = new URL('./sql/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (!done.has(f)) await d.exec(`${readFileSync(new URL(f, dir), 'utf8')}\nINSERT INTO schema_migrations (name) VALUES ('${f}');`);
  }
  return d;
}

/** Run one SQL statement with positional parameters. AVERT_READ_ONLY runs it in a read-only transaction. */
export async function query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await (db ??= connect()).then((d) => d.query(sql, params, !!process.env.AVERT_READ_ONLY))) as T[];
}

export async function close(): Promise<void> {
  const d = await db;
  db = undefined;
  await d?.close();
}

/** One graph per repository: `avert:<owner>__<name>`, or `avert:<dirname>` for local paths. It is the `repo` column in every table. */
export function graphName(repo: string): string {
  const gh = repo.match(/github\.com[/:]([^/]+)\/([^/?#]+?)(?:\.git)?(?:[/?#]|$)/);
  const slug = gh ? `${gh[1]}__${gh[2]}` : repo.replace(/\/+$/, '').split('/').pop()!;
  return repo.startsWith('avert:') ? repo : `avert:${slug.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;
}

export async function listRepoGraphs(): Promise<string[]> {
  return (await query<{ name: string }>(Q.LIST_REPOS)).map((r) => r.name);
}

/**
 * Graphs the read-only server (hosted demo, `avert web`) may serve. AVERT_PUBLIC_GRAPHS (comma-separated) names them; without it a
 * local run serves every repo graph, and a production run serves none, so a private graph is never public by accident.
 */
export async function publicGraphs(): Promise<string[]> {
  const all = await listRepoGraphs();
  const allow = process.env.AVERT_PUBLIC_GRAPHS?.split(',').map((g) => g.trim()).filter(Boolean);
  if (allow) return all.filter((g) => allow.includes(g));
  return process.env.NODE_ENV === 'production' ? [] : all;
}
