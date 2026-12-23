import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { log, logCost, logWarn, readLog, readCostEvents, clearLog } from "../src/server/logs";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(fs.readFileSync(path.resolve("src/server/db/schema.sql"), "utf8"));
});
afterEach(() => db.close());

describe("SQLite activity history", () => {
  it("never stores a key that provider or CLI text echoed", () => {
    logWarn("modal", "auth failed: Authorization: Bearer abcdef1234567890", "token=ak-ABCDEFGHIJKLMNOPQRST");
    const row = db.prepare("SELECT message, detail FROM activity_events").get() as { message: string; detail: string };
    expect(row.message).not.toContain("abcdef1234567890");
    expect(row.detail).not.toContain("ABCDEFGHIJKLMNOPQRST");
    expect(row.message).toContain("[redacted]");
  });

  it("keeps newest first and collapses interleaved diagnostic repeats", () => {
    for (let i = 0; i < 3; i++) {
      logWarn("backend", "not responding", "ECONNREFUSED");
      logWarn("modal", "request failed", "404");
    }
    expect(db.prepare("SELECT count(*) AS n FROM activity_events").get()).toEqual({ n: 6 });
    const entries = readLog();
    expect(entries).toHaveLength(2);
    expect(entries.find((entry) => entry.source === "backend")?.count).toBe(3);
    expect(entries.find((entry) => entry.source === "modal")?.count).toBe(3);
  });

  it("keeps individual cost events and retains them when logs are cleared", () => {
    const cost = { system: "modal" as const, kind: "video" as const, status: "done" as const, usd: 0.1, job_id: "job-a" };
    logCost(cost, "Video · $0.100");
    logCost(cost, "Video · $0.100");
    log("error", "queue", "connection failed");
    expect(readLog()).toHaveLength(3);
    clearLog();
    expect(readLog()).toHaveLength(2);
    expect(readLog()[0].cost).toEqual(cost);
    expect(db.prepare("SELECT count(*) AS n FROM activity_events").get()).toEqual({ n: 2 });
  });

  it("removes project costs through the project deletion cascade", () => {
    db.prepare(
      "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'registration-only-p', 'Test', 'now')",
    ).run();
    logCost({ system: "modal", kind: "video", status: "done", usd: 0.1, project_id: "p", job_id: "j" }, "Video");
    expect(readLog()).toHaveLength(1);
    db.prepare("DELETE FROM project_roots WHERE project_id = 'p'").run();
    expect(readLog()).toHaveLength(0);
    logCost({ system: "modal", kind: "video", status: "done", usd: 0.1, project_id: "p", job_id: "late" }, "Late completion");
    expect(readLog()).toHaveLength(0);
  });

  it("bounds a read without deleting older database events", () => {
    logCost({ system: "modal", kind: "idle", status: "done", usd: 0.03 }, "Earlier cost");
    for (let i = 0; i < 1100; i++) log("info", "queue", `job ${i}`);
    expect(readLog({ limit: 2000 })).toHaveLength(1000);
    expect(readLog()[0].message).toBe("job 1099");
    expect(readCostEvents().map((entry) => entry.message)).toEqual(["Earlier cost"]);
    expect(db.prepare("SELECT count(*) AS n FROM activity_events").get()).toEqual({ n: 1101 });
  });
});

describe("Modal warm-up and idle jobs", () => {
  it("records each warm-up once as a finished job with its cost, counted once by the budget", async () => {
    const { recordModalBoots, recordModalCostJob } = await import("../src/server/queue/modal-cost");
    const { setBudget, getBudget } = await import("../src/server/queue/budget");
    const { costOf } = await import("../src/server/cost");
    db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'x', 'P', '2020')").run();
    setBudget(db, "p", 10);
    const state = { boots: [{ attempt: 1, boot_seconds: 40 }] };
    recordModalBoots(db, { id: "job-1", project_id: "p" }, state);
    recordModalBoots(db, { id: "job-1", project_id: "p" }, state);
    recordModalCostJob(db, { type: "modal_idle", projectId: "p", seconds: 20, forJobId: "job-1" });
    const jobs = db.prepare("SELECT id, type, status, cost_usd, cost_basis FROM jobs ORDER BY type DESC").all() as Array<
      Record<string, unknown>
    >;
    expect(jobs).toMatchObject([
      { type: "modal_warmup", status: "done", cost_usd: costOf(40), cost_basis: "estimated" },
      { type: "modal_idle", status: "done", cost_usd: costOf(20), cost_basis: "estimated" },
    ]);
    const events = readCostEvents();
    expect(events.map((event) => event.cost?.kind).sort()).toEqual(["boot", "idle"]);
    expect(events.every((event) => jobs.some((job) => job.id === event.cost?.job_id))).toBe(true);
    expect(getBudget(db, "p").known_spent_usd).toBeCloseTo(costOf(60));
  });

  it("prices warm-up at the GPU that booted, and idle at the GPU of the job it followed", async () => {
    const { recordModalBoots, recordModalCostJob } = await import("../src/server/queue/modal-cost");
    const { costOnGpu } = await import("../src/server/cost");
    db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', 'x', 'P', '2020')").run();
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, created_at, gpu_attempts_json)
      VALUES ('job-b', 'p', 'image_generate', 'done', '{}', 'now', ?)`,
    ).run(JSON.stringify([{ attempt: 1, gpu_seconds: 9, complete: true, gpu: "NVIDIA B200" }]));
    recordModalBoots(db, { id: "job-b", project_id: "p" }, { boots: [{ attempt: 1, boot_seconds: 40, gpu: "NVIDIA B200" }] });
    recordModalCostJob(db, { type: "modal_idle", projectId: "p", seconds: 20, forJobId: "job-b" });
    const rows = db.prepare("SELECT type, cost_usd FROM jobs WHERE type LIKE 'modal_%' ORDER BY type DESC").all() as Array<{
      type: string;
      cost_usd: number;
    }>;
    expect(rows[0].cost_usd).toBeCloseTo(costOnGpu(40, "NVIDIA B200")!, 10);
    expect(rows[1].cost_usd).toBeCloseTo(costOnGpu(20, "NVIDIA B200")!, 10);
    expect(readCostEvents().every((event) => /B200/.test(event.cost?.formula ?? ""))).toBe(true);
  });
});
