import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";
import { deriveJobOperationalState } from "../src/server/providers/routing";
import { JobQueueWorker } from "../src/server/queue/worker";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

/**
 * Task 14 item 4 — an unconfigured development video/image selection (no
 * dev_video_backend_id / dev_image_backend_id, no active backend) must pause
 * with a setup message, not silently fall back to whatever backend happens
 * to be marked active.
 */
describe("unconfigured development compute pauses instead of falling back", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(getSchemaSql());
  });

  afterEach(() => {
    db.close();
  });

  it("derives paused with a setup reason for a connectionless dev routing snapshot, and dispatches nothing", async () => {
    db.prepare(
      "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p1', 'registration-only-p1', 'P1', 'now')",
    ).run();

    // An active Modal connection the job never named: the tempting fallback.
    db.prepare("INSERT INTO backends (id, name, kind, url, is_active) VALUES ('modal-1', 'Modal', 'modal', 'https://modal.run', 1)").run();

    const jobId = "job-unconfigured-1";
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
       VALUES (?, 'p1', 'video_generate', 'queued', ?, 0, ?)`,
    ).run(
      jobId,
      JSON.stringify({ routing: { provider: "modal", connection_id: undefined, model_id: "MiniMax-H3" } }),
      new Date().toISOString(),
    );

    const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
    const opState = deriveJobOperationalState(job, db);
    expect(opState.paused).toBe(true);
    expect(opState.ready).toBe(false);
    expect(opState.reason).toMatch(/no modal connection is configured/i);

    // The worker never dispatches this job, and never falls back to an
    // active backend on its own initiative.
    const worker = new JobQueueWorker(false);
    const dispatch = vi.spyOn(worker as any, "processJob").mockResolvedValue(undefined);
    await worker.tick();
    expect(dispatch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId)).toEqual({ status: "queued" });
  });

  it("still dispatches when a development connection is actually configured", async () => {
    db.prepare(
      "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p1', 'registration-only-p1', 'P1', 'now')",
    ).run();
    db.prepare("INSERT INTO backends (id, name, kind, url, is_active) VALUES ('modal-1', 'Modal', 'modal', 'https://modal.run', 1)").run();

    const jobId = "job-configured-1";
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
       VALUES (?, 'p1', 'video_generate', 'queued', ?, 0, ?)`,
    ).run(
      jobId,
      JSON.stringify({ routing: { provider: "modal", connection_id: "modal-1", model_id: "MiniMax-H3" } }),
      new Date().toISOString(),
    );

    const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
    const opState = deriveJobOperationalState(job, db);
    expect(opState.paused).toBe(false);
    expect(opState.ready).toBe(true);

    const worker = new JobQueueWorker(false);
    const dispatch = vi.spyOn(worker as any, "processJob").mockResolvedValue(undefined);
    await worker.tick();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]).toMatchObject([{ id: jobId }, expect.anything(), expect.anything(), "modal-1", "modal"]);
  });
});
