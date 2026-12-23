import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { listBackends } from "../src/server/db/accessors/backends";
import { getSetting, setSetting, getAllSettings } from "../src/server/db/accessors/settings";

describe("SQLite Database Layer & Migrations", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  it("migrates schema and seeds default local backend and settings", () => {
    const backends = listBackends(db);
    expect(backends.length).toBeGreaterThanOrEqual(2);
    const local = backends.find((b) => b.kind === "local");
    expect(local).toBeDefined();
    expect(local?.name).toBe("ComfyUI");
    expect(local?.url).toBe("http://127.0.0.1:8188");
    expect(local?.is_active).toBe(1);

    const fal = backends.find((b) => b.kind === "fal");
    expect(fal).toBeDefined();
    expect(fal?.name).toBe("FAL.AI");
    expect(fal?.url).toBe("https://fal.ai");
    expect(fal?.is_active).toBe(0);

    // Checkpoint grouping is on by default; strict story order is the opt-out.
    expect(getSetting("dispatch_strict_order", db)).toBe("false");

    // It runs on every connection, so running it again changes nothing.
    migrate(db);
    expect(listBackends(db).length).toBe(backends.length);
  });

  it("holds app state only: no table for a project's content", () => {
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>
    )
      .map((row) => row.name)
      .sort();
    // `model_downloads` is app state too: which weights the user asked to
    // install for a connection, not any project's content.
    expect(tables).toEqual(["activity_events", "backends", "jobs", "model_downloads", "project_roots", "settings"]);
  });

  it("stores and retrieves arbitrary key-value settings", () => {
    setSetting("license_h3_acknowledged", "true", db);
    expect(getSetting("license_h3_acknowledged", db)).toBe("true");

    const all = getAllSettings(db);
    expect(all["license_h3_acknowledged"]).toBe("true");
  });
});
