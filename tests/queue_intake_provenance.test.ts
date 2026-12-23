import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";

const testMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-intake-test-"));
process.env.VALRYN_MEDIA_DIR = testMediaDir;

// Remove only this file's unique mkdtemp fixture directory after its tests finish.
afterAll(() => {
  delete process.env.VALRYN_MEDIA_DIR;
  fs.rmSync(testMediaDir, { recursive: true, force: true });
});

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/fal/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/fal/client")>()),
  generateImageWithFal: vi.fn().mockRejectedValue(new Error("stop after capturing dispatch")),
  resolveFalApiKey: () => "test-fal-key",
}));

const { migrate } = await import("../src/server/db/migrate");
const { createProject, stageFile } = await import("./helpers/project");
const qwen = await import("../src/server/comfy/graphs/qwen_image");
const { enqueueAssetImage } = await import("../src/server/queue/intake");
const { JobQueueWorker, getQueueWorker } = await import("../src/server/queue/worker");
const fal = await import("../src/server/fal/client");
const { projectOp } = await import("./helpers/api");

/**
 * Task 9 — a FAL image job never builds-and-discards a Qwen graph, never
 * carries a Qwen checkpoint filename, and is never grouped with a Qwen
 * Comfy job by `selectNextJob`'s checkpoint-based dispatch ordering.
 */
describe("queue intake: FAL image job provenance", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test-fal-key')").run();
    db.prepare("UPDATE backends SET last_status = 'connected' WHERE id = 'fal-default'").run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)").run(
      JSON.stringify({ connection_id: "fal-default" }),
    );
  });

  afterEach(async () => {
    // Queuing through an op kicks the app's worker; let that tick finish before its database closes.
    await getQueueWorker().whenIdle();
    db.close();
  });

  it("never calls buildQwenImageGraph for a FAL image job, and records the Sunburst model with no checkpoint", () => {
    const project = createProject({ name: "Intake Project", aspect_ratio: "16:9" }, db);
    const buildQwenGraphSpy = vi.spyOn(qwen, "buildQwenImageGraph");

    const result = enqueueAssetImage({
      projectId: project.id,
      prompt: "A lighthouse at dusk",
      aspectRatio: "16:9",
      imageQuality: "1080p",
      falQuality: "low",
      count: 1,
      notify: false,
      db,
    });

    expect(buildQwenGraphSpy).not.toHaveBeenCalled();
    expect(result.modelId).toBe("openai/gpt-image-2.6/sunburst/text-to-image");

    const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(result.jobIds[0]) as any;
    const params = JSON.parse(job.params_json);
    expect(params.model_id).toBe("openai/gpt-image-2.6/sunburst/text-to-image");
    expect(params.checkpoint).toBeUndefined();
    expect(params.promptGraph).toBeUndefined();

    // With references, routes to sunburst/edit
    const reference = stageFile(project.id, "ref1.png");
    const resultWithRef = enqueueAssetImage({
      projectId: project.id,
      prompt: "A lighthouse at dusk",
      aspectRatio: "16:9",
      imageQuality: "1080p",
      falQuality: "low",
      referenceImages: [reference],
      count: 1,
      notify: false,
      db,
    });
    expect(resultWithRef.modelId).toBe("openai/gpt-image-2.6/sunburst/edit");
    // What the reference was when queued, so the worker refuses one that changed since.
    const withRef = JSON.parse((db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(resultWithRef.jobIds[0]) as any).params_json);
    expect(withRef.reference_fingerprints).toEqual([{ file_path: reference, fingerprint: expect.stringMatching(/^[a-f0-9]{16,}/) }]);
    expect(() =>
      enqueueAssetImage({
        projectId: project.id,
        prompt: "x",
        aspectRatio: "16:9",
        imageQuality: "1080p",
        referenceImages: [`/data/assets/${project.id}/gone.png`],
        count: 1,
        notify: false,
        db,
      }),
    ).toThrow(/Reference image is missing/);

    expect(() =>
      enqueueAssetImage({
        projectId: project.id,
        prompt: "A lighthouse at dusk",
        aspectRatio: "16:9",
        imageQuality: "1080p",
        referenceImages: ["/data/assets/a-different-project/ref1.png"],
        count: 1,
        notify: false,
        db,
      }),
    ).toThrow(/does not belong to project/);

    buildQwenGraphSpy.mockRestore();
  });

  it("never groups a FAL image job with a Qwen Comfy job in selectNextJob's checkpoint dispatch order", () => {
    const project = createProject({ name: "Grouping Project", aspect_ratio: "16:9" }, db);

    // A Qwen (Comfy) job, queued first. Routing is forged as "fal" purely so
    // both jobs are equally dispatch-ready — only the checkpoint field is
    // under test here, not routing readiness.
    const qwenJobId = "qwen-job-1";
    db.prepare(
      `INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
       VALUES (?, ?, 'image_generate', 'queued', ?, 0, ?)`,
    ).run(
      qwenJobId,
      project.id,
      JSON.stringify({ checkpoint: "qwen_image_2.1_int8_convrot.safetensors", routing: { provider: "fal" } }),
      new Date(Date.now() - 1000).toISOString(),
    );

    // A FAL image job, queued second, with no checkpoint.
    const falResult = enqueueAssetImage({
      projectId: project.id,
      prompt: "A second still",
      aspectRatio: "16:9",
      imageQuality: "1080p",
      count: 1,
      notify: false,
      db,
    });
    db.prepare("UPDATE jobs SET status = 'queued' WHERE id = ?").run(falResult.jobIds[0]);

    const worker = new JobQueueWorker(false);
    // Pretend the worker just finished a Qwen job — dispatch order groups by checkpoint.
    (worker as any).lastCheckpoint = "qwen_image_2.1_int8_convrot.safetensors";

    const selected = (worker as any).selectNextJob(db);
    // With a Qwen checkpoint active, the Qwen job groups with it; the FAL
    // job (checkpoint undefined) must not be picked as if it matched.
    expect(selected.id).toBe(qwenJobId);
  });
});

describe("queue intake: the server owns image routing", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test-fal-key')").run();
    db.prepare("UPDATE backends SET last_status = 'connected' WHERE id = 'fal-default'").run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)").run(
      JSON.stringify({ connection_id: "fal-default" }),
    );
    vi.mocked(fal.generateImageWithFal).mockClear();
  });

  afterEach(async () => {
    // Queuing through an op kicks the app's worker; let that tick finish before its database closes.
    await getQueueWorker().whenIdle();
    db.close();
  });

  it("refuses a caller's own routing, and dispatches the routed endpoint", async () => {
    const project = createProject({ name: "Routing Project", aspect_ratio: "16:9" }, db);
    const input = { targets: ["unassigned"], new_view: true, prompt: "A lighthouse", allow_unknown_cost: true };
    // Keys the op does not take, such as a caller's own routing, are refused before intake.
    const refused = await projectOp(project.id, "generate_images", {
      ...input,
      model_id: "fal-ai/caller-chosen-model",
      snapshot: {
        identity: { project_id: project.id },
        media: { references: [], frame_anchors: {} },
        routing: { model_id: "fal-ai/caller-chosen-model" },
      },
    });
    expect(refused.status).toBe(400);
    expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
    const res = await projectOp(project.id, "generate_images", input);
    expect(res.status).toBe(200);
    const jobId = res.result.items[0].job_ids[0];
    const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
    const params = JSON.parse(job.params_json);
    expect(params.snapshot).toBeUndefined();
    expect(params.model_id).toBe("openai/gpt-image-2.6/sunburst/text-to-image");

    const worker: any = new JobQueueWorker(false);
    await worker.processFalJob(job, db, "fal-default", "test-fal-key");
    expect(vi.mocked(fal.generateImageWithFal).mock.calls[0][0].modelId).toBe("openai/gpt-image-2.6/sunburst/text-to-image");
  });

  it("prefers server routing over a snapshot routing already stored on a job", async () => {
    const project = createProject({ name: "Stored Project", aspect_ratio: "16:9" }, db);
    const params = {
      sketch: true,
      prompt: "A lighthouse",
      routing: {
        schema_version: 2,
        provider: "fal",
        connection_id: "fal-default",
        model_id: "openai/gpt-image-2.6/sunburst/text-to-image",
      },
      snapshot: {
        identity: { project_id: project.id },
        media: { references: [], frame_anchors: {} },
        routing: { model_id: "fal-ai/caller-chosen-model" },
      },
    };
    db.prepare(
      "INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('stored', ?, 'image_generate', 'queued', ?, 'now')",
    ).run(project.id, JSON.stringify(params));
    const job = db.prepare("SELECT * FROM jobs WHERE id = 'stored'").get();
    const worker: any = new JobQueueWorker(false);
    await worker.processFalJob(job, db, "fal-default", "test-fal-key");
    expect(vi.mocked(fal.generateImageWithFal).mock.calls[0][0].modelId).toBe("openai/gpt-image-2.6/sunburst/text-to-image");
  });

  it("refuses a queued snapshot that names a different project than its job", async () => {
    const owner = createProject({ name: "Owner", aspect_ratio: "16:9" }, db);
    const other = createProject({ name: "Other", aspect_ratio: "16:9" }, db);
    const params = {
      sketch: true,
      prompt: "x",
      routing: {
        schema_version: 2,
        provider: "fal",
        connection_id: "fal-default",
        model_id: "openai/gpt-image-2.6/sunburst/text-to-image",
      },
      snapshot: { identity: { project_id: other.id }, media: { references: [], frame_anchors: {} } },
    };
    db.prepare(
      "INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('foreign', ?, 'image_generate', 'queued', ?, 'now')",
    ).run(owner.id, JSON.stringify(params));
    const job = db.prepare("SELECT * FROM jobs WHERE id = 'foreign'").get();
    const worker: any = new JobQueueWorker(false);
    await worker.processFalJob(job, db, "fal-default", "test-fal-key");
    expect(fal.generateImageWithFal).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status, error FROM jobs WHERE id = 'foreign'").get() as any).toMatchObject({
      status: "failed",
      error: expect.stringContaining("does not belong"),
    });
  });
});
