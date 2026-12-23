import { afterEach, expect, test } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getSchemaSql, migrate } from "@/src/server/db/migrate";
import { MIGRATIONS, SCHEMA_VERSION, rebuildTable } from "@/src/server/db/migrations";

const dirs: string[] = [];
const tempDb = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-migrate-"));
  dirs.push(dir);
  return path.join(dir, "valryn.db");
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("a new database is created at the current schema version", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
});

test("an unversioned 0.2.0 database is upgraded in place, backed up first, and keeps its rows", () => {
  const file = tempDb();
  const old = new Database(file);
  old.exec(getSchemaSql());
  old.prepare("INSERT INTO settings (key, value) VALUES ('kept', 'yes')").run();
  expect(old.pragma("user_version", { simple: true })).toBe(0);
  old.close();

  const db = new Database(file);
  migrate(db);
  expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  expect(db.prepare("SELECT value FROM settings WHERE key = 'kept'").get()).toEqual({ value: "yes" });
  expect(fs.existsSync(`${file}.bak-v0`)).toBe(true);
  db.close();
});

test("a database from a newer Valryn is refused rather than touched", () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
  expect(() => migrate(db)).toThrow(/newer than this Valryn/);
});

test("a failing step rolls back and leaves the version where it was", () => {
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  const step = {
    version: SCHEMA_VERSION + 1,
    description: "test",
    up: (d: Database.Database) => {
      d.exec("INSERT INTO settings (key, value) VALUES ('half', 'done')");
      throw new Error("boom");
    },
  };
  MIGRATIONS.push(step);
  try {
    expect(() => migrate(db)).toThrow("boom");
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT 1 FROM settings WHERE key = 'half'").get()).toBeUndefined();
  } finally {
    MIGRATIONS.pop();
  }
});

test("rebuildTable widens a CHECK constraint and keeps the rows", () => {
  const db = new Database(":memory:");
  db.exec(
    `CREATE TABLE backends (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('local')), url TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 0)`,
  );
  db.prepare("INSERT INTO backends (id, name, kind, url) VALUES ('a', 'ComfyUI', 'local', 'http://127.0.0.1:8188')").run();
  expect(() => db.prepare("INSERT INTO backends (id, name, kind, url) VALUES ('b', 'FAL', 'fal', 'https://fal.ai')").run()).toThrow();
  rebuildTable(db, getSchemaSql(), "backends");
  db.prepare("INSERT INTO backends (id, name, kind, url) VALUES ('b', 'FAL', 'fal', 'https://fal.ai')").run();
  expect(db.prepare("SELECT id FROM backends ORDER BY id").all()).toEqual([{ id: "a" }, { id: "b" }]);
});

/** This schema as version 1 shipped it: jobs without the face types, and no cost index. */
const v1Schema = () =>
  getSchemaSql()
    .replace(", 'face_check', 'face_fix'", "")
    .replace(/CREATE INDEX IF NOT EXISTS idx_activity_events_job_cost[^;]*;/, "");

test("a version 1 database gains the face job types and the cost index, and keeps its jobs", () => {
  const db = new Database(":memory:");
  db.exec(v1Schema());
  db.pragma("user_version = 1");
  db.prepare(
    "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'registration-only-p', 'P', 'now')",
  ).run();
  const insert = (id: string, type: string) =>
    db
      .prepare("INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES (?, 'p', ?, 'done', '{}', 'now')")
      .run(id, type);
  insert("kept", "assemble");
  expect(() => insert("face", "face_fix")).toThrow(/CHECK/);
  migrate(db);
  insert("face", "face_fix");
  expect(db.prepare("SELECT id FROM jobs ORDER BY id").all()).toEqual([{ id: "face" }, { id: "kept" }]);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_activity_events_job_cost'").get()).toBeTruthy();
  expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
});

test("a job's newest cost event is found by index, not by reading the whole activity log per job", () => {
  const db = new Database(":memory:");
  migrate(db);
  const plan = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT (SELECT json_extract(e.cost_json, '$.usd') FROM activity_events e
    WHERE e.job_id = j.id AND e.cost_json IS NOT NULL ORDER BY e.id DESC LIMIT 1) FROM jobs j`,
    )
    .all() as Array<{ detail: string }>;
  expect(plan.map((row) => row.detail).join("\n")).toMatch(/SEARCH e USING INDEX idx_activity_events_job_cost/);
});

test("a version 3 database gains the job indexes, and the queue and Jobs lists use them", () => {
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  const names = ["idx_jobs_created", "idx_jobs_project_created", "idx_jobs_canceled_remote"];
  for (const name of names) db.exec(`DROP INDEX ${name}`);
  db.pragma("user_version = 3");
  migrate(db);
  const plan = (sql: string) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((row) => row.detail).join("\n");
  expect(
    plan("SELECT * FROM jobs WHERE status = 'running' OR (status = 'canceled' AND remote_id IS NOT NULL) ORDER BY created_at, rowid"),
  ).toMatch(/idx_jobs_canceled_remote/);
  expect(plan("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 50")).toMatch(/idx_jobs_created/);
  expect(plan("SELECT * FROM jobs WHERE project_id = 'p' ORDER BY created_at DESC LIMIT 50")).toMatch(/idx_jobs_project_created/);
});
