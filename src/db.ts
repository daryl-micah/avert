import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import * as Q from './queries.js';

export type Row = Record<string, any>;

export type QueryFn = <T = Row>(sql: string, params?: unknown[]) => Promise<T[]>;

interface Db {
  exec(sql: string): Promise<unknown>;
  query(sql: string, params: unknown[], readOnly: boolean): Promise<Row[]>;
  /** Run fn in one transaction; on Postgres under a per-key advisory lock. */
  tx<T>(key: string, fn: (q: QueryFn) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** PGlite corrupts its folder when two processes open it, so hold a pid lock file beside it; a dead pid's lock is stale. */
function lockFolder(dir: string): () => void {
  const file = `${dir.replace(/\/+$/, '')}.lock`;
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(file, 'utf8'));
      let alive = true;
      try { process.kill(pid, 0); } catch (k) { alive = (k as NodeJS.ErrnoException).code === 'EPERM'; }
      if (alive || attempt > 2) throw new Error(`${dir} is in use by process ${pid}: embedded PGlite allows one process at a time. Set DATABASE_URL to a Postgres server to run several.`);
      unlinkSync(file);
    }
  }
  let held = true;
  const release = () => { if (held) { held = false; try { unlinkSync(file); } catch { /* already gone */ } } };
  process.once('exit', release);
  return release;
}

// DATABASE_URL (Postgres, e.g. Neon) when set; otherwise PGlite, Postgres compiled to WASM, in AVERT_DATA_DIR
// (default ~/.avert/db; `memory://` for tests). PGlite holds one process at a time; use DATABASE_URL to share a database.
function open(): Db {
  if (!process.env.DATABASE_URL && process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL is required when NODE_ENV=production.');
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
      async tx(key, fn) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
          const out = await fn(async (sql, params = []) => (await c.query(sql, params as any[])).rows);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          c.release();
        }
      },
      close: () => pool.end(),
    };
  }
  const dir = process.env.AVERT_DATA_DIR ?? join(homedir(), '.avert', 'db');
  const memory = dir.startsWith('memory:');
  if (!memory) mkdirSync(dir, { recursive: true });
  const unlock = memory ? () => {} : lockFolder(dir);
  const lite = new PGlite(dir);
  return {
    exec: (sql) => lite.exec(sql),
    query: async (sql, params, readOnly) => readOnly
      ? lite.transaction(async (tx) => { await tx.exec('SET TRANSACTION READ ONLY'); return (await tx.query(sql, params)).rows as Row[]; })
      : (await lite.query(sql, params)).rows as Row[],
    // exec accepts several statements (a migration file) but no params
    tx: (_key, fn) => lite.transaction((t) => fn(async (sql, params = []) =>
      (params.length ? (await t.query(sql, params)).rows : ((await t.exec(sql)).at(-1)?.rows ?? [])) as any[])),
    close: async () => { await lite.close(); unlock(); },
  };
}

let db: Promise<Db> | undefined;

/** Numbered migrations in src/sql/, applied once each. The hosted read-only user cannot create tables, so it skips them. */
async function connect(): Promise<Db> {
  const d = open();
  if (process.env.AVERT_READ_ONLY) return d;
  try {
    await d.tx('avert:migrate', async (q) => {
      await q('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
      const done = new Set((await q('SELECT name FROM schema_migrations')).map((r) => r.name));
      const dir = new URL('./sql/', import.meta.url);
      for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
        if (done.has(f)) continue;
        await q(readFileSync(new URL(f, dir), 'utf8'));
        await q('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      }
    });
  } catch (e) {
    await d.close().catch(() => {});
    throw e;
  }
  return d;
}

/** Run one SQL statement with positional parameters. AVERT_READ_ONLY runs it in a read-only transaction. */
export async function query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  const d = await open_();
  return (await d.query(sql, params, !!process.env.AVERT_READ_ONLY)) as T[];
}

/** Run fn with a query function bound to one transaction (per-repo lock on Postgres), so concurrent writers to a repo take turns. */
export async function transaction<T>(repo: string, fn: (q: QueryFn) => Promise<T>): Promise<T> {
  return (await open_()).tx(repo, fn);
}

async function open_(): Promise<Db> {
  db ??= connect();
  try { return await db; } catch (e) { db = undefined; throw e; }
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
