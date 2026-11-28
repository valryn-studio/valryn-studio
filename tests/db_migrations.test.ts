import { afterEach, expect, test } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSchemaSql, migrate } from '@/src/server/db/migrate';
import { MIGRATIONS, SCHEMA_VERSION, rebuildTable } from '@/src/server/db/migrations';

const dirs: string[] = [];
const tempDb = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valryn-migrate-'));
  dirs.push(dir);
  return path.join(dir, 'valryn.db');
};
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

test('a new database is created at the current schema version', () => {
  const db = new Database(':memory:');
  migrate(db);
  expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
});

test('an unversioned 0.2.0 database is upgraded in place, backed up first, and keeps its rows', () => {
  const file = tempDb();
  const old = new Database(file);
  old.exec(getSchemaSql());
  old.prepare("INSERT INTO settings (key, value) VALUES ('kept', 'yes')").run();
  expect(old.pragma('user_version', { simple: true })).toBe(0);
  old.close();

  const db = new Database(file);
  migrate(db);
  expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  expect(db.prepare("SELECT value FROM settings WHERE key = 'kept'").get()).toEqual({ value: 'yes' });
  expect(fs.existsSync(`${file}.bak-v0`)).toBe(true);
  db.close();
});

test('a database from a newer Valryn is refused rather than touched', () => {
  const db = new Database(':memory:');
  migrate(db);
  db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
  expect(() => migrate(db)).toThrow(/newer than this Valryn/);
});

test('a failing step rolls back and leaves the version where it was', () => {
  const db = new Database(':memory:');
  db.exec(getSchemaSql());
  const step = { version: SCHEMA_VERSION + 1, description: 'test', up: (d: Database.Database) => { d.exec("INSERT INTO settings (key, value) VALUES ('half', 'done')"); throw new Error('boom'); } };
  MIGRATIONS.push(step);
  try {
    expect(() => migrate(db)).toThrow('boom');
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT 1 FROM settings WHERE key = 'half'").get()).toBeUndefined();
  } finally {
    MIGRATIONS.pop();
  }
});

test('rebuildTable widens a CHECK constraint and keeps the rows', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE backends (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('local')), url TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 0)`);
  db.prepare("INSERT INTO backends (id, name, kind, url) VALUES ('a', 'ComfyUI', 'local', 'http://127.0.0.1:8188')").run();
  expect(() => db.prepare("INSERT INTO backends (id, name, kind, url) VALUES ('b', 'FAL', 'fal', 'https://fal.ai')").run()).toThrow();
  rebuildTable(db, getSchemaSql(), 'backends');
  db.prepare("INSERT INTO backends (id, name, kind, url) VALUES ('b', 'FAL', 'fal', 'https://fal.ai')").run();
  expect(db.prepare('SELECT id FROM backends ORDER BY id').all()).toEqual([{ id: 'a' }, { id: 'b' }]);
});
