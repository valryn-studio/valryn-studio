import { it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import path from "path";
import { getSchemaSql } from "../src/server/db/migrate";
import { MEDIA_ROOT } from "../src/server/media/paths";
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/fal/client", () => ({
  generateImageWithFal: vi.fn(),
  generateVideoWithFal: vi.fn(),
  generateReferenceVideoWithFal: vi.fn(),
  downloadMediaFile: vi.fn(),
  resolveFalApiKey: () => "test-key",
  recoverFalJob: vi.fn(),
  cancelFalJob: vi.fn(),
  isTerminalFalError: () => false,
  isAuthFalError: () => false,
}));
const fal = await import("../src/server/fal/client");
const { createProject, projectRoot } = await import("./helpers/project");
const { JobQueueWorker } = await import("../src/server/queue/worker");
let worker: any;
let projectId: string;
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  projectId = createProject({ name: "P" }, db).id;
  db.prepare("INSERT INTO backends(id,name,kind,url,is_active) VALUES('fal','Fal','fal','https://fal.ai',1)").run();
  worker = new JobQueueWorker(false);
});
afterEach(async () => {
  worker.stopPolling();
  db.close();
  vi.restoreAllMocks();
  const dir = path.join(MEDIA_ROOT, projectId);
  for (const file of await fs.readdir(dir).catch(() => [])) await fs.unlink(path.join(dir, file));
  await fs.rmdir(dir).catch(() => {});
});
/** A take's snapshot as intake writes it: what it was conditioned on, its prompt and output. */
function snapshot(
  mode: string,
  media: { references?: Array<{ kind: string; file_path: string }>; start?: string | null },
  prompt: string,
  quality = "768p",
) {
  return {
    identity: { project_id: projectId },
    mode,
    text: { prompt },
    output: { duration_s: 5, quality, aspect_ratio: "16:9" },
    media: { references: media.references ?? [], guide_audio: null, frame_anchors: { start: media.start ?? null, end: null } },
  };
}
function job(type: string, params: any) {
  db.prepare("INSERT INTO jobs(id,project_id,type,status,params_json,created_at) VALUES('j',?,?,'queued',?,'now')").run(
    projectId,
    type,
    JSON.stringify(params),
  );
  return db.prepare("SELECT * FROM jobs WHERE id='j'").get();
}
it("keeps canceled FAL completion from persisting an image or changing its state", async () => {
  let complete!: (url: string) => void;
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  vi.mocked(fal.generateImageWithFal).mockImplementation(() => {
    entered();
    return new Promise((r) => {
      complete = r;
    });
  });
  vi.mocked(fal.downloadMediaFile).mockResolvedValue(undefined);
  const client = vi.spyOn(worker, "getClient");
  const pending = worker.processFalJob(
    job("image_generate", {
      routing: { schema_version: 2, provider: "fal", connection_id: "fal", model_id: "openai/gpt-image-2.6/sunburst/text-to-image" },
      sketch: true,
      prompt: "Test",
    }),
    db,
    "fal",
    "key",
  );
  await started;
  await worker.cancelJob("j");
  complete("https://unused.example/output.png");
  await pending;
  expect(db.prepare("SELECT status FROM jobs WHERE id='j'").get()).toEqual({ status: "canceled" });
  expect(await fs.readdir(path.join(projectRoot(projectId, db), "unassigned", "images"))).toEqual([]);
  // Staging is made only when a result lands, so a canceled job leaves no folder, or an empty one.
  expect(await fs.readdir(path.join(MEDIA_ROOT, projectId)).catch(() => [])).toEqual([]);
  expect(client).not.toHaveBeenCalled();
});
it("dispatches the queued FAL anchor snapshot after the shot has been edited", async () => {
  const dir = path.join(MEDIA_ROOT, projectId);
  await fs.mkdir(dir, { recursive: true });
  const original = path.join(dir, "original.png");
  await fs.writeFile(original, "fixture");
  vi.mocked(fal.generateVideoWithFal).mockRejectedValue(new Error("stop after capturing dispatch"));
  const queued = job("video_generate", {
    routing: { schema_version: 2, provider: "fal", connection_id: "fal", model_id: "minimax/h3/image-to-video" },
    shot_id: "shot",
    mode: "I2VA",
    snapshot: snapshot("I2VA", { start: `/data/assets/${projectId}/original.png` }, "Test"),
  });
  await worker.processFalJob(queued, db, "fal", "key");
  expect(fal.generateVideoWithFal).toHaveBeenCalledWith(expect.objectContaining({ startFramePath: original, endFramePath: undefined }));
});

it("dispatches Ref2VA mode to generateReferenceVideoWithFal with reference images", async () => {
  const dir = path.join(MEDIA_ROOT, projectId);
  await fs.mkdir(dir, { recursive: true });
  const ref1 = path.join(dir, "ref1.png");
  await fs.writeFile(ref1, "fixture1");
  vi.mocked(fal.generateReferenceVideoWithFal).mockRejectedValue(new Error("stop after capturing dispatch"));
  const queued = job("video_generate", {
    routing: { schema_version: 2, provider: "fal", connection_id: "fal", model_id: "minimax/h3/reference-to-video" },
    shot_id: "shot",
    mode: "Ref2VA",
    snapshot: snapshot("Ref2VA", { references: [{ kind: "image", file_path: `/data/assets/${projectId}/ref1.png` }] }, "A cinematic video"),
    resolution: "2K",
  });
  await worker.processFalJob(queued, db, "fal", "key");
  expect(fal.generateReferenceVideoWithFal).toHaveBeenCalledWith(
    expect.objectContaining({
      referenceImagePaths: [ref1],
      resolution: "2K",
      prompt: "A cinematic video",
    }),
  );
});

it("dispatches zero-reference image generation without references or synthetic canvas", async () => {
  vi.mocked(fal.generateImageWithFal).mockResolvedValue("https://fal.media/output.png");
  vi.mocked(fal.downloadMediaFile).mockResolvedValue(undefined);

  const queued = job("image_generate", {
    prompt: "A tranquil mountain lake",
    reference_images: [],
    routing: {
      schema_version: 2,
      provider: "fal",
      connection_id: "fal",
      model_id: "openai/gpt-image-2.6/sunburst/text-to-image",
    },
    aspect_ratio: "16:9",
    quality: "1080p",
    sketch: true,
  });

  await worker.processFalJob(queued, db, "fal", "key");

  expect(fal.generateImageWithFal).toHaveBeenCalledWith(
    expect.objectContaining({
      modelId: "openai/gpt-image-2.6/sunburst/text-to-image",
      prompt: "A tranquil mountain lake",
      referenceImagePaths: [],
    }),
  );
});

it("keeps a completed FAL result recovered after restart from filing a still once the job was canceled during download", async () => {
  const dir = path.join(MEDIA_ROOT, projectId);
  await fs.mkdir(dir, { recursive: true });
  db.prepare(
    "INSERT INTO jobs(id,project_id,type,status,params_json,remote_id,created_at) VALUES('j',?,'image_generate','running',?,'req-1','now')",
  ).run(
    projectId,
    JSON.stringify({
      sketch: true,
      prompt: "Test",
      routing: { schema_version: 2, provider: "fal", connection_id: "fal", model_id: "openai/gpt-image-2.6/sunburst/text-to-image" },
    }),
  );
  vi.mocked(fal.recoverFalJob).mockResolvedValue({ status: "COMPLETED", imageUrl: "https://fal.media/late.png" } as any);
  vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, localPath: string) => {
    await fs.writeFile(
      localPath,
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"),
    );
    // The user cancels while the result is still arriving.
    db.prepare("UPDATE jobs SET status = 'canceled' WHERE id = 'j'").run();
  });

  await worker.reconcileInFlight(db);

  expect(db.prepare("SELECT status FROM jobs WHERE id='j'").get()).toEqual({ status: "canceled" });
  expect(await fs.readdir(path.join(projectRoot(projectId, db), "unassigned", "images"))).toEqual([]);
  expect(await fs.readdir(dir)).toEqual([]);
});

/*
  The FAL models report was asserted here. `/api/models` is gone: it was a
  second model-preflight implementation whose UI had been removed, and the
  live per-connection check is `app/api/backends/test`. Its FAL branch reports
  key-configured only, and never claims verification.
*/

it("names the project on every event of a dispatched job", async () => {
  vi.mocked(fal.generateImageWithFal).mockResolvedValue("https://fal.media/output.png");
  vi.mocked(fal.downloadMediaFile).mockResolvedValue(undefined);
  job("image_generate", {
    prompt: "A tranquil mountain lake",
    reference_images: [],
    routing: { schema_version: 2, provider: "fal", connection_id: "fal", model_id: "openai/gpt-image-2.6/sunburst/text-to-image" },
    aspect_ratio: "16:9",
    quality: "1080p",
  });
  const events: any[] = [];
  worker.subscribe((event: any) => {
    if (event.jobId) events.push(event);
  });
  await worker.tick();
  expect(events.length).toBeGreaterThan(0);
  expect(events.every((event) => event.projectId === projectId)).toBe(true);
});

it("prices a FAL still collected after a restart at its queued estimate, in the job and the cost ledger", async () => {
  // Landed media records its job, so the id is a UUID as intake makes it.
  const ID = "7d3c9a52-1f4e-4c39-9a3b-2b8e6f0d4a11";
  await fs.mkdir(path.join(MEDIA_ROOT, projectId), { recursive: true });
  db.prepare(
    "INSERT INTO jobs(id,project_id,type,status,params_json,remote_id,created_at) VALUES(?,?,'image_generate','running',?,'req-1','now')",
  ).run(
    ID,
    projectId,
    JSON.stringify({
      sketch: true,
      prompt: "Test",
      cost: { estimated_usd: 0.04, details: "1 image" },
      routing: { schema_version: 2, provider: "fal", connection_id: "fal", model_id: "openai/gpt-image-2.6/sunburst/text-to-image" },
    }),
  );
  vi.mocked(fal.recoverFalJob).mockResolvedValue({ status: "COMPLETED", imageUrl: "https://fal.media/late.png" } as any);
  vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, localPath: string) => {
    await fs.writeFile(
      localPath,
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"),
    );
  });

  // A fresh worker, as after a restart: nothing in this process priced the job.
  await worker.reconcileInFlight(db);

  expect(db.prepare("SELECT status, cost_usd, cost_basis FROM jobs WHERE id=?").get(ID)).toEqual({
    status: "done",
    cost_usd: 0.04,
    cost_basis: "estimated",
  });
  const events = db.prepare("SELECT cost_json FROM activity_events WHERE job_id=? AND cost_json IS NOT NULL").all(ID) as Array<{
    cost_json: string;
  }>;
  expect(events.map((event) => JSON.parse(event.cost_json))).toEqual([
    expect.objectContaining({ system: "fal", status: "done", usd: 0.04 }),
  ]);
});
