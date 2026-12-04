import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Each test gets a fresh module (own connection) over a temp PGlite folder.
const dir = () => join(mkdtempSync(join(tmpdir(), 'avert-db-')), 'db');
const load = async () => { vi.resetModules(); return import('../src/db.js'); };
afterEach(() => { delete process.env.AVERT_READ_ONLY; delete process.env.NODE_ENV; delete process.env.DATABASE_URL; });

describe('db', () => {
  it('migrations are a no-op the second time, and read-only mode rejects a write', async () => {
    process.env.AVERT_DATA_DIR = dir();
    let db = await load();
    await db.query(`INSERT INTO repos (name, url) VALUES ('avert:x', 'u')`);
    expect(await db.query('SELECT name FROM schema_migrations')).toEqual([{ name: '001_init.sql' }]);
    await db.close();

    db = await load(); // reopen: 001 must not run again (it would fail on CREATE TABLE)
    expect(await db.query('SELECT name FROM repos')).toEqual([{ name: 'avert:x' }]);
    await db.close();

    process.env.AVERT_READ_ONLY = '1';
    db = await load();
    expect(await db.query('SELECT name FROM repos')).toHaveLength(1);
    await expect(db.query(`DELETE FROM repos`)).rejects.toThrow(/read-only/);
    await db.close();
  });

  it('refuses a second open of the same data folder', async () => {
    process.env.AVERT_DATA_DIR = dir();
    const first = await load();
    await first.query('SELECT 1');
    const second = await load();
    await expect(second.query('SELECT 1')).rejects.toThrow(/DATABASE_URL.*several/);
    await first.close();
    await second.query('SELECT 1'); // lock released on close, and a failed connect is not cached
    await second.close();
  });

  it('takes over a stale lock left by a dead process', async () => {
    const d = dir();
    process.env.AVERT_DATA_DIR = d;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(`${d}.lock`, '2147483646');
    const db = await load();
    await db.query('SELECT 1');
    await db.close();
  });

  it('requires DATABASE_URL in production', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.DATABASE_URL;
    const db = await load();
    await expect(db.query('SELECT 1')).rejects.toThrow(/DATABASE_URL is required/);
  });
});
