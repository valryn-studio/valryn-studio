import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";
import { listProviders, resolveOperationRouting, deriveJobOperationalState, setRememberedProvider } from "../src/server/providers/routing";
import { enqueueVideoMatte } from "../src/server/queue/intake";
import { JobQueueWorker } from "../src/server/queue/worker";
import { GET as handleSettingsGet } from "../app/api/settings/route";
import { POST as handleBackendsPost } from "../app/api/backends/route";
import * as queueRoute from "../app/api/queue/route";
import { projectOp } from "./helpers/api";
const handleQueueGet = queueRoute.GET;
import { createProject } from "./helpers/project";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
// These tests dispatch real workers; no path may reach FAL with a real client.
vi.mock("../src/server/fal/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/fal/client")>()),
  generateImageWithFal: vi.fn().mockRejectedValue(new Error("FAL is mocked in this test")),
  generateVideoWithFalWorkflow: vi.fn().mockRejectedValue(new Error("FAL is mocked in this test")),
  generateImageWithFalWorkflow: vi.fn().mockRejectedValue(new Error("FAL is mocked in this test")),
  recoverFalJob: vi.fn().mockRejectedValue(new Error("FAL is mocked in this test")),
  cancelFalJob: vi.fn().mockResolvedValue(undefined),
  downloadMediaFile: vi.fn().mockRejectedValue(new Error("FAL is mocked in this test")),
  testFalApiKey: vi.fn().mockResolvedValue({ valid: false, error: "FAL is mocked in this test" }),
  getFalBilling: vi.fn().mockResolvedValue(null),
}));

describe("Connection provider policy", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(getSchemaSql());
    delete process.env.FAL_KEY;
    vi.clearAllMocks();
  });

  afterEach(() => {
    db.close();
    vi.restoreAllMocks();
  });

  it("allows configuring Modal, Local ComfyUI, and FAL without environment variables", async () => {
    // 1. Post a Modal backend
    const modalReq = new Request("http://localhost:3000/api/backends", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Modal Cloud", url: "https://my-app.modal.run", kind: "modal" }),
    });
    const mRes = await handleBackendsPost(modalReq);
    expect(mRes.status).toBe(201);
    const mBody = await mRes.json();
    expect(mBody.success).toBe(true);

    // 2. Post a Local ComfyUI backend
    const localReq = new Request("http://localhost:3000/api/backends", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Local 4090", url: "http://127.0.0.1:8188", kind: "local" }),
    });
    const lRes = await handleBackendsPost(localReq);
    expect(lRes.status).toBe(201);
    const lBody = await lRes.json();
    expect(lBody.success).toBe(true);

    // 3. Settings returns providers for configured connections
    const sRes = await handleSettingsGet();
    expect(sRes.status).toBe(200);
    const sBody = await sRes.json();
    expect(sBody.providers).toBeDefined();
    const kinds = sBody.providers.map((p: any) => p.provider);
    expect(kinds).toContain("modal");
    expect(kinds).toContain("local");
  });

  it("opening dropdown and loading workspace make 0 requests to *.modal.run GPU endpoints", async () => {
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('modal-1', 'Modal Cloud', 'modal', 'https://gpu-app.modal.run', 1)",
    ).run();
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('local-1', 'Local 4090', 'local', 'http://127.0.0.1:8188', 0)",
    ).run();

    const originalFetch = global.fetch;
    const fetchSpy = vi.fn().mockImplementation(async (url: any, ...args: any[]) => {
      const urlStr = String(url);
      if (urlStr.includes("modal.run")) {
        throw new Error(`Forbidden remote call to Modal GPU endpoint during workspace load/dropdown open: ${urlStr}`);
      }
      return originalFetch(url, ...args);
    });
    global.fetch = fetchSpy;

    try {
      const sRes = await handleSettingsGet();
      expect(sRes.status).toBe(200);
      const sBody = await sRes.json();
      expect(sBody.providers).toBeDefined();
      expect(sBody.providers.map((p: any) => p.provider)).toEqual(["fal", "local", "modal", "runninghub"]);

      const providers = listProviders(db);
      expect(providers).toHaveLength(4);

      const modalCalls = fetchSpy.mock.calls.filter((c) => String(c[0]).includes("modal.run"));
      expect(modalCalls).toHaveLength(0);
      // Listing never asks RunningHub either: its status is the last test, and a test is a click.
      expect(fetchSpy.mock.calls.filter((c) => String(c[0]).includes("runninghub.ai"))).toHaveLength(0);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("dispatches a ready FAL job past a paused head unless strict order is on", () => {
    db.prepare(
      "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p1', 'registration-only-p1', 'P1', 'now')",
    ).run();

    // 1. Paused job with missing connection at head of queue
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, created_at)
      VALUES ('job-paused', 'p1', 'video_generate', 'queued', ?, '2026-09-11T10:00:00Z')`,
    ).run(
      JSON.stringify({
        routing: { schema_version: 2, provider: "modal", connection_id: "missing-backend-id", model_id: "MiniMax-H3" },
      }),
    );

    // 2. Ready FAL image job queued second
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test-fal-key')").run();
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, created_at)
      VALUES ('job-fal-img', 'p1', 'image_generate', 'queued', ?, '2026-09-11T10:05:00Z')`,
    ).run(
      JSON.stringify({
        routing: {
          schema_version: 2,
          provider: "fal",
          connection_id: "fal-default",
          model_id: "openai/gpt-image-2.6/sunburst/text-to-image",
        },
      }),
    );

    const worker = new JobQueueWorker(false);

    // Default: strict order is off -> skips paused head
    const selected = (worker as any).selectNextJob(db);
    expect(selected).toBeDefined();
    expect(selected.id).toBe("job-fal-img");

    // If strict order is explicitly enabled:
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('dispatch_strict_order', 'true')").run();
    const selectedStrict = (worker as any).selectNextJob(db);
    expect(selectedStrict).toBeUndefined(); // Paused head blocks queue
  });

  it("holds new dispatch while a running remote job is unresolved", async () => {
    db.prepare(
      "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p1', 'registration-only-p1', 'P1', 'now')",
    ).run();
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('modal-1', 'Modal 1', 'modal', 'https://modal.run', 1)",
    ).run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test-fal-key')").run();

    // Running Modal job
    db.prepare(
      `INSERT INTO jobs (id, project_id, backend_id, type, status, params_json, remote_id, created_at)
      VALUES ('running-modal', 'p1', 'modal-1', 'video_generate', 'running', '{}', 'prompt-abc', '2026-09-11T10:00:00Z')`,
    ).run();

    // Ready FAL image job
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, created_at)
      VALUES ('ready-fal', 'p1', 'image_generate', 'queued', ?, '2026-09-11T10:05:00Z')`,
    ).run(
      JSON.stringify({
        routing: {
          schema_version: 2,
          provider: "fal",
          connection_id: "fal-default",
          model_id: "openai/gpt-image-2.6/sunburst/text-to-image",
        },
      }),
    );

    const worker = new JobQueueWorker(false);
    const processFalJobSpy = vi.spyOn(worker as any, "processFalJob").mockResolvedValue(undefined);

    await worker.tick();

    // Ready FAL job must NOT dispatch while running remote job is unresolved
    expect(processFalJobSpy).not.toHaveBeenCalled();
  });

  it("makes no Modal request from idle queue and settings reads", async () => {
    db.prepare(
      "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p1', 'registration-only-p1', 'P1', 'now')",
    ).run();
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('modal-dev', 'Modal Dev', 'modal', 'https://modal.run', 1)",
    ).run();

    const fetchSpy = vi.spyOn(global, "fetch").mockImplementation(async (url: any) => {
      if (String(url).includes("modal.run")) {
        throw new Error("Illegal GPU wake during idle check!");
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const queueReq = new Request("http://localhost:3000/api/queue");
    const qRes = await handleQueueGet(queueReq);
    expect(qRes.status).toBe(200);

    const sRes = await handleSettingsGet();
    expect(sRes.status).toBe(200);

    const modalFetches = fetchSpy.mock.calls.filter(([url]) => String(url).includes("modal.run"));
    expect(modalFetches.length).toBe(0);
  });

  it("routes background removal to BiRefNet on FAL or Local, and refuses it on Modal, which has no BiRefNet", () => {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test-fal-key')").run();
    db.prepare("INSERT INTO backends (id, name, kind, url, is_active) VALUES ('fal-default', 'FAL.AI', 'fal', 'https://fal.ai', 1)").run();
    setRememberedProvider("fal-default", db);
    expect(resolveOperationRouting("video_matte", undefined, db)).toMatchObject({ provider: "fal", model_id: "fal-ai/birefnet/v2/video" });
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('local-main', 'Local', 'local', 'http://127.0.0.1:8188', 0, 'connected')",
    ).run();
    setRememberedProvider("local-main", db);
    expect(resolveOperationRouting("video_matte", undefined, db)).toMatchObject({
      provider: "local",
      connection_id: "local-main",
      model_id: "birefnet",
    });
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-main', 'Modal Main', 'modal', 'https://modal.example', 0, 'connected')",
    ).run();
    setRememberedProvider("modal-main", db);
    expect(() => enqueueVideoMatte({ projectId: "p1", source: "unassigned/videos/a.mp4", durationS: 2, db })).toThrow(
      "cannot run it on Modal",
    );
  });

  it("refuses a connection that is not configured instead of guessing its provider from its id", async () => {
    const { resolveGenerationRouting } = await import("../src/server/providers/routing");
    expect(() => resolveGenerationRouting({ kind: "video", connection_id: "my-comfy" }, db)).toThrow(/Unknown connection my-comfy/);
  });

  it("fails a job with no routing snapshot and never dispatches it", async () => {
    db.prepare(
      "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p1', 'registration-only-p1', 'P1', 'now')",
    ).run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test-fal-key')").run();
    db.prepare("INSERT INTO backends (id, name, kind, url, is_active) VALUES ('fal-default', 'FAL.AI', 'fal', 'https://fal.ai', 1)").run();

    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, created_at)
      VALUES ('job-unrouted', 'p1', 'video_generate', 'queued', ?, '2026-09-11T10:00:00Z')`,
    ).run(JSON.stringify({ prompt: "A video that bypassed intake" }));

    const worker = new JobQueueWorker(false);
    const processFalJobSpy = vi.spyOn(worker as any, "processFalJob");

    await worker.tick();

    expect(processFalJobSpy).not.toHaveBeenCalled();

    const jobAfter = db.prepare("SELECT status, error FROM jobs WHERE id = 'job-unrouted'").get() as any;
    expect(jobAfter.status).toBe("failed");
    expect(jobAfter.error).toMatch(/no routing snapshot/);

    // A snapshot that names no provider is refused the same way, never sent to FAL as a default.
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, created_at)
      VALUES ('job-no-provider', 'p1', 'video_generate', 'queued', ?, '2026-09-11T10:01:00Z')`,
    ).run(JSON.stringify({ prompt: "A video", routing: { schema_version: 2, model_id: "minimax-h3" } }));
    await worker.tick();
    expect(processFalJobSpy).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status, error FROM jobs WHERE id = 'job-no-provider'").get()).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/names no provider/),
    });
  });

  it("queues work only through ops, and none takes the retired background tools", async () => {
    const project = createProject({ name: "P1" }, db);
    // The queue route lists and cancels; it has no way to add a job.
    expect("POST" in queueRoute).toBe(false);
    for (const type of ["video_remove_bg", "video_add_bg", "video_export_mov"]) {
      const res = await projectOp(project.id, type, { source_video_path: "x" });
      expect(res.status, type).toBe(404);
    }
    expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
  });

  it("leaves a local assembly ready unconditionally", () => {
    const job = {
      type: "assemble",
      backend_id: null,
      params_json: JSON.stringify({ routing: { schema_version: 2, provider: "local", model_id: "ffmpeg/assemble" } }),
    };
    expect(deriveJobOperationalState(job, db)).toEqual({ ready: true, paused: false });
  });

  it("pauses a job whose pinned connection is deleted instead of falling back to another", async () => {
    db.prepare(
      "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p1', 'registration-only-p1', 'P1', 'now')",
    ).run();
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('comfy-custom', 'Custom Comfy', 'local', 'http://127.0.0.1:8188', 0)",
    ).run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test-fal-key')").run();

    db.prepare(
      `INSERT INTO jobs (id, project_id, backend_id, type, status, params_json, created_at)
      VALUES ('job-comfy-deleted-conn', 'p1', 'comfy-custom', 'image_generate', 'queued', ?, '2026-09-11T10:00:00Z')`,
    ).run(
      JSON.stringify({
        routing: {
          schema_version: 2,
          provider: "local",
          connection_id: "comfy-custom",
          model_id: "qwen-image-2.1",
        },
        prompt: "A test prompt",
      }),
    );

    const before = db.prepare("SELECT * FROM jobs WHERE id = 'job-comfy-deleted-conn'").get() as any;
    expect(deriveJobOperationalState(before, db).ready).toBe(true);

    db.prepare("DELETE FROM backends WHERE id = 'comfy-custom'").run();

    const job = db.prepare("SELECT * FROM jobs WHERE id = 'job-comfy-deleted-conn'").get() as any;
    const opState = deriveJobOperationalState(job, db);
    expect(opState.ready).toBe(false);
    expect(opState.paused).toBe(true);
    expect(opState.reason).toMatch(/The connection pinned to this job has been deleted or is unavailable/);

    const worker = new JobQueueWorker(false);
    const processFalJobSpy = vi.spyOn(worker as any, "processFalJob");

    await worker.tick();

    expect(processFalJobSpy).not.toHaveBeenCalled();

    const jobAfter = db.prepare("SELECT status FROM jobs WHERE id = 'job-comfy-deleted-conn'").get() as any;
    expect(jobAfter.status).toBe("queued");
  });
});
