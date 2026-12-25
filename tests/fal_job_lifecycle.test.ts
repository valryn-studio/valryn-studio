import { it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import path from "path";
import { getSchemaSql } from "../src/server/db/migrate";
import { MEDIA_ROOT } from "../src/server/media/paths";
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/fal/client", async (importOriginal) => ({
  generateImageWithFal: vi.fn(),
  generateVideoWithFalWorkflow: vi.fn(),
  generateImageWithFalWorkflow: vi.fn(),
  reportedFalCost: (data: any) => data?.usage?.cost ?? null,
  downloadMediaFile: vi.fn(),
  resolveFalApiKey: () => "test-key",
  recoverFalJob: vi.fn(),
  cancelFalJob: vi.fn(),
  // How an error is read decides whether paid work is kept, so these two are the real ones.
  isTerminalFalError: (await importOriginal<typeof import("../src/server/fal/client")>()).isTerminalFalError,
  isAuthFalError: (await importOriginal<typeof import("../src/server/fal/client")>()).isAuthFalError,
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
/** A take's routing and its own copy of the plugin, as intake writes them. */
function happyWan(task: string) {
  const endpoint = `alibaba/happy-wan/${task}`;
  return {
    routing: { schema_version: 2, provider: "fal", connection_id: "fal", model_id: endpoint, workflow_id: "happywan" },
    workflow: { id: "happywan", name: "HappyWan", runtime: "fal", endpoint, input: { prompt: "{{prompt}}" }, resolution: "480p" },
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
  vi.mocked(fal.generateVideoWithFalWorkflow).mockRejectedValue(new Error("stop after capturing dispatch"));
  const queued = job("video_generate", {
    ...happyWan("image-to-video"),
    shot_id: "shot",
    mode: "I2VA",
    snapshot: snapshot("I2VA", { start: `/data/assets/${projectId}/original.png` }, "Test"),
  });
  await worker.processFalJob(queued, db, "fal", "key");
  expect(fal.generateVideoWithFalWorkflow).toHaveBeenCalledWith(
    expect.objectContaining({ startFramePath: original, endFramePath: undefined }),
  );
});

it("dispatches a Ref2VA take with its reference images and the resolution it was queued at", async () => {
  const dir = path.join(MEDIA_ROOT, projectId);
  await fs.mkdir(dir, { recursive: true });
  const ref1 = path.join(dir, "ref1.png");
  await fs.writeFile(ref1, "fixture1");
  vi.mocked(fal.generateVideoWithFalWorkflow).mockRejectedValue(new Error("stop after capturing dispatch"));
  const queued = job("video_generate", {
    ...happyWan("reference-to-video"),
    shot_id: "shot",
    mode: "Ref2VA",
    snapshot: snapshot("Ref2VA", { references: [{ kind: "image", file_path: `/data/assets/${projectId}/ref1.png` }] }, "A cinematic video"),
  });
  await worker.processFalJob(queued, db, "fal", "key");
  expect(fal.generateVideoWithFalWorkflow).toHaveBeenCalledWith(
    expect.objectContaining({
      referenceImagePaths: [ref1],
      values: expect.objectContaining({ resolution: "480p", prompt: "A cinematic video" }),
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

it("lands a Nano Banana 3 still at the cost FAL reports, live or collected after a restart, and at its queued price without one", async () => {
  await fs.mkdir(path.join(MEDIA_ROOT, projectId), { recursive: true });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, localPath: string) => fs.writeFile(localPath, png));
  const params = JSON.stringify({
    sketch: true,
    prompt: "Exact still",
    seed: 4,
    aspect_ratio: "16:9",
    reference_images: [],
    cost: { estimated_usd: 0.04, details: "Nano Banana 3" },
    routing: {
      schema_version: 2,
      provider: "fal",
      connection_id: "fal",
      model_id: "google/nano-banana-3",
      workflow_id: "nano-banana-3",
    },
    workflow: {
      id: "nano-banana-3",
      name: "Nano Banana 3",
      runtime: "fal",
      endpoint: "google/nano-banana-3",
      input: { prompt: "{{prompt}}" },
      resolution: "1K",
    },
  });
  const insert = (status: string, remote: string | null) => {
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO jobs(id,project_id,type,status,params_json,remote_id,created_at) VALUES(?,?,'image_generate',?,?,?,'now')").run(
      id,
      projectId,
      status,
      params,
      remote,
    );
    return id;
  };
  const priceOf = (id: string) => db.prepare("SELECT status, cost_usd FROM jobs WHERE id=?").get(id);

  for (const [reported, charged] of [
    [0.0523, 0.0523],
    [null, 0.04],
  ] as const) {
    vi.mocked(fal.generateImageWithFalWorkflow).mockResolvedValue({ imageUrl: "https://fal.media/still.png", costUsd: reported });
    const live = insert("queued", null);
    await worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id=?").get(live), db, "fal", "key");
    expect(priceOf(live)).toEqual({ status: "done", cost_usd: charged });

    vi.mocked(fal.recoverFalJob).mockResolvedValue({
      status: "COMPLETED",
      imageUrl: "https://fal.media/still.png",
      data: reported === null ? {} : { usage: { cost: reported } },
    } as any);
    const collected = insert("running", "req-1");
    await (new JobQueueWorker(false) as any).reconcileInFlight(db);
    expect(priceOf(collected)).toEqual({ status: "done", cost_usd: charged });
  }
  expect(fal.generateImageWithFalWorkflow).toHaveBeenCalledWith(
    expect.objectContaining({
      endpoint: "google/nano-banana-3",
      values: { prompt: "Exact still", seed: 4, resolution: "1K", aspect_ratio: "16:9" },
      referenceImagePaths: [],
    }),
  );
  expect(fal.generateImageWithFal).not.toHaveBeenCalled();
});

it("keeps a finished FAL request whose file is not served yet, and collects it later without buying it again", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const missing = (status: number) => Object.assign(new Error(`Media download failed (HTTP ${status}).`), { downloadStatus: status });
  const row = () => db.prepare("SELECT status, error, remote_id FROM jobs WHERE id='j'").get() as any;
  vi.mocked(fal.generateImageWithFal).mockImplementation(async (options: any) => {
    options.onRequestEnqueued("req-1");
    return "https://fal.media/still.png";
  });
  vi.mocked(fal.recoverFalJob).mockResolvedValue({ status: "COMPLETED", imageUrl: "https://fal.media/still.png" } as any);
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);

  vi.mocked(fal.downloadMediaFile).mockRejectedValue(missing(404));
  await worker.processFalJob(
    job("image_generate", {
      routing: { schema_version: 2, provider: "fal", connection_id: "fal", model_id: "openai/gpt-image-2.6/sunburst/text-to-image" },
      prompt: "Exact still",
      sketch: true,
    }),
    db,
    "fal",
    "key",
  );
  expect(row()).toMatchObject({ status: "running", remote_id: "req-1" });

  await worker.reconcileInFlight(db);
  expect(row()).toMatchObject({ status: "running", remote_id: "req-1" });

  // A CDN refusing a file says nothing about the key.
  vi.mocked(fal.downloadMediaFile).mockRejectedValue(missing(403));
  await worker.reconcileInFlight(db);
  expect(row()).toMatchObject({ status: "running", remote_id: "req-1" });

  // Missing for the whole grace period is an answer.
  vi.mocked(fal.downloadMediaFile).mockRejectedValue(missing(404));
  await worker.reconcileInFlight(db);
  now.mockReturnValue(1_000_000 + 11 * 60_000);
  await worker.reconcileInFlight(db);
  expect(row()).toMatchObject({ status: "failed", error: expect.stringMatching(/its file is gone/) });
  expect(fal.generateImageWithFal).toHaveBeenCalledTimes(1);
});
