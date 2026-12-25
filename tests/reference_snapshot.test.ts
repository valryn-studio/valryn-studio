import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs/promises";
import path from "path";
import { getSchemaSql } from "../src/server/db/migrate";
import { MEDIA_ROOT } from "../src/server/media/paths";
import { deriveJobOperationalState } from "../src/server/providers/routing";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

vi.mock("@fal-ai/client", () => ({
  fal: {
    config: vi.fn(),
    queue: {
      status: vi.fn(),
      result: vi.fn(),
      cancel: vi.fn(),
    },
  },
}));

vi.mock("../src/server/fal/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/server/fal/client")>();
  return {
    ...actual,
    generateImageWithFal: vi.fn(),
    generateVideoWithFalWorkflow: vi.fn(),
    downloadMediaFile: vi.fn(),
    resolveFalApiKey: vi.fn(() => "test-fal-key"),
    assertFalVideoAllowed: vi.fn(),
    recoverFalJob: vi.fn(),
    cancelFalJob: vi.fn(),
  };
});

vi.mock("../src/server/media/probe", () => ({
  probeVideoAsync: vi.fn(async () => ({
    duration_s: 5,
    fps: 24,
    width: 1344,
    height: 768,
    has_alpha: false,
    has_audio: true,
  })),
}));

vi.mock("../src/server/media/video-thumb", () => ({
  extractVideoThumbnail: vi.fn(async () => "/data/assets/thumb.jpg"),
  thumbnailPathFor: vi.fn(() => "/data/assets/thumb.jpg"),
}));

const fal = await import("../src/server/fal/client");
const { createProject, projectRoot, writeAsset, writeProjectMedia, writeScene, writeShot } = await import("./helpers/project");
const { JobQueueWorker, getQueueWorker } = await import("../src/server/queue/worker");
const { queueFromApp } = await import("./helpers/api");

/** A take queued as the create bar queues one: generate_videos with the click's consent. */
async function handleQueuePost(request: Request): Promise<{ status: number }> {
  const { project_id, params } = await request.json();
  const queued = await queueFromApp(project_id, "generate_videos", {
    shots: [params.shot_id],
    workflow: "happywan",
    ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
  });
  return { status: queued.status === 200 ? 201 : queued.status };
}
const { fal: falRawClient } = await import("@fal-ai/client");
const { recoverFalJob: actualRecoverFalJob } = await vi.importActual<typeof import("../src/server/fal/client")>("../src/server/fal/client");

describe("generation snapshots and the FAL job lifecycle", () => {
  let worker: any;
  let projectId: string;
  let projectDir: string;
  let imgStoredPath: string;
  let imgDiskPath: string;
  let audDiskPath: string;
  let sceneFolder: string;
  let imgRelative: string;
  let vidRelative: string;
  let audRelative: string;

  /** The sidecar of what a job landed in the project folder. */
  function landedSidecar(jobId: string): any {
    const landed = (db.prepare("SELECT output_path FROM jobs WHERE id = ?").get(jobId) as any)?.output_path;
    expect(landed).toBeTruthy();
    const file = path.join(
      projectRoot(projectId, db),
      ...String(landed)
        .replace(/\.[^.]+$/, ".json")
        .split("/"),
    );
    return JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  }

  /** A References shot casting the character by its face still, with any extra media references. */
  function refShot(extra: string[] = []): string {
    return writeShot(
      projectId,
      sceneFolder,
      {
        duration_s: 5,
        cast: { characters: ["Character"], locations: [], objects: [] },
        conditioning: { mode: "references", references: ["Character", ...extra] },
      },
      db,
    ).id;
  }

  /** The routing intake gives a FAL reference-to-video take. */
  const FAL_REF_ROUTING = {
    schema_version: 2,
    provider: "fal",
    connection_id: "fal-default",
    model_id: "alibaba/happy-wan/reference-to-video",
    workflow_id: "happywan",
  };
  /** The copy of the plugin intake keeps with that take. */
  const FAL_REF_WORKFLOW = {
    id: "happywan",
    name: "HappyWan",
    runtime: "fal",
    endpoint: FAL_REF_ROUTING.model_id,
    input: { prompt: "{{prompt}}", reference_image_urls: "{{reference_images}}" },
    resolution: "720p",
  };

  /** A queued take's snapshot as intake writes it, its prompt `text`. */
  async function refSnapshot(text = "A take.") {
    const { resolveShotInputs, buildShotGenerationSnapshot } = await import("../src/server/prompt/snapshot");
    const snapshot = buildShotGenerationSnapshot(resolveShotInputs(refShot(), { db }), FAL_REF_ROUTING as never);
    return { ...snapshot, text: { ...snapshot.text, prompt: text } };
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    // A test may take the key away; restoreAllMocks no longer resets a vi.fn, so each test sets it.
    vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");

    db = new Database(":memory:");
    db.exec(getSchemaSql());

    projectId = createProject({ name: "Parity Film", aspect_ratio: "16:9", video_quality: "768p" }, db).id;
    // The app media directory still stages provider output before it lands in the folder.
    projectDir = path.join(MEDIA_ROOT, projectId);
    await fs.mkdir(projectDir, { recursive: true });

    const root = projectRoot(projectId, db);
    sceneFolder = writeScene(projectId, "Scene 1", {}, db).folder;
    const character = writeAsset(projectId, "character", "Character", {}, db);
    imgRelative = `${character.folder}/images/face.png`;
    writeProjectMedia(projectId, imgRelative, { image_role: "face" }, { bytes: "image-bytes", db });
    imgDiskPath = path.join(root, ...imgRelative.split("/"));
    imgStoredPath = `/project-media/${projectId}/${imgRelative}`;

    vidRelative = "unassigned/videos/motion.mp4";
    writeProjectMedia(projectId, vidRelative, {}, { bytes: "video-bytes", db });

    audRelative = "unassigned/audio/voice.wav";
    writeProjectMedia(projectId, audRelative, {}, { bytes: "audio-bytes", db });
    audDiskPath = path.join(root, ...audRelative.split("/"));

    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('fal-default', 'FAL.AI', 'fal', 'https://fal.ai', 1, 'connected')",
    ).run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)").run(
      JSON.stringify({ connection_id: "fal-default" }),
    );

    worker = new JobQueueWorker(false);
  });

  afterEach(async () => {
    worker?.stopPolling?.();
    // Queuing through an op kicks the app's worker; let that tick finish before its database closes.
    await getQueueWorker().whenIdle();
    db.close();
    vi.restoreAllMocks();
    try {
      const files = await fs.readdir(projectDir).catch(() => []);
      for (const file of files) await fs.unlink(path.join(projectDir, file));
      await fs.rmdir(projectDir).catch(() => {});
    } catch {}
  });

  describe("background removal without a FAL key", () => {
    it("pauses the queue with the reason and leaves the job queued, not failed", async () => {
      vi.mocked(fal.resolveFalApiKey).mockReturnValue(null);

      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
        VALUES (?, ?, 'video_matte', 'queued', ?, 0, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          routing: { schema_version: 2, provider: "fal", connection_id: "fal-default", model_id: "fal-ai/birefnet/v2/video" },
          source: "unassigned/videos/source.mp4",
        }),
      );

      const state = deriveJobOperationalState(db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any, db);
      expect(state.paused).toBe(true);
      expect(state.reason).toBe("FAL API key is not configured in Settings — queue paused.");

      await worker.tick();

      const job = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(jobId) as any;
      expect(job.status).toBe("queued");
      expect(job.error).toBeNull();

      const backendState = worker.getBackendState();
      expect(backendState.available).toBe(false);
      expect(backendState.reason).toContain("FAL API key is not configured");
    });
  });

  describe("generation snapshot", () => {
    it("records the exact prompt, every reference kind, and the output settings in a schema v1 snapshot", async () => {
      const shot_snap = refShot([audRelative]);

      const exactPrompt = "A cinematic close up of <Subject 1> listening to <Sound 1> and moving like <Motion 1>.";

      const req = new Request("http://localhost/api/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_id: projectId,
          type: "video_generate",
          params: {
            shot_id: shot_snap,
            prompt: exactPrompt,
          },
        }),
      });

      const res = await handleQueuePost(req);
      expect(res.status).toBe(201);

      const jobRow = db.prepare("SELECT params_json FROM jobs WHERE project_id = ?").get(projectId) as any;
      const params = JSON.parse(jobRow.params_json);

      expect(params.snapshot).toBeDefined();
      const snap = params.snapshot;
      expect(snap.schema_version).toBe(1);
      expect(snap.text.prompt).toBe(exactPrompt);
      expect(snap.text.authored_prompt).toBe(exactPrompt);
      expect(snap.mode).toBe("Ref2VA");
      expect(snap.output.aspect_ratio).toBe("16:9");
      expect(snap.output.quality).toBe("768p");
      expect(snap.output.requested_duration_s).toBe(5);
      expect(snap.output.duration_s).toBeCloseTo(5.17, 1);
      expect(snap.output.has_audio).toBe(true);

      expect(snap.media.references.map((r: any) => r.kind)).toEqual(["image", "audio"]);

      // No FAL workflow sends video, so its kind is read from the snapshot itself.
      const { resolveShotInputs, buildShotGenerationSnapshot } = await import("../src/server/prompt/snapshot");
      const withVideo = buildShotGenerationSnapshot(resolveShotInputs(refShot([vidRelative]), { db }), FAL_REF_ROUTING as never);
      expect(withVideo.media.references.map((r) => r.kind)).toEqual(["image", "video"]);
    });
  });

  describe("references reaching the FAL adapter", () => {
    it("passes image and audio reference disk paths to the workflow in Ref2VA mode, and refuses a video one it cannot send", async () => {
      const shot_multi = refShot([audRelative]);

      const req = new Request("http://localhost/api/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_id: projectId,
          type: "video_generate",
          params: { shot_id: shot_multi },
        }),
      });

      const res = await handleQueuePost(req);
      expect(res.status).toBe(201);

      const jobRow = db.prepare("SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1").get(projectId) as any;

      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      vi.mocked(fal.generateVideoWithFalWorkflow).mockRejectedValue(new Error("stop-after-capture"));

      await worker.processFalJob(jobRow, db, "fal-default", "test-fal-key");

      expect(fal.generateVideoWithFalWorkflow).toHaveBeenCalledWith(
        expect.objectContaining({
          referenceImagePaths: [imgDiskPath],
          referenceAudioPaths: [audDiskPath],
          values: expect.objectContaining({ aspect_ratio: "16:9", resolution: "720p", duration_s: 5 }),
        }),
      );

      db.prepare("DELETE FROM jobs").run();
      const refused = await queueFromApp(projectId, "generate_videos", { shots: [refShot([vidRelative])], workflow: "happywan" });
      expect(refused.error).toMatch(/HappyWan takes no video references/);
      expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
    });

    it("fails before FAL submission if an attached reference image is missing from disk", async () => {
      const shot_missing_img = refShot();

      const res = await handleQueuePost(
        new Request("http://localhost/api/queue", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ project_id: projectId, type: "video_generate", params: { shot_id: shot_missing_img } }),
        }),
      );
      expect(res.status).toBe(201);
      const jobRow = db.prepare("SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1").get(projectId) as any;

      await fs.unlink(imgDiskPath);

      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      await worker.processFalJob(jobRow, db, "fal-default", "test-fal-key");

      expect(fal.generateVideoWithFalWorkflow).not.toHaveBeenCalled();
      const failedJob = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(jobRow.id) as any;
      expect(failedJob.status).toBe("failed");
      expect(failedJob.error).toMatch(/A queued reference image is no longer available/);
    });

    it("fails before FAL submission if an approved audio reference is missing from disk", async () => {
      const shot_missing_aud = refShot([audRelative]);

      const req = new Request("http://localhost/api/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_id: projectId,
          type: "video_generate",
          params: { shot_id: shot_missing_aud },
        }),
      });

      const res = await handleQueuePost(req);
      expect(res.status).toBe(201);

      const jobRow = db.prepare("SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1").get(projectId) as any;

      // Delete audio file
      await fs.unlink(audDiskPath);

      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      await worker.processFalJob(jobRow, db, "fal-default", "test-fal-key");

      expect(fal.generateVideoWithFalWorkflow).not.toHaveBeenCalled();
      const failedJob = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(jobRow.id) as any;
      expect(failedJob.status).toBe("failed");
      expect(failedJob.error).toMatch(/A queued reference audio is no longer available/);
    });
  });

  describe("provider prompt expansion", () => {
    it("preserves authored prompt byte-for-byte and stores returned expanded prompt in prompt_json", async () => {
      const authoredText = "A handcrafted prompt with precise words: <Subject 1> turns around.";
      const expandedText =
        "A handcrafted prompt with precise words: A cinematic photorealistic portrait of an adventurer turning around in dramatic lighting.";

      const videoResultUrl = Object.assign(new String("https://fal.example/video.mp4"), {
        videoUrl: "https://fal.example/video.mp4",
        expandedPrompt: expandedText,
        requestId: "req-fal-1234",
      });

      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      vi.mocked(fal.generateVideoWithFalWorkflow).mockResolvedValue(videoResultUrl as any);
      vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, local: string) => {
        await fs.writeFile(local, "provider-output");
      });

      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
        VALUES (?, ?, 'video_generate', 'queued', ?, 0, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          routing: FAL_REF_ROUTING,
          workflow: FAL_REF_WORKFLOW,
          shot_id: null,
          mode: "Ref2VA",
          duration_s: 5,
          reference_images: [imgStoredPath],
          snapshot: await refSnapshot(authoredText),
          prompt_json: {
            text: authoredText,
            authored_prompt: authoredText,
          },
        }),
      );

      const jobRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
      await worker.processFalJob(jobRow, db, "fal-default", "test-fal-key");

      const sidecar = landedSidecar(jobId);

      // Authored text is preserved byte-for-byte:
      expect(sidecar.prompt).toBe(authoredText);

      // Provider expanded prompt is stored separately:
      expect(sidecar.expanded_prompt).toBe(expandedText);
    });
  });

  describe("remote request recovery and cancellation", () => {
    it("saves remote request ID on enqueue callback", async () => {
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      vi.mocked(fal.generateVideoWithFalWorkflow).mockImplementation(async (opts: any) => {
        opts.onRequestEnqueued?.("fal-request-abc-999");
        throw new Error("halt-after-enqueue");
      });

      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
        VALUES (?, ?, 'video_generate', 'queued', ?, 0, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          routing: FAL_REF_ROUTING,
          workflow: FAL_REF_WORKFLOW,
          mode: "Ref2VA",
          reference_images: [imgStoredPath],
          snapshot: await refSnapshot(),
        }),
      );

      const jobRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
      await worker.processFalJob(jobRow, db, "fal-default", "test-fal-key");

      const updated = db.prepare("SELECT remote_id FROM jobs WHERE id = ?").get(jobId) as any;
      expect(updated.remote_id).toBe("fal-request-abc-999");
    });

    it("recovers completed in-flight FAL request without resubmission after app restart", async () => {
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      vi.mocked(fal.recoverFalJob).mockResolvedValue({
        status: "COMPLETED",
        videoUrl: "https://fal.example/recovered.mp4",
        expandedPrompt: "Remote expanded prompt from FAL recovery",
      });
      vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, local: string) => {
        await fs.writeFile(local, "provider-output");
      });

      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, backend_id, type, status, remote_id, params_json, progress, created_at)
        VALUES (?, ?, 'fal-default', 'video_generate', 'running', 'fal-req-456', ?, 0.5, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          duration_s: 5,
          aspect_ratio: "16:9",
          routing: FAL_REF_ROUTING,
          prompt_json: { text: "Original authored prompt", authored_prompt: "Original authored prompt" },
        }),
      );

      const handled = await (worker as any).reconcileInFlight(db);
      expect(handled).toBe(true);

      // Verify recover was called and generate was NOT called (no resubmission)
      expect(fal.recoverFalJob).toHaveBeenCalledWith(FAL_REF_ROUTING.model_id, "fal-req-456", "test-fal-key");
      expect(fal.generateVideoWithFalWorkflow).not.toHaveBeenCalled();

      // Verify job transitioned to done and generation was inserted
      const job = db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as any;
      expect(job.status).toBe("done");

      const sidecar = landedSidecar(jobId);
      expect(sidecar.prompt).toBe("Original authored prompt");
      expect(sidecar.expanded_prompt).toBe("Remote expanded prompt from FAL recovery");
    });

    it("fails safely without resubmission when app restarts and remote request ID was never confirmed", async () => {
      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, backend_id, type, status, remote_id, params_json, progress, created_at)
        VALUES (?, ?, 'fal-default', 'video_generate', 'running', NULL, ?, 0.1, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          routing: FAL_REF_ROUTING,
        }),
      );

      const handled = await (worker as any).reconcileInFlight(db);
      expect(handled).toBe(true);

      expect(fal.recoverFalJob).not.toHaveBeenCalled();
      expect(fal.generateVideoWithFalWorkflow).not.toHaveBeenCalled();

      const job = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(jobId) as any;
      expect(job.status).toBe("failed");
      expect(job.error).toMatch(/Check your FAL dashboard before retrying to avoid duplicate charges/);
    });

    it("calls cancelFalJob on remote endpoint when active running job is canceled", async () => {
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");

      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, backend_id, type, status, remote_id, params_json, progress, created_at)
        VALUES (?, ?, 'fal-default', 'video_generate', 'running', 'fal-req-to-cancel', ?, 0.5, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          routing: FAL_REF_ROUTING,
        }),
      );

      await worker.cancelJob(jobId);

      expect(fal.cancelFalJob).toHaveBeenCalledWith(FAL_REF_ROUTING.model_id, "fal-req-to-cancel", "test-fal-key");

      const job = db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as any;
      expect(job.status).toBe("canceled");
    });

    it("cancels a voice design on the endpoint it was sent to, not the speech endpoint it is routed under", async () => {
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, backend_id, type, status, remote_id, params_json, progress, created_at)
        VALUES (?, ?, 'fal-default', 'audio_tts', 'running', 'fal-req-design', ?, 0.5, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          routing: { schema_version: 2, provider: "fal", connection_id: "fal-default", model_id: "fal-ai/qwen-3-tts/text-to-speech/1.7b" },
          voice_design: "A hoarse old voice",
          text: "Hello.",
        }),
      );

      await worker.cancelJob(jobId);

      expect(fal.cancelFalJob).toHaveBeenCalledWith("fal-ai/qwen-3-tts/voice-design/1.7b", "fal-req-design", "test-fal-key");
    });

    it("preserves status as running and retains remote_id upon polling/transport error so startup recovery can complete it", async () => {
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      vi.mocked(fal.generateVideoWithFalWorkflow).mockImplementation(async (opts: any) => {
        opts.onRequestEnqueued?.("fal-req-transport-999");
        throw new Error("fetch failed: socket hang up");
      });

      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
        VALUES (?, ?, 'video_generate', 'queued', ?, 0, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          routing: FAL_REF_ROUTING,
          workflow: FAL_REF_WORKFLOW,
          mode: "Ref2VA",
          reference_images: [imgStoredPath],
          snapshot: await refSnapshot(),
        }),
      );

      const jobRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
      await (worker as any).processFalJob(jobRow, db, "fal-default", "test-fal-key");

      // Verify the job was NOT marked failed!
      const afterError = db.prepare("SELECT status, remote_id, error FROM jobs WHERE id = ?").get(jobId) as any;
      expect(afterError.status).toBe("running");
      expect(afterError.remote_id).toBe("fal-req-transport-999");
      expect(afterError.error).toBeNull();

      // Now verify that startup recovery (reconcileInFlight) picks up this running job and completes it
      vi.mocked(fal.recoverFalJob).mockResolvedValue({
        status: "COMPLETED",
        videoUrl: "https://fal.example/recovered-from-polling-error.mp4",
        expandedPrompt: "Expanded prompt from recovery",
      });
      vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, local: string) => {
        await fs.writeFile(local, "provider-output");
      });

      const handled = await (worker as any).reconcileInFlight(db);
      expect(handled).toBe(true);

      const completed = db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as any;
      expect(completed.status).toBe("done");
    });

    it("retains remote_id on canceled job when cancelFalJob throws during recovery", async () => {
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      vi.mocked(fal.cancelFalJob).mockRejectedValue(new Error("FAL 503 Service Unavailable"));

      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, backend_id, type, status, remote_id, params_json, progress, created_at)
        VALUES (?, ?, 'fal-default', 'video_generate', 'canceled', 'fal-req-cancel-fail', ?, 0.5, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          routing: FAL_REF_ROUTING,
        }),
      );

      const handled = await (worker as any).reconcileInFlight(db);
      expect(handled).toBe(true);

      // remote_id must NOT be cleared when cancelFalJob threw an error
      const job = db.prepare("SELECT status, remote_id FROM jobs WHERE id = ?").get(jobId) as any;
      expect(job.status).toBe("canceled");
      expect(job.remote_id).toBe("fal-req-cancel-fail");
    });

    it("discards partially downloaded output if recovery is canceled before completion", async () => {
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      vi.mocked(fal.recoverFalJob).mockResolvedValue({
        status: "COMPLETED",
        videoUrl: "https://fal.example/orphan-test.mp4",
      });

      const jobId = crypto.randomUUID();
      let downloadedLocalPath: string | null = null;
      vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, localPath: string) => {
        downloadedLocalPath = localPath;
        await fs.writeFile(localPath, "dummy video data");
        // Simulate cancellation arriving during download
        db.prepare("UPDATE jobs SET status = 'canceled' WHERE id = ?").run(jobId);
      });

      db.prepare(
        `
        INSERT INTO jobs (id, project_id, backend_id, type, status, remote_id, params_json, progress, created_at)
        VALUES (?, ?, 'fal-default', 'video_generate', 'running', 'fal-req-orphan-test', ?, 0.5, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          duration_s: 5,
          aspect_ratio: "16:9",
          routing: FAL_REF_ROUTING,
        }),
      );

      await (worker as any).reconcileInFlight(db);

      // Verify file was cleaned up from disk and not left orphaned
      expect(downloadedLocalPath).not.toBeNull();
      const fileExists = await fs
        .access(downloadedLocalPath!)
        .then(() => true)
        .catch(() => false);
      expect(fileExists).toBe(false);

      // Nothing landed in the project folder.
      expect((db.prepare("SELECT output_path FROM jobs WHERE id = ?").get(jobId) as any).output_path).toBeNull();
    });

    it("verifies snapshot file fingerprints and rejects mutated references before submission", async () => {
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");

      const shotModule = await import("../src/server/prompt/snapshot");

      const shot_fp_test = refShot();

      const inputs = shotModule.resolveShotInputs(shot_fp_test, { db });
      const routing = {
        schema_version: 1 as const,
        profile: "release" as const,
        provider: "fal" as const,
        connection_id: "fal-default",
        model_id: FAL_REF_ROUTING.model_id,
        workflow_id: FAL_REF_ROUTING.workflow_id,
        test_policy: "strict" as const,
      };
      const snapshot = shotModule.buildShotGenerationSnapshot(inputs, routing);

      expect(snapshot.media.references[0]?.fingerprint).toBeDefined();

      // Mutate the image on disk after snapshot creation
      await fs.writeFile(imgDiskPath, "mutated-image-bytes-changing-hash");

      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
        VALUES (?, ?, 'video_generate', 'queued', ?, 0, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          routing,
          workflow: FAL_REF_WORKFLOW,
          snapshot,
          mode: "Ref2VA",
        }),
      );

      const jobRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
      await (worker as any).processFalJob(jobRow, db, "fal-default", "test-fal-key");

      expect(fal.generateVideoWithFalWorkflow).not.toHaveBeenCalled();
      const failedJob = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(jobId) as any;
      expect(failedJob.status).toBe("failed");
      expect(failedJob.error).toMatch(/modified after enqueue/);
    });

    it("skips Comfy graph construction entirely when queueing a FAL job", async () => {
      const composeModule = await import("../src/server/prompt/compose");
      const spyBuildGraph = vi.spyOn(composeModule, "buildComfyGraphFromInputs");

      const shot_fal_nocomfy = refShot();

      const req = new Request("http://localhost/api/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_id: projectId,
          type: "video_generate",
          params: { shot_id: shot_fal_nocomfy },
        }),
      });

      const res = await handleQueuePost(req);
      expect(res.status).toBe(201);
      expect(spyBuildGraph).not.toHaveBeenCalled();
    });

    it("classifies terminal vs auth vs transient FAL errors accurately", () => {
      // Terminal execution failures
      expect(fal.isTerminalFalError({ status: 422, message: "Unprocessable Entity" })).toBe(true);
      expect(fal.isTerminalFalError({ statusCode: 422, message: "Unprocessable Entity" })).toBe(true);
      expect(fal.isTerminalFalError({ status: 400, message: "Bad Request" })).toBe(true);
      expect(fal.isTerminalFalError({ status: 404, message: "Not Found" })).toBe(true);
      expect(fal.isTerminalFalError({ status: 405, message: "Method Not Allowed" })).toBe(true);
      expect(fal.isTerminalFalError({ name: "ValidationError", message: "Invalid aspect ratio" })).toBe(true);
      expect(fal.isTerminalFalError(new Error("HTTP 422: Unprocessable Entity"))).toBe(true);
      expect(fal.isTerminalFalError(new Error("Validation error on prompt"))).toBe(true);

      // Authentication/authorization failures (must be isAuthFalError = true, isTerminalFalError = false)
      expect(fal.isAuthFalError({ status: 401, message: "Unauthorized" })).toBe(true);
      expect(fal.isAuthFalError({ status: 403, message: "Forbidden" })).toBe(true);
      expect(fal.isAuthFalError(new Error("HTTP 401: Unauthorized"))).toBe(true);
      expect(fal.isAuthFalError(new Error("HTTP 403: Forbidden"))).toBe(true);
      expect(fal.isAuthFalError(new Error("Invalid API key provided"))).toBe(true);
      expect(fal.isAuthFalError(new Error("User not authorized"))).toBe(true);

      expect(fal.isTerminalFalError({ status: 401, message: "Unauthorized" })).toBe(false);
      expect(fal.isTerminalFalError({ status: 403, message: "Forbidden" })).toBe(false);
      expect(fal.isTerminalFalError(new Error("HTTP 401: Unauthorized"))).toBe(false);
      expect(fal.isTerminalFalError(new Error("HTTP 403: Forbidden"))).toBe(false);
      expect(fal.isTerminalFalError(new Error("Invalid API key provided"))).toBe(false);

      // A CDN's answer about a finished file is FAL's about neither the request nor the key
      for (const status of [400, 401, 403, 404, 422]) {
        const download = Object.assign(new Error(`Media download failed (HTTP ${status}).`), { downloadStatus: status });
        for (const error of [download, new Error(download.message, { cause: download })]) {
          expect(fal.isTerminalFalError(error)).toBe(false);
          expect(fal.isAuthFalError(error)).toBe(false);
        }
      }

      // Transient errors must NOT be terminal and NOT auth
      expect(fal.isTerminalFalError(new TypeError("fetch failed"))).toBe(false);
      expect(fal.isTerminalFalError(new Error("connect ECONNRESET 127.0.0.1"))).toBe(false);
      expect(fal.isTerminalFalError(new Error("ETIMEDOUT"))).toBe(false);
      expect(fal.isTerminalFalError(new Error("socket hang up"))).toBe(false);
      expect(fal.isTerminalFalError({ status: 502, message: "Bad Gateway" })).toBe(false);
      expect(fal.isTerminalFalError({ status: 503, message: "Service Unavailable" })).toBe(false);
      expect(fal.isTerminalFalError({ status: 504, message: "Gateway Timeout" })).toBe(false);
      expect(fal.isTerminalFalError({ status: 429, message: "Too Many Requests" })).toBe(false);
      expect(fal.isTerminalFalError({ status: 408, message: "Request Timeout" })).toBe(false);
    });

    it("handles terminal HTTP 422 in actual recoverFalJob by returning FAILED status without throwing", async () => {
      const err: any = new Error("HTTP 422: Unprocessable Entity");
      err.status = 422;

      vi.mocked(falRawClient.queue.status).mockResolvedValue({ status: "COMPLETED" } as any);
      vi.mocked(falRawClient.queue.result).mockRejectedValue(err);

      const rec = await actualRecoverFalJob("minimax/h3/reference-to-video", "req-422-test", "test-fal-key");
      expect(rec.status).toBe("FAILED");
      expect(rec.error).toMatch(/terminal error.*HTTP 422/i);

      // Transient network error rethrows so retry can happen
      const netErr = new TypeError("fetch failed");
      vi.mocked(falRawClient.queue.result).mockRejectedValue(netErr);
      await expect(actualRecoverFalJob("minimax/h3/reference-to-video", "req-transient-test", "test-fal-key")).rejects.toThrow(
        /fetch failed/,
      );
    });

    it("fails FAL job immediately on terminal HTTP 422 error during processFalJob without pausing queue", async () => {
      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
        VALUES (?, ?, 'video_generate', 'queued', ?, 0, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          reference_image_paths: [imgStoredPath],
          routing: FAL_REF_ROUTING,
          workflow: FAL_REF_WORKFLOW,
          snapshot: await refSnapshot(),
        }),
      );

      vi.mocked(fal.generateVideoWithFalWorkflow).mockImplementation(async (opts: any) => {
        // Enqueue callback fires and captures request ID
        opts.onRequestEnqueued?.("fal-req-422-live");
        const err: any = new Error("HTTP 422: Unprocessable Entity");
        err.status = 422;
        throw err;
      });

      const jobRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
      await (worker as any).processFalJob(jobRow, db, "fal-default", "test-fal-key");

      const failedJob = db.prepare("SELECT status, error, remote_id FROM jobs WHERE id = ?").get(jobId) as any;
      expect(failedJob.status).toBe("failed");
      expect(failedJob.error).toMatch(/HTTP 422/);
      // Backend availability must remain active (not paused for transient issues)
      expect(worker.getBackendState().available).toBe(true);
    });

    it("preserves in-flight FAL request and pauses recovery on HTTP 401/403 during processFalJob polling", async () => {
      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at)
        VALUES (?, ?, 'video_generate', 'queued', ?, 0, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          reference_image_paths: [imgStoredPath],
          routing: FAL_REF_ROUTING,
          workflow: FAL_REF_WORKFLOW,
          snapshot: await refSnapshot(),
        }),
      );

      vi.mocked(fal.generateVideoWithFalWorkflow).mockImplementation(async (opts: any) => {
        // Enqueue callback fires and captures request ID
        opts.onRequestEnqueued?.("fal-req-401-live");
        const err: any = new Error("HTTP 401 Unauthorized: Invalid API key");
        err.status = 401;
        throw err;
      });

      const jobRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as any;
      await (worker as any).processFalJob(jobRow, db, "fal-default", "test-fal-key");

      const preservedJob = db.prepare("SELECT status, error, remote_id FROM jobs WHERE id = ?").get(jobId) as any;
      expect(preservedJob.status).toBe("running");
      expect(preservedJob.remote_id).toBe("fal-req-401-live");
      // Backend availability must be paused with actionable authentication error reason
      expect(worker.getBackendState().available).toBe(false);
      expect(worker.getBackendState().reason).toMatch(/FAL authentication or credentials error.*401/i);
    });

    it("pauses recovery on an auth error, then recovers accepted work without resubmitting once credentials return", async () => {
      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, backend_id, type, status, remote_id, params_json, progress, created_at)
        VALUES (?, ?, 'fal-default', 'video_generate', 'running', 'fal-req-401-resumed', ?, 0.5, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          routing: FAL_REF_ROUTING,
        }),
      );

      // Step 1: 403 failure during recovery
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("expired-fal-key");
      const authErr: any = new Error("HTTP 403 Forbidden: Key quota exceeded or unauthorized");
      authErr.status = 403;
      vi.mocked(fal.recoverFalJob).mockRejectedValueOnce(authErr);

      const handledFirst = await (worker as any).reconcileInFlight(db);
      expect(handledFirst).toBe(true);

      let jobState = db.prepare("SELECT status, remote_id FROM jobs WHERE id = ?").get(jobId) as any;
      expect(jobState.status).toBe("running");
      expect(jobState.remote_id).toBe("fal-req-401-resumed");
      expect(worker.getBackendState().available).toBe(false);
      expect(worker.getBackendState().reason).toMatch(/FAL authentication error.*403.*recovery paused/i);

      // Step 2: Credentials restored in settings, recovery succeeds without resubmitting new generation
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("valid-restored-fal-key");
      vi.mocked(fal.recoverFalJob).mockResolvedValueOnce({
        status: "COMPLETED",
        videoUrl: "https://fal.example/recovered-auth-fixed.mp4",
        expandedPrompt: "Recovered successfully",
      });
      vi.mocked(fal.downloadMediaFile).mockImplementationOnce(async (_url: string, local: string) => {
        await fs.writeFile(local, "provider-output");
      });

      vi.mocked(fal.generateVideoWithFalWorkflow).mockClear();

      const handledSecond = await (worker as any).reconcileInFlight(db);
      expect(handledSecond).toBe(true);

      jobState = db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as any;
      expect(jobState.status).toBe("done");

      // Verify no resubmission occurred (generateVideoWithFalWorkflow was never called)
      expect(fal.generateVideoWithFalWorkflow).not.toHaveBeenCalled();
    });

    it("preserves in-flight FAL request when API key is missing and recovers once key is restored", async () => {
      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, backend_id, type, status, remote_id, params_json, progress, created_at)
        VALUES (?, ?, 'fal-default', 'video_generate', 'running', 'fal-req-restore-key', ?, 0.5, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          duration_s: 5,
          aspect_ratio: "16:9",
          routing: FAL_REF_ROUTING,
        }),
      );

      // 1. Key is missing
      vi.mocked(fal.resolveFalApiKey).mockReturnValue(null);
      const handledWhenMissing = await (worker as any).reconcileInFlight(db);
      expect(handledWhenMissing).toBe(true);

      // Job must NOT be marked failed; request ID and running status are preserved
      const preservedJob = db.prepare("SELECT status, remote_id FROM jobs WHERE id = ?").get(jobId) as any;
      expect(preservedJob.status).toBe("running");
      expect(preservedJob.remote_id).toBe("fal-req-restore-key");
      expect(worker.getBackendState().available).toBe(false);
      expect(worker.getBackendState().reason).toMatch(/FAL API key is not configured in Settings — recovery paused/);

      // 2. Key is restored in Settings
      vi.mocked(fal.resolveFalApiKey).mockReturnValue("restored-fal-key");
      vi.mocked(fal.recoverFalJob).mockResolvedValue({
        status: "COMPLETED",
        videoUrl: "https://fal.example/restored.mp4",
        expandedPrompt: "Expanded restored video",
      });
      vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, local: string) => {
        await fs.writeFile(local, "provider-output");
      });

      const handledWhenRestored = await (worker as any).reconcileInFlight(db);
      expect(handledWhenRestored).toBe(true);

      // Job is now recovered and completed
      const completedJob = db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as any;
      expect(completedJob.status).toBe("done");
    });

    it("fails job and continues recovery when recoverFalJob returns terminal FAILED status", async () => {
      const jobId = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO jobs (id, project_id, backend_id, type, status, remote_id, params_json, progress, created_at)
        VALUES (?, ?, 'fal-default', 'video_generate', 'running', 'fal-req-terminal-fail', ?, 0.5, 'now')
      `,
      ).run(
        jobId,
        projectId,
        JSON.stringify({
          mode: "Ref2VA",
          routing: FAL_REF_ROUTING,
        }),
      );

      vi.mocked(fal.resolveFalApiKey).mockReturnValue("test-fal-key");
      vi.mocked(fal.recoverFalJob).mockResolvedValue({
        status: "FAILED",
        error: "Terminal moderation violation: prompt violates content policy",
      });

      await (worker as any).reconcileInFlight(db);

      const failedJob = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(jobId) as any;
      expect(failedJob.status).toBe("failed");
      expect(failedJob.error).toMatch(/content policy/);
      expect(worker.getBackendState().available).toBe(true);
    });

    it("refuses to upload a start or end frame anchor modified after enqueue", async () => {
      const { computeFileFingerprint } = await import("../src/server/prompt/snapshot");

      for (const side of ["start", "end"] as const) {
        const file = `${side}-anchor.png`;
        const disk = path.join(projectDir, file);
        await fs.writeFile(disk, `initial-${side}-frame-data`);
        const fp = computeFileFingerprint(disk);
        expect(fp).toBeDefined();

        const stored = `/data/assets/${projectId}/${file}`;
        const job: any = {
          id: crypto.randomUUID(),
          project_id: projectId,
          params_json: JSON.stringify({
            snapshot: {
              schema_version: 1,
              media: {
                frame_anchors: {
                  start: side === "start" ? stored : null,
                  end: side === "end" ? stored : null,
                  start_fingerprint: side === "start" ? fp : null,
                  end_fingerprint: side === "end" ? fp : null,
                },
                references: [],
              },
            },
          }),
        };

        await fs.writeFile(disk, `mutated-${side}-frame-bytes`);

        const graph = { "80": { class_type: "LoadImage", inputs: { image: file } } };
        const mockClient: any = {
          uploadImageFile: vi.fn().mockResolvedValue({ name: "uploaded.png" }),
        };

        await expect((worker as any).uploadGraphInputs(graph, mockClient, job, db)).rejects.toThrow(
          new RegExp(`Frame anchor was modified after enqueue.*${side}-anchor\\.png`),
        );
        expect(mockClient.uploadImageFile).not.toHaveBeenCalled();
      }
    });
  });
});
