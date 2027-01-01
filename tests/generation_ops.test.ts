import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import sharp from "sharp";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  The paid generation ops end to end: a call queues through intake.ts into
  the one jobs table, the real worker runs it against a mocked FAL transport,
  and the output lands in the project folder with its sidecar.
*/

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/media/system-trash", async () => {
  const fs = await import("node:fs");
  return {
    moveManyToSystemTrash: vi.fn((paths: string[]) => {
      for (const file of paths) if (fs.existsSync(file)) fs.unlinkSync(file);
      return [];
    }),
  };
});
vi.mock("../src/server/fal/client", () => ({
  generateImageWithFal: vi.fn(),
  generateVideoWithFalWorkflow: vi.fn(),
  generateSpeechWithFal: vi.fn(),
  cloneVoiceWithFal: vi.fn(),
  designVoiceWithFal: vi.fn(),
  generateAudioWithFal: vi.fn(),
  downloadMediaFile: vi.fn(),
  resolveFalApiKey: () => "test-fal-key",
  recoverFalJob: vi.fn(),
  cancelFalJob: vi.fn(),
  isTerminalFalError: () => true,
  isAuthFalError: () => false,
  getFalBilling: vi.fn(),
}));

const fal = await import("../src/server/fal/client");
const { JobQueueWorker, getQueueWorker } = await import("../src/server/queue/worker");
const generation = {
  ...(await import("../src/server/ops/generation/audio")),
  ...(await import("../src/server/ops/generation/images")),
  ...(await import("../src/server/ops/generation/prices")),
  ...(await import("../src/server/ops/generation/videos")),
  ...(await import("../src/server/ops/lib/jobs")),
};
const { H3_MODEL, H3_TURBO_MODEL, QWEN_STILLS_MODEL, QWEN_STILLS_TURBO_MODEL } = await import("../src/providers/fixtures");
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { falEmbeddingPath } = await import("../src/server/voices/fal-embedding");
const { resolveVoice } = await import("../src/server/voices/resolve");

/** Hero's stock voice as FAL has it once cloned: its speaker embedding cached, so a line in it is priced. */
async function heroVoiceCloned() {
  const embedding = falEmbeddingPath(resolveVoice(projectId, { stock: "en-m-hero" }) as any);
  await mkdir(join(embedding, ".."), { recursive: true });
  await writeFile(embedding, "speaker-embedding");
}

const roots: string[] = [];
let worker: any;
let root: string;
let projectId: string;
const ids = {
  hero: crypto.randomUUID(),
  house: crypto.randomUUID(),
  scene: crypto.randomUUID(),
  shot: crypto.randomUUID(),
  talk: crypto.randomUUID(),
};
const shotDir = () => join(root, "scenes", "01-start", "shots", "01-intro");

beforeEach(async () => {
  vi.clearAllMocks();
  // No voice starts out cloned on FAL; a test that needs one cached says so.
  await rm(join(falEmbeddingPath({ fingerprint: "x", transcript: "x" }), ".."), { recursive: true, force: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
  // Tests run each job themselves. The app-wide worker polls on its own timer, which would
  // tick between tests, after the stub is restored, on a database afterEach has closed.
  getQueueWorker().stopPolling();
  vi.spyOn(getQueueWorker(), "tick").mockImplementation(async () => {});
  root = await mkdtemp(join(tmpdir(), "valryn-gen-ops-"));
  roots.push(root);
  projectId = crypto.randomUUID();
  await mkdir(join(root, "characters", "hero", "images"), { recursive: true });
  await mkdir(join(root, "locations", "house"), { recursive: true });
  await mkdir(join(shotDir(), "storyboards"), { recursive: true });
  await mkdir(join(root, "scenes", "01-start", "shots", "02-talk"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Gen Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(
    join(root, "characters", "hero", "character.json"),
    JSON.stringify({
      id: ids.hero,
      name: "Hero",
      description: "A tall woman in a grey coat",
      qwen_voice: { stock: "en-m-hero" },
    }),
  );
  await writeFile(join(root, "locations", "house", "location.json"), JSON.stringify({ id: ids.house, name: "House" }));
  await writeFile(join(root, "scenes", "01-start", "scene.json"), JSON.stringify({ id: ids.scene, name: "Start" }));
  await writeFile(
    join(shotDir(), "shot.json"),
    JSON.stringify({
      id: ids.shot,
      duration_s: 5,
      action: "Hero opens the door.",
      shot_size: "medium",
      cast: { characters: ["Hero"], locations: [], objects: [] },
      storyboard_plan: { first: "Hero at the door.", last: null, continues_previous: false },
      conditioning: { mode: "start", start: "storyboards/opening-01.png" },
    }),
  );
  await writeFile(join(shotDir(), "storyboards", "opening-01.png"), "opening-frame-bytes");
  await writeFile(
    join(root, "scenes", "01-start", "shots", "02-talk", "shot.json"),
    JSON.stringify({
      id: ids.talk,
      duration_s: 5,
      action: "Hero speaks.",
      dialogue: [{ speaker: "Hero", language: "English", text: "We must press on." }],
    }),
  );

  db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare(`INSERT INTO settings (key, value) VALUES ('fal_api_key', 'test-fal-key')`).run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
    VALUES ('fal-default', 'FAL.AI', 'fal', 'https://fal.ai', 1, 'connected', ?)`,
  ).run(new Date().toISOString());
  // These tests render on FAL: chosen here, since nothing picks a paid provider by default.
  db.prepare(`INSERT INTO settings (key, value) VALUES ('generation_provider', '{"connection_id":"fal-default"}')`).run();
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  worker = new JobQueueWorker(false);

  vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, destination: string) => {
    await writeFile(destination, `output-for-${destination.slice(-12)}`);
  });
  vi.mocked(fal.generateImageWithFal).mockResolvedValue("https://fal.media/out.png");
  vi.mocked(fal.generateVideoWithFalWorkflow).mockResolvedValue("https://fal.media/out.mp4" as any);
  vi.mocked((fal as any).generateSpeechWithFal).mockResolvedValue("https://fal.media/out.mp3");
  vi.mocked((fal as any).cloneVoiceWithFal).mockResolvedValue("https://fal.media/speaker.safetensors");
});

afterEach(async () => {
  worker.stopPolling();
  db.close();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })));
});

function jobRow(id: string) {
  return db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as any;
}

async function runJob(id: string) {
  await worker.processFalJob(jobRow(id), db, "fal-default", "test-fal-key");
  return jobRow(id);
}

function sha(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

async function mockAudioOutput() {
  vi.mocked(fal.generateAudioWithFal).mockResolvedValue({ audioUrl: "https://fal.media/audio.wav" });
  vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url, destination) => {
    await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", "-f", "wav", destination]);
  });
}

test("FAL music sends its prompt alone, lands a scene cue, and survives a rename and an unassign", async () => {
  await mockAudioOutput();
  const prompt = "  A 3-minute song: warm strings, quiet piano\nslow  ";
  // Lyria has no lyrics input: lyrics belong in the prompt, so they are refused before anything is queued.
  await expect(
    generation.generateAudio(
      projectId,
      "music",
      { prompt, lyrics: "[verse]\nThe morning rises.", instrumental: false, scene_id: ids.scene, max_usd: 0.2 },
      db,
    ),
  ).rejects.toThrow(/Lyria 3\.5 takes only a prompt/);
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  const result = await generation.generateAudio(projectId, "music", { prompt, scene_id: ids.scene, max_usd: 0.2 }, db);
  const id = result.items[0].job_ids![0];
  expect(JSON.parse(jobRow(id).params_json)).toMatchObject({
    prompt,
    lyrics: "",
    routing: { provider: "fal", model_id: "google/lyria-3.5" },
    cost: { estimated_usd: 0.1 },
  });
  const done = await runJob(id);
  expect(done).toMatchObject({ status: "done", cost_basis: "estimated" });
  expect(fal.generateAudioWithFal).toHaveBeenCalledWith(expect.objectContaining({ prompt }));
  const sidecarPath = join(root, "scenes", "01-start", "audio", "music-01.json");
  const sidecar = JSON.parse(await readFile(sidecarPath, "utf8"));
  expect(sidecar).toMatchObject({ role: "music", prompt, settings: { scene_id: ids.scene } });
  await generation
    .generateAudio(projectId, "music", { prompt, scene_id: ids.scene }, db)
    .then((r) => expect(r.items[0].status).toBe("skipped"));
  const { countProjectAudio, listProjectAudio } = await import("../src/server/project/media-library");
  const { unassignGeneration } = await import("../src/server/project/filing");
  const { editProject } = await import("../src/server/project-fs/edit");
  expect(countProjectAudio(projectId, db, undefined, "music")).toEqual({ all: 1, assigned: 1, unassigned: 0 });
  expect(listProjectAudio(projectId, "assigned", db)[0]).toMatchObject({ scene_id: ids.scene, scene_name: "Start", prompt_mode: "music" });
  editProject(projectId, db).updateSidecar(sidecar.id, { name: "Renamed cue" });
  expect(JSON.parse(await readFile(sidecarPath, "utf8"))).toMatchObject({ name: "Renamed cue", role: "music", prompt });
  expect(listProjectAudio(projectId, "assigned", db)[0]).toMatchObject({ name: "Renamed cue", prompt_mode: "music" });
  expect(unassignGeneration(sidecar.id, projectId, db)).toBe(true);
  expect(existsSync(sidecarPath)).toBe(false);
  expect(existsSync(join(root, "unassigned", "audio", "music-01.mp3"))).toBe(true);
  expect(countProjectAudio(projectId, db, undefined, "music")).toEqual({ all: 1, assigned: 0, unassigned: 1 });
});

test("audio spend guard refuses the whole enqueue and validates ownership, duration and seed", async () => {
  expect(await generation.estimateWork(projectId, { music_duration_s: 180, sfx_duration_s: 10 }, db)).toMatchObject({
    estimate_usd: 0.11,
    items: [
      { kind: "music", provider: "fal", estimate_usd: 0.1 },
      { kind: "sfx", provider: "fal", estimate_usd: 0.01 },
    ],
  });
  await expect(generation.generateAudio(projectId, "music", { prompt: "strings", duration_s: 180, max_usd: 0.01 }, db)).rejects.toThrow(
    /max_usd/i,
  );
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  const { enqueueGeneratedAudio } = await import("../src/server/queue/intake");
  const opts = { projectId, kind: "sfx" as const, prompt: "  door slams  ", notify: false, db };
  await expect(enqueueGeneratedAudio({ ...opts, shotId: "foreign" })).rejects.toThrow(/Shot not found/);
  await expect(enqueueGeneratedAudio({ ...opts, sourceTakeId: "foreign" })).rejects.toThrow(/Source take not found/);
  await expect(enqueueGeneratedAudio({ ...opts, seed: 65536 })).rejects.toThrow(/Seed/);
  await expect(enqueueGeneratedAudio({ ...opts, durationS: 31 })).rejects.toThrow(/Duration/);
  const queued = await enqueueGeneratedAudio({ ...opts, durationS: 10, seed: 65535, shotId: ids.shot });
  expect(JSON.parse(jobRow(queued.jobId).params_json)).toMatchObject({
    prompt: opts.prompt,
    folder: { role: "sfx", target_id: ids.shot },
    cost: { estimated_usd: 0.01 },
  });
  expect(fal.generateAudioWithFal).not.toHaveBeenCalled();
});

test("a canceled audio completion never lands a soundtrack", async () => {
  let complete!: (value: { audioUrl: string }) => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.mocked(fal.generateAudioWithFal).mockImplementation(async () => {
    started();
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  const result = await generation.generateAudio(projectId, "sfx", { prompt: "wind", duration_s: 5 }, db);
  const id = result.items[0].job_ids![0];
  const running = runJob(id);
  await entered;
  await worker.cancelJob(id);
  complete({ audioUrl: "https://fal.media/late.wav" });
  await running;
  expect(jobRow(id).status).toBe("canceled");
  expect(fal.downloadMediaFile).not.toHaveBeenCalled();
  expect(existsSync(join(root, "unassigned", "audio", "sfx-01.mp3"))).toBe(false);
});

test("restart recovers the recorded music request without generating a second track", async () => {
  await mockAudioOutput();
  const result = await generation.generateAudio(projectId, "music", { prompt: "soft piano", duration_s: 5 }, db);
  const id = result.items[0].job_ids![0];
  db.prepare("UPDATE jobs SET status = 'running', remote_id = 'recorded-request' WHERE id = ?").run(id);
  vi.mocked(fal.recoverFalJob).mockResolvedValue({ status: "COMPLETED", audioUrl: "https://fal.media/audio.wav" } as any);
  await worker.reconcileInFlight(db);
  expect(jobRow(id).status).toBe("done");
  expect(fal.recoverFalJob).toHaveBeenCalledWith("google/lyria-3.5", "recorded-request", "test-fal-key");
  expect(fal.generateAudioWithFal).not.toHaveBeenCalled();
  expect(existsSync(join(root, "unassigned", "audio", "music-01.mp3"))).toBe(true);
});

test("synchronized SFX fingerprints the chosen take and preserves its video and selection", async () => {
  const source = join(shotDir(), "takes", "take-01.mp4");
  await mkdir(join(shotDir(), "takes"), { recursive: true });
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    source,
  ]);
  const { audioSourceTakePath } = await import("../src/server/queue/intake");
  expect(await audioSourceTakePath(projectId, "scenes/01-start/shots/01-intro/takes/take-01.mp4", db)).toContain("take-01.mp4");
  const { projectModel } = await import("../src/server/project-fs/model");
  const take = projectModel(projectId, db)!.generations.find((item) => item.media_kind === "video")!;
  const original = await readFile(source);
  await mockAudioOutput();
  vi.mocked(fal.generateAudioWithFal).mockResolvedValue({ videoUrl: "https://fal.media/synced.mp4" });
  vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url, destination) => {
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=160x90:r=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-f",
      "mp4",
      destination,
    ]);
  });
  const opts = { prompt: "wind through leaves", source_take_id: take.id, shot_id: ids.shot, seed: 7 };
  const result = await generation.generateAudio(projectId, "sfx", opts, db);
  const id = result.items[0].job_ids![0];
  expect(JSON.parse(jobRow(id).params_json)).toMatchObject({
    duration_s: 2,
    reference_fingerprints: [{ fingerprint: expect.any(String) }],
    routing: { model_id: "fal-ai/hunyuan-video-foley" },
    cost: { estimated_usd: 0.1 },
  });
  expect((await generation.generateAudio(projectId, "sfx", opts, db)).items[0].status).toBe("skipped");
  expect(
    (await generation.generateAudio(projectId, "sfx", { prompt: opts.prompt, shot_id: ids.shot, seed: 7, duration_s: 2 }, db)).items[0]
      .status,
  ).toBe("queued");
  expect((await runJob(id)).status).toBe("done");
  expect(fal.generateAudioWithFal).toHaveBeenCalledWith(expect.objectContaining({ sourceVideoPath: source, durationS: 2, seed: 7 }));
  expect(await readFile(source)).toEqual(original);
  const shot = JSON.parse(await readFile(join(shotDir(), "shot.json"), "utf8"));
  expect(shot.pinned_take).toBeUndefined();
  expect(JSON.parse(await readFile(join(shotDir(), "audio", "sfx-01.json"), "utf8"))).toMatchObject({
    role: "sfx",
    settings: { source_video_path: expect.stringContaining("take-01.mp4") },
  });
  const retry = await generation.generateAudio(projectId, "sfx", { ...opts, rerender: true }, db);
  await writeFile(source, "changed source");
  vi.mocked(fal.generateAudioWithFal).mockClear();
  expect((await runJob(retry.items[0].job_ids![0])).status).toBe("failed");
  expect(fal.generateAudioWithFal).not.toHaveBeenCalled();
});

test("a still recovered after a restart lands as a dispatched one does, priced at its queued estimate", async () => {
  const result = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true }, db);
  const [jobId] = result.items[0].job_ids!;
  db.prepare(
    "UPDATE jobs SET status = 'running', remote_id = 'recorded-still', params_json = json_set(params_json, '$.cost.estimated_usd', 0.05) WHERE id = ?",
  ).run(jobId);
  vi.mocked(fal.recoverFalJob).mockResolvedValue({ status: "COMPLETED", imageUrl: "https://fal.media/late.png" } as any);
  await worker.reconcileInFlight(db);
  expect(jobRow(jobId)).toMatchObject({ status: "done", output_path: "characters/hero/images/sheet-01.png" });
  expect(fal.generateImageWithFal).not.toHaveBeenCalled();
  const sidecar = JSON.parse(await readFile(join(root, "characters", "hero", "images", "sheet-01.json"), "utf8"));
  expect(sidecar).toMatchObject({
    job_id: jobId,
    provider: "fal",
    prompt: result.items[0].prompt,
    cost: { usd: 0.05, basis: "estimated" },
  });
});

test("a still queues through the jobs table and lands in the asset folder, not in SQLite", async () => {
  const result = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true }, db);
  expect(result.items[0]).toMatchObject({ status: "queued" });
  const [jobId] = result.items[0].job_ids!;
  expect(JSON.parse(jobRow(jobId).params_json).folder).toMatchObject({ target_id: ids.hero, subfolder: "images", role: "sheet" });

  const finished = await runJob(jobId);
  expect(finished.status).toBe("done");
  expect(finished.output_path).toBe("characters/hero/images/sheet-01.png");
  const sidecar = JSON.parse(await readFile(join(root, "characters", "hero", "images", "sheet-01.json"), "utf8"));
  expect(sidecar).toMatchObject({ kind: "image", role: "sheet", origin: "valryn", job_id: jobId, provider: "fal" });
  expect(sidecar.prompt).toBe(result.items[0].prompt);
  // The file is the record: the app lists it as Hero's still, which is not made the favorite.
  const { listProjectImages } = await import("../src/server/project/media-library");
  expect(listProjectImages(projectId, "character", db)).toEqual([
    expect.objectContaining({ id: sidecar.id, asset_id: ids.hero, source: "generation" }),
  ]);
});

test("a second bulk call skips existing output; only rerender renders again, under the next free name", async () => {
  const first = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true }, db);
  await runJob(first.items[0].job_ids![0]);

  const again = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true }, db);
  expect(again.items[0].status).toBe("skipped");
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 1 });

  const rerender = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true, rerender: true }, db);
  expect(rerender.items[0].status).toBe("queued");
  const done = await runJob(rerender.items[0].job_ids![0]);
  expect(done.output_path).toBe("characters/hero/images/sheet-02.png");
  expect(existsSync(join(root, "characters", "hero", "images", "sheet-01.png"))).toBe(true);
});

test("a new view adds another angle beside existing stills, and needs its own prompt", async () => {
  const first = await generation.generateImages(projectId, { targets: ["House"], allow_unknown_cost: true }, db);
  await runJob(first.items[0].job_ids![0]);
  // Every item failed, so the call fails, with the items it refused.
  const refused = await generation
    .generateImages(projectId, { targets: ["House"], new_view: true, allow_unknown_cost: true }, db)
    .catch((error) => error);
  expect(refused).toMatchObject({ status: 400, message: expect.stringContaining("prompt") });
  expect(refused.data.items[0]).toMatchObject({ status: "failed", reason: expect.stringContaining("prompt") });
  const view = await generation.generateImages(
    projectId,
    { targets: ["House", "Hero"], new_view: true, prompt: "The reverse angle.", allow_unknown_cost: true },
    db,
  );
  expect(view.items.map((item) => item.status)).toEqual(["queued", "queued"]);
  const heroParams = JSON.parse(jobRow(view.items[1].job_ids![0]).params_json);
  expect(heroParams.folder).toMatchObject({ target_id: ids.hero, role: "view" });
  expect(JSON.parse(jobRow(view.items[0].job_ids![0]).params_json).prompt).toBe("The reverse angle.");
});

test("work already queued for a target is skipped, even with rerender, until queue_behind asks for another", async () => {
  await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true }, db);
  const second = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true, rerender: true }, db);
  expect(second.items[0]).toMatchObject({ status: "skipped", hint: expect.stringContaining("queue_behind") });
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 1 });
  // A take still rendering is no reason to render one beside it either, unless the call says so.
  const behind = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true, queue_behind: true }, db);
  expect(behind.items[0]).toMatchObject({ status: "queued" });
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 2 });
});

test("the same call sent twice at once queues one job: the second sees the work of the first", async () => {
  // Checking a reference reads the disk between planning and queuing, which is where two calls used to pass each other.
  const call = () =>
    generation.generateStoryboards(
      projectId,
      {
        shots: [ids.shot],
        slot: "closing",
        from: "none",
        references: ["scenes/01-start/shots/01-intro/storyboards/opening-01.png"],
        prompt: "Exact closing",
        allow_unknown_cost: true,
      },
      db,
    );
  const [first, second] = await Promise.all([call(), call()]);
  expect([first.items[0].status, second.items[0].status].sort()).toEqual(["queued", "skipped"]);
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 1 });
});

test("max_usd below the estimate refuses the call and writes no job", async () => {
  await heroVoiceCloned();
  await expect(generation.generateSpeech(projectId, { shots: [ids.talk], max_usd: 0 }, db)).rejects.toThrow(/exceeds max_usd/);
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
});

test("an unknown price is refused unless allow_unknown_cost is set", async () => {
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  // The refusal names the item and the estimator's reason.
  await expect(generation.generateImages(projectId, { targets: ["Hero"] }, db)).rejects.toThrow(
    /cost of Hero is unknown before it runs: No measured Modal job of this model .*allow_unknown_cost/,
  );
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
});

test("measured Modal history prices estimates and reserves the project budget before dispatch", async () => {
  const { resolveImageDimensions } = await import("../src/media/dims");
  const { QWEN_STILLS_MODEL } = await import("../src/providers/fixtures");
  const { setBudget } = await import("../src/server/queue/budget");
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  const params = {
    routing: { provider: "modal", model_id: QWEN_STILLS_MODEL },
    ...resolveImageDimensions("16:9", "1080p"),
    reference_images: [],
  };
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at)
    VALUES ('measured-history', ?, 'image_generate', 'done', ?, 0.026, 'measured', '2020-01-01')`,
  ).run(projectId, JSON.stringify(params));
  // The measured cost plus the 10% margin.
  expect(await generation.estimateWork(projectId, { images: ["Hero"] }, db)).toMatchObject({ estimate_usd: 0.0286 });
  setBudget(db, projectId, 0.02);
  await expect(generation.generateImages(projectId, { targets: ["Hero"] }, db)).rejects.toThrow(/budget/);
  expect(db.prepare("SELECT count(*) AS n FROM jobs WHERE status = 'queued'").get()).toEqual({ n: 0 });
  setBudget(db, projectId, 0.03);
  const result = await generation.generateImages(projectId, { targets: ["Hero"] }, db);
  expect(result).toMatchObject({ estimate_usd: 0.0286, items: [{ estimate_usd: 0.0286, status: "queued" }] });
  const queued = db.prepare("SELECT params_json FROM jobs WHERE status = 'queued'").get() as { params_json: string };
  expect(JSON.parse(queued.params_json).cost).toMatchObject({ estimated_usd: 0.0286, basis: "estimated" });
});

test("historical jobs explain absent cost without inventing GPU attempts", async () => {
  const insert = db.prepare(`INSERT INTO jobs (id, project_id, type, status, params_json, created_at, started_at)
    VALUES (?, ?, 'image_generate', ?, ?, ?, ?)`);
  insert.run("old-modal", projectId, "done", JSON.stringify({ routing: { provider: "modal" } }), "2020-01-03", "2020-01-03");
  insert.run("old-fal", projectId, "failed", JSON.stringify({ routing: { provider: "fal" } }), "2020-01-02", "2020-01-02");
  insert.run("never-ran", projectId, "canceled", JSON.stringify({ routing: { provider: "modal" } }), "2020-01-01", null);
  const { jobs } = await generation.listProjectJobs(projectId, db);
  expect(jobs.map((job) => [job.id, job.cost_usd, job.gpu_attempts])).toEqual([
    ["old-modal", null, []],
    ["old-fal", null, []],
    ["never-ran", null, []],
  ]);
  // Each reason names what actually happened for that provider and status, not one blanket GPU explanation.
  expect(jobs[0].cost_reason).toMatch(/before per-job Modal timing was recorded/);
  expect(jobs[1].cost_reason).toMatch(/No FAL charge/);
  expect(jobs[2].cost_reason).toMatch(/Canceled before it ran/);
});

test("list_jobs narrows by status, type, provider, batch and time, and gives each job its measured run time", async () => {
  const insert = db.prepare(`INSERT INTO jobs (id, project_id, type, status, params_json, created_at, started_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  insert.run(
    "take-local",
    projectId,
    "video_generate",
    "done",
    JSON.stringify({
      routing: { provider: "local" },
      batch_id: "b1",
      folder: { target_id: ids.shot, target_kind: "shot", subfolder: "takes", role: "take" },
    }),
    "2026-01-02T00:00:00Z",
    "2026-01-02T00:00:10Z",
    "2026-01-02T00:06:40Z",
  );
  insert.run(
    "take-rh",
    projectId,
    "video_generate",
    "queued",
    JSON.stringify({ routing: { provider: "runninghub" }, batch_id: "b1" }),
    "2026-01-03T00:00:00Z",
    null,
    null,
  );
  insert.run(
    "still-local",
    projectId,
    "image_generate",
    "failed",
    JSON.stringify({ routing: { provider: "local" } }),
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:30Z",
  );
  const { projectOp } = await import("./helpers/api");
  const jobIds = async (filter: object) =>
    (await projectOp(projectId, "list_jobs", filter)).result.jobs.map((job: { id: string }) => job.id);
  expect(await jobIds({})).toEqual(["take-rh", "take-local", "still-local"]);
  expect(await jobIds({ status: ["done", "failed"] })).toEqual(["take-local", "still-local"]);
  expect(await jobIds({ type: ["video_generate"], provider: "local" })).toEqual(["take-local"]);
  expect(await jobIds({ batch_id: "b1" })).toEqual(["take-rh", "take-local"]);
  expect(await jobIds({ since: "2026-01-02T00:00:00Z" })).toEqual(["take-rh", "take-local"]);
  expect(await jobIds({ limit: 1 })).toEqual(["take-rh"]);
  const { jobs } = (await projectOp(projectId, "list_jobs", { batch_id: "b1" })).result;
  expect(jobs[1]).toMatchObject({ started_at: "2026-01-02T00:00:10Z", run_seconds: 390 });
  // Each job names the shot it works on, by id and folder.
  expect(jobs[1].target).toEqual({ id: ids.shot, path: "scenes/01-start/shots/01-intro" });
  expect(jobs[0]).toMatchObject({ started_at: null, run_seconds: null });
});

test("delete_take validates ownership, protects pins, preserves failed trash and removes a take with its sidecar", async () => {
  const { deleteTake } = await import("../src/server/ops/lib/selections");
  const { moveManyToSystemTrash } = await import("../src/server/media/system-trash");
  const takeId = crypto.randomUUID();
  const takeDir = join(shotDir(), "takes");
  await mkdir(takeDir);
  await writeFile(join(takeDir, "take-01.mp4"), "test video");
  await writeFile(
    join(takeDir, "take-01.json"),
    JSON.stringify({ id: takeId, kind: "video", role: "take", origin: "valryn", created_at: new Date().toISOString() }),
  );
  await expect(deleteTake(projectId, ids.talk, takeId, db)).rejects.toThrow("does not belong");
  const ownerFile = join(shotDir(), "shot.json");
  const owner = JSON.parse(await readFile(ownerFile, "utf8"));
  await writeFile(ownerFile, JSON.stringify({ ...owner, pinned_take: "takes/take-01.mp4" }));
  await expect(deleteTake(projectId, ids.shot, takeId, db)).rejects.toThrow("Unpin");
  await writeFile(ownerFile, JSON.stringify(owner));
  // A take its shot's queued job writes beside, or one a queued job reads (an upscale of it), stays.
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('take-active', ?, 'video_generate', 'queued', ?, '2020')`,
  ).run(projectId, JSON.stringify({ shot_id: ids.shot }));
  await expect(deleteTake(projectId, ids.shot, takeId, db)).rejects.toThrow("queued or running");
  db.prepare(`UPDATE jobs SET type = 'video_upscale', params_json = ? WHERE id = 'take-active'`).run(
    JSON.stringify({ source: `${relative(root, shotDir()).replaceAll("\\", "/")}/takes/take-01.mp4` }),
  );
  await expect(deleteTake(projectId, ids.shot, takeId, db)).rejects.toThrow("A queued or running job uses this file");
  db.prepare("DELETE FROM jobs WHERE id = 'take-active'").run();
  vi.mocked(moveManyToSystemTrash).mockImplementationOnce((paths) => paths);
  await expect(deleteTake(projectId, ids.shot, takeId, db)).rejects.toThrow(
    "Could not move scenes/01-start/shots/01-intro/takes/take-01.mp4 to",
  );
  expect(existsSync(join(takeDir, "take-01.mp4"))).toBe(true);
  expect(await deleteTake(projectId, ids.shot, takeId, db)).toMatchObject({ deleted: true, take_id: takeId });
  expect(await readdir(takeDir)).toEqual([]);
  expect(await readFile(ownerFile, "utf8")).toBe(JSON.stringify(owner));
});

test("delete_storyboard validates ownership, refuses conditioned frames and active jobs, and trashes the file with its sidecar", async () => {
  const { deleteStoryboardImage } = await import("../src/server/ops/lib/selections");
  const storyboardId = crypto.randomUUID();
  const storyboardDir = join(shotDir(), "storyboards");
  await mkdir(storyboardDir, { recursive: true });
  await writeFile(join(storyboardDir, "opening-099.png"), "png");
  await writeFile(
    join(storyboardDir, "opening-099.json"),
    JSON.stringify({ id: storyboardId, kind: "image", role: "opening", origin: "valryn", created_at: new Date().toISOString() }),
  );
  await expect(deleteStoryboardImage(projectId, ids.talk, storyboardId, db)).rejects.toThrow("does not belong");
  const ownerFile = join(shotDir(), "shot.json");
  const owner = JSON.parse(await readFile(ownerFile, "utf8"));
  await writeFile(ownerFile, JSON.stringify({ ...owner, conditioning: { mode: "start", start: "storyboards/opening-099.png" } }));
  await expect(deleteStoryboardImage(projectId, ids.shot, storyboardId, db)).rejects.toThrow("conditioning");
  await writeFile(ownerFile, JSON.stringify(owner));
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('kf-active', ?, 'video_generate', 'queued', ?, '2020')`,
  ).run(projectId, JSON.stringify({ shot_id: ids.shot }));
  await expect(deleteStoryboardImage(projectId, ids.shot, storyboardId, db)).rejects.toThrow("queued or running");
  db.prepare("DELETE FROM jobs WHERE id = 'kf-active'").run();
  expect(await deleteStoryboardImage(projectId, ids.shot, storyboardId, db)).toMatchObject({ deleted: true, storyboard_id: storyboardId });
  expect((await readdir(storyboardDir)).filter((name) => name.startsWith("opening-099"))).toEqual([]);
});

test("detach_image unassigns an asset still and delete_image trashes it, refusing conditioned stills", async () => {
  const { detachImage, deleteImage } = await import("../src/server/ops/lib/selections");
  const imageId = crypto.randomUUID();
  const images = join(root, "characters", "hero", "images");
  await writeFile(join(images, "sheet-01.png"), "png");
  await writeFile(
    join(images, "sheet-01.json"),
    JSON.stringify({ id: imageId, kind: "image", role: "sheet", origin: "valryn", created_at: new Date().toISOString() }),
  );
  await expect(detachImage(projectId, crypto.randomUUID(), db)).rejects.toThrow("Choose");
  // A storyboard is not an asset still.
  await expect(deleteImage(projectId, "scenes/01-start/shots/01-intro/storyboards/opening-01.png", db)).rejects.toThrow(
    "Choose a character",
  );

  expect(await detachImage(projectId, imageId, db)).toMatchObject({ detached: true, image_id: imageId, from_asset_id: ids.hero });
  expect(existsSync(join(images, "sheet-01.png"))).toBe(false);
  const unassigned = (await readdir(join(root, "unassigned", "images"))).filter((name) => name.endsWith(".png"));
  expect(unassigned).toHaveLength(1);
  await expect(detachImage(projectId, imageId, db)).rejects.toThrow("already unassigned");

  const relative = `unassigned/images/${unassigned[0]}`;
  const ownerFile = join(shotDir(), "shot.json");
  const owner = JSON.parse(await readFile(ownerFile, "utf8"));
  await writeFile(ownerFile, JSON.stringify({ ...owner, conditioning: { mode: "references", references: [relative] } }));
  await expect(deleteImage(projectId, imageId, db)).rejects.toThrow("conditioning");
  await writeFile(ownerFile, JSON.stringify(owner));
  expect(await deleteImage(projectId, relative, db)).toMatchObject({ deleted: true, image_id: imageId });
  expect(await readdir(join(root, "unassigned", "images"))).toEqual([]);
});

test("delete_image reaches stills the agent sorted into unassigned/images subfolders", async () => {
  const { deleteImage } = await import("../src/server/ops/lib/selections");
  const old = join(root, "unassigned", "images", "h3-old");
  await mkdir(old, { recursive: true });
  await writeFile(join(old, "sheet-02.webp"), "webp");
  expect(await deleteImage(projectId, "unassigned/images/h3-old/sheet-02.webp", db)).toMatchObject({
    deleted: true,
    path: "unassigned/images/h3-old/sheet-02.webp",
  });
  expect(existsSync(join(old, "sheet-02.webp"))).toBe(false);
});

test("delete_audio trashes audio but keeps a voice someone speaks in; delete_export trashes only exports", async () => {
  const { deleteAudio, deleteExport } = await import("../src/server/ops/lib/selections");
  await mkdir(join(root, "voices"), { recursive: true });
  await mkdir(join(root, "exports"), { recursive: true });
  await mkdir(join(root, "unassigned", "audio"), { recursive: true });
  await writeFile(join(root, "voices", "voice-01.mp3"), "mp3");
  await writeFile(join(root, "unassigned", "audio", "speech-01.mp3"), "mp3");
  await writeFile(join(root, "exports", "cut-01.mp4"), "mp4");
  await writeFile(join(root, "exports", "cut-01.srt.mp3"), "mp3");

  const heroFile = join(root, "characters", "hero", "character.json");
  const hero = JSON.parse(await readFile(heroFile, "utf8"));
  await writeFile(heroFile, JSON.stringify({ ...hero, qwen_voice: { reference_audio: "voices/voice-01.mp3", reference_text: "Hello." } }));
  await expect(deleteAudio(projectId, "voices/voice-01.mp3", db)).rejects.toThrow(/speaks in this voice/);
  await writeFile(heroFile, JSON.stringify(hero));
  expect(await deleteAudio(projectId, "voices/voice-01.mp3", db)).toMatchObject({ deleted: true });
  // Speech a queued take is guided by, or speech in a shot a queued job writes into, stays.
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('audio-active', ?, 'video_generate', 'queued', ?, '2020')`,
  ).run(projectId, JSON.stringify({ guide_audio: { file_path: `/project-media/${projectId}/unassigned/audio/speech-01.mp3` } }));
  await expect(deleteAudio(projectId, "unassigned/audio/speech-01.mp3", db)).rejects.toThrow("A queued or running job uses this file");
  const shotAudio = `${relative(root, shotDir()).split(String.fromCharCode(92)).join("/")}/audio/speech-02.mp3`;
  await mkdir(join(shotDir(), "audio"), { recursive: true });
  await writeFile(join(root, shotAudio), "mp3");
  db.prepare(`UPDATE jobs SET params_json = ? WHERE id = 'audio-active'`).run(JSON.stringify({ shot_id: ids.shot }));
  await expect(deleteAudio(projectId, shotAudio, db)).rejects.toThrow("queued or running");
  db.prepare("DELETE FROM jobs WHERE id = 'audio-active'").run();
  expect(await deleteAudio(projectId, "unassigned/audio/speech-01.mp3", db)).toMatchObject({ deleted: true });
  expect(existsSync(join(root, "unassigned", "audio", "speech-01.mp3"))).toBe(false);

  await expect(deleteAudio(projectId, "exports/cut-01.srt.mp3", db)).rejects.toThrow("Choose an audio file");
  await expect(deleteExport(projectId, "unassigned/images/missing.png", db)).rejects.toThrow("exports/");
  expect(await deleteExport(projectId, "exports/cut-01.mp4", db)).toMatchObject({ deleted: true, path: "exports/cut-01.mp4" });
  expect(existsSync(join(root, "exports", "cut-01.mp4"))).toBe(false);
});

test("set_conditioning writes a checked choice to shot.json and refuses what does not exist", async () => {
  const { setConditioning } = await import("../src/server/ops/lib/selections");
  const shotFile = join(shotDir(), "shot.json");
  await expect(
    setConditioning(projectId, ids.shot, { mode: "references", references: ["Hero", "storyboards/opening-01.png"] }, db),
  ).rejects.toThrow("no favorite still");
  await writeFile(join(root, "characters", "hero", "images", "sheet-01.png"), "hero-sheet");
  await expect(
    setConditioning(projectId, ids.shot, { mode: "references", references: ["Hero", "storyboards/opening-09.png"] }, db),
  ).rejects.toThrow("opening-09.png is not");
  await expect(setConditioning(projectId, ids.shot, { mode: "start", start: "audio/missing.png" }, db)).rejects.toThrow("not an image");

  await setConditioning(projectId, ids.shot, { mode: "references", references: ["Hero", "storyboards/opening-01.png"] }, db);
  expect(JSON.parse(await readFile(shotFile, "utf8")).conditioning).toEqual({
    mode: "references",
    references: ["Hero", "storyboards/opening-01.png"],
  });
  // The shot named by its folder, as generate calls name it, is the same shot.
  await setConditioning(projectId, "scenes/01-start/shots/01-intro", null, db);
  expect(JSON.parse(await readFile(shotFile, "utf8"))).not.toHaveProperty("conditioning");
  await expect(setConditioning(projectId, "scenes/01-start/shots/09-none", null, db)).rejects.toThrow("No shot with that id or folder");

  // A line still rendering for the shot never reads its conditioning, so it does not hold it.
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('speech-active', ?, 'audio_tts', 'queued', ?, '2020')`,
  ).run(projectId, JSON.stringify({ folder: { target_id: ids.shot, target_kind: "shot", subfolder: "audio", role: "speech" } }));
  await setConditioning(projectId, ids.shot, { mode: "start", start: "storyboards/opening-01.png" }, db);
  expect(JSON.parse(await readFile(shotFile, "utf8")).conditioning).toEqual({ mode: "start", start: "storyboards/opening-01.png" });
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('take-active', ?, 'video_generate', 'queued', ?, '2020')`,
  ).run(projectId, JSON.stringify({ folder: { target_id: ids.shot, target_kind: "shot", subfolder: "takes", role: "take" } }));
  await expect(setConditioning(projectId, ids.shot, null, db)).rejects.toThrow("queued or running takes or storyboards");
});

test("delete_media routes each file to the refusals of its kind", async () => {
  const { deleteMedia } = await import("../src/server/ops/lib/selections");
  await mkdir(join(shotDir(), "takes"), { recursive: true });
  await writeFile(join(shotDir(), "takes", "take-01.mp4"), "take");
  await mkdir(join(root, "exports"), { recursive: true });
  await writeFile(join(root, "exports", "cut-01.mp4"), "cut");
  await mkdir(join(root, "unassigned", "videos"), { recursive: true });
  await writeFile(join(root, "unassigned", "videos", "clip-01.mp4"), "clip");
  const shotFile = join(shotDir(), "shot.json");
  const shot = JSON.parse(await readFile(shotFile, "utf8"));

  // A pinned take keeps the take refusal.
  await writeFile(shotFile, JSON.stringify({ ...shot, pinned_take: "takes/take-01.mp4" }));
  await expect(deleteMedia(projectId, "scenes/01-start/shots/01-intro/takes/take-01.mp4", db)).rejects.toThrow("Unpin");
  // A storyboard or a loose video that conditioning names keeps the conditioning refusal.
  await writeFile(
    shotFile,
    JSON.stringify({
      ...shot,
      conditioning: { mode: "references", references: ["storyboards/opening-01.png", "unassigned/videos/clip-01.mp4"] },
    }),
  );
  await expect(deleteMedia(projectId, "scenes/01-start/shots/01-intro/storyboards/opening-01.png", db)).rejects.toThrow("conditioning");
  await expect(deleteMedia(projectId, "unassigned/videos/clip-01.mp4", db)).rejects.toThrow("conditioning");
  await writeFile(shotFile, JSON.stringify(shot));

  expect(await deleteMedia(projectId, "scenes/01-start/shots/01-intro/takes/take-01.mp4", db)).toMatchObject({ deleted: true });
  expect(await deleteMedia(projectId, "unassigned/videos/clip-01.mp4", db)).toMatchObject({
    deleted: true,
    path: "unassigned/videos/clip-01.mp4",
  });
  expect(await deleteMedia(projectId, "exports/cut-01.mp4", db)).toMatchObject({ deleted: true, path: "exports/cut-01.mp4" });
  for (const gone of ["takes/take-01.mp4"]) expect(existsSync(join(shotDir(), gone))).toBe(false);
  expect(existsSync(join(root, "unassigned", "videos", "clip-01.mp4"))).toBe(false);
  await expect(deleteMedia(projectId, "characters/hero", db)).rejects.toThrow("delete_asset");

  // A frame extracted into the shot's own images/ is reachable, with the conditioning refusal.
  await mkdir(join(shotDir(), "images"), { recursive: true });
  await writeFile(join(shotDir(), "images", "frame-01.png"), "frame");
  await writeFile(shotFile, JSON.stringify({ ...shot, conditioning: { mode: "start", start: "images/frame-01.png" } }));
  await expect(deleteMedia(projectId, "scenes/01-start/shots/01-intro/images/frame-01.png", db)).rejects.toThrow("conditioning");
  await writeFile(shotFile, JSON.stringify(shot));
  expect(await deleteMedia(projectId, "scenes/01-start/shots/01-intro/images/frame-01.png", db)).toMatchObject({ deleted: true });
  expect(existsSync(join(shotDir(), "images", "frame-01.png"))).toBe(false);
});

test("delete_asset refuses active jobs and referenced assets, and trashes an unused asset folder", async () => {
  const { deleteAssetFolder } = await import("../src/server/ops/lib/selections");
  const { moveManyToSystemTrash } = await import("../src/server/media/system-trash");
  const fs = await import("node:fs");
  vi.mocked(moveManyToSystemTrash).mockImplementation((paths: string[]) => {
    for (const file of paths) fs.rmSync(file, { recursive: true, force: true });
    return [];
  });
  await expect(deleteAssetFolder(projectId, ids.shot, db)).rejects.toThrow("not found");
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('img-active', ?, 'image_generate', 'queued', ?, '2020')`,
  ).run(projectId, JSON.stringify({ folder: { target_id: ids.hero, target_kind: "character", subfolder: "images", role: "sheet" } }));
  await expect(deleteAssetFolder(projectId, ids.hero, db)).rejects.toThrow("queued or running");
  db.prepare("DELETE FROM jobs WHERE id = 'img-active'").run();

  // Hero is still cast in shot 01-intro, so delete_asset refuses and never strips the shot.
  await expect(deleteAssetFolder(projectId, ids.hero, db)).rejects.toThrow(/still used by/);
  expect(existsSync(join(root, "characters", "hero"))).toBe(true);
  expect(JSON.parse(await readFile(join(shotDir(), "shot.json"), "utf8")).cast.characters).toEqual(["Hero"]);

  // House is referenced by no scene or shot, so it trashes cleanly.
  expect(await deleteAssetFolder(projectId, ids.house, db)).toMatchObject({
    deleted: true,
    asset_id: ids.house,
    destination: "system_trash",
  });
  expect(existsSync(join(root, "locations", "house"))).toBe(false);
});

test("list_media filters by owner and kind, marks the favorite, and refuses an unknown owner", async () => {
  const { listMedia } = await import("../src/server/ops/lib/projects");
  const images = join(root, "characters", "hero", "images");
  for (const name of ["sheet-01", "sheet-02"]) {
    await writeFile(join(images, `${name}.png`), "png");
    await writeFile(
      join(images, `${name}.json`),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "image",
        role: "sheet",
        origin: "valryn",
        created_at: new Date().toISOString(),
        cost: { usd: 0.04, basis: "measured" },
      }),
    );
  }
  const character = join(root, "characters", "hero", "character.json");
  await writeFile(character, JSON.stringify({ ...JSON.parse(await readFile(character, "utf8")), favorite: "images/sheet-02.png" }));
  const hero = await listMedia(projectId, db, { owner: ids.hero });
  expect(hero.media.map((row) => [row.path, row.selected, row.cost_usd])).toEqual([
    ["characters/hero/images/sheet-01.png", false, 0.04],
    ["characters/hero/images/sheet-02.png", true, 0.04],
  ]);
  expect((await listMedia(projectId, db, { owner: ids.hero, kind: "video" })).media).toEqual([]);
  expect((await listMedia(projectId, db, { limit: 1 })).pagination).toMatchObject({ limit: 1, next_offset: 1 });
  await expect(listMedia(projectId, db, { owner: crypto.randomUUID() })).rejects.toThrow("Owner not found");
});

test("list_media unused names only what nothing uses, and a batch delete trashes or refuses each file on its own", async () => {
  const { listMedia } = await import("../src/server/ops/lib/projects");
  const { deleteMediaBatch } = await import("../src/server/ops/lib/selections");
  const sidecar = (kind: string, role: string, at: string) =>
    JSON.stringify({ id: crypto.randomUUID(), kind, role, origin: "valryn", created_at: at });
  await writeFile(join(shotDir(), "storyboards", "opening-02.png"), "rejected board");
  await mkdir(join(shotDir(), "takes"), { recursive: true });
  await writeFile(join(shotDir(), "takes", "take-01.mp4"), "older take");
  await writeFile(join(shotDir(), "takes", "take-01.json"), sidecar("video", "take", "2026-01-01T00:00:00Z"));
  await writeFile(join(shotDir(), "takes", "take-02.mp4"), "current take");
  await writeFile(join(shotDir(), "takes", "take-02.json"), sidecar("video", "take", "2026-01-02T00:00:00Z"));
  await writeFile(join(shotDir(), "takes", "take-03.mp4"), "rejected take");
  await writeFile(join(shotDir(), "takes", "take-03.json"), sidecar("video", "take", "2025-12-01T00:00:00Z"));
  await mkdir(join(root, "unassigned", "audio"), { recursive: true });
  for (const name of ["music-01", "music-02", "voice-01"]) await writeFile(join(root, "unassigned", "audio", `${name}.wav`), "audio");
  await mkdir(join(root, "exports"), { recursive: true });
  await writeFile(join(root, "exports", "film.mp4"), "a finished film");
  // The cut uses the older take and one music file; the project speaks in a voice file.
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ shot: ids.shot, take: "takes/take-01.mp4" }],
      cues: [{ id: crypto.randomUUID(), kind: "music", path: "unassigned/audio/music-01.wav", start_s: 0 }],
    }),
  );
  const project = JSON.parse(await readFile(join(root, "valryn.json"), "utf8"));
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({ ...project, narrator: { reference_audio: "unassigned/audio/voice-01.wav", reference_text: "Hello." } }),
  );

  const unused = (await listMedia(projectId, db, { unused: true })).media.map((row) => row.path).sort();
  const shot = "scenes/01-start/shots/01-intro";
  expect(unused).toEqual([`${shot}/storyboards/opening-02.png`, `${shot}/takes/take-03.mp4`, "unassigned/audio/music-02.wav"]);
  // A scene id covers its shots' files, so one call cleans up a whole scene.
  expect((await listMedia(projectId, db, { owner: ids.scene, unused: true })).media.map((row) => row.path).sort()).toEqual([
    `${shot}/storyboards/opening-02.png`,
    `${shot}/takes/take-03.mp4`,
  ]);

  const { moveManyToSystemTrash } = await import("../src/server/media/system-trash");
  vi.mocked(moveManyToSystemTrash).mockClear();
  const result = await deleteMediaBatch(projectId, [...unused, `${shot}/storyboards/opening-01.png`], db);
  expect(result).toMatchObject({ deleted: 3, refused: 1 });
  // The accepted files go to the Trash together, then their sidecars: two spawns, not two per file.
  expect(vi.mocked(moveManyToSystemTrash)).toHaveBeenCalledTimes(2);
  expect(vi.mocked(moveManyToSystemTrash).mock.calls[0][0]).toHaveLength(3);
  expect(result.results[3]).toMatchObject({
    deleted: false,
    media_id: `${shot}/storyboards/opening-01.png`,
    reason: expect.stringContaining("conditioning"),
  });
  expect(existsSync(join(shotDir(), "storyboards", "opening-02.png"))).toBe(false);
  expect(existsSync(join(shotDir(), "storyboards", "opening-01.png"))).toBe(true);
  expect((await listMedia(projectId, db, { unused: true })).media).toEqual([]);

  await writeFile(join(root, "cut.json"), '{"edit": "not a list"}');
  await expect(listMedia(projectId, db, { unused: true })).rejects.toThrow("cut.json must read");
});

test("list_media unused keeps what a file in use was made from, down the chain, and lists a rejected file with its own sources", async () => {
  const { listMedia } = await import("../src/server/ops/lib/projects");
  const shot = "scenes/01-start/shots/01-intro";
  const board = (name: string, references: string[]) =>
    Promise.all([
      writeFile(join(shotDir(), "storyboards", `${name}.png`), name),
      writeFile(
        join(shotDir(), "storyboards", `${name}.json`),
        JSON.stringify({
          id: crypto.randomUUID(),
          kind: "image",
          role: "opening",
          origin: "valryn",
          created_at: "2026-01-01T00:00:00Z",
          references: references.map((reference) => ({ path: `${shot}/storyboards/${reference}.png`, sha256: "a".repeat(64) })),
        }),
      ),
    ]);
  // opening-01 is the shot's conditioning and an edit of opening-02, itself an edit of opening-03.
  await board("opening-01", ["opening-02"]);
  await board("opening-02", ["opening-03"]);
  await board("opening-03", []);
  // A rejected edit of opening-05, which nothing else was made from.
  await board("opening-04", ["opening-05"]);
  await board("opening-05", []);

  const unused = (await listMedia(projectId, db, { unused: true })).media.map((row) => row.path).sort();
  expect(unused).toEqual([`${shot}/storyboards/opening-04.png`, `${shot}/storyboards/opening-05.png`]);
});

test("list_media unused keeps layer clips, backdrops and the parent of a file in use", async () => {
  const { listMedia } = await import("../src/server/ops/lib/projects");
  const audio = join(root, "unassigned", "audio");
  const images = join(root, "unassigned", "images");
  await mkdir(audio, { recursive: true });
  await mkdir(images, { recursive: true });
  for (const name of ["pip", "backdrop", "spare"]) await writeFile(join(images, `${name}.png`), name);
  await mkdir(join(shotDir(), "takes"), { recursive: true });
  await writeFile(join(shotDir(), "takes", "take-01.mp4"), "take");
  // A bed made by enhance_voice from a song: its sidecar names the song only as parent.
  await writeFile(join(audio, "music-01.wav"), "song");
  await writeFile(join(audio, "effects-01.wav"), "bed");
  await writeFile(
    join(audio, "effects-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "effects",
      origin: "valryn",
      created_at: "2026-01-01T00:00:00Z",
      parent: "unassigned/audio/music-01.wav",
    }),
  );
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ shot: ids.shot, backdrop: { image: "unassigned/images/backdrop.png" } }],
      cues: [{ id: crypto.randomUUID(), kind: "music", path: "unassigned/audio/effects-01.wav", start_s: 0 }],
      layers: { overlay: [{ id: crypto.randomUUID(), path: "unassigned/images/pip.png", start_s: 0, duration_s: 2 }], graphics: [] },
    }),
  );
  const unused = (await listMedia(projectId, db, { unused: true })).media
    .map((row) => row.path)
    .filter((path) => path.startsWith("unassigned/"));
  expect(unused).toEqual(["unassigned/images/spare.png"]);
});

test("delete_media refuses what a file in use was made from, down the chain, and names that file", async () => {
  const { deleteMedia, deleteMediaBatch } = await import("../src/server/ops/lib/selections");
  const images = join(root, "characters", "hero", "images");
  const image = (name: string, references: string[]) =>
    Promise.all([
      writeFile(join(images, name), name),
      writeFile(
        join(images, `${name.replace(/\.\w+$/, "")}.json`),
        JSON.stringify({
          id: crypto.randomUUID(),
          kind: "image",
          role: "sheet",
          origin: "valryn",
          created_at: "2026-01-01T00:00:00Z",
          references: references.map((reference) => ({ path: `characters/hero/images/${reference}`, sha256: "a".repeat(64) })),
        }),
      ),
    ]);
  // The favorite sheet was made from a cleaned photo, itself made from the original photo.
  await image("sheet-02.png", ["ref-02.jpg"]);
  await image("ref-02.jpg", ["ref-01.jpg"]);
  await image("ref-01.jpg", []);
  // An older sheet nothing keeps, from a photo only it used.
  await image("sheet-01.png", ["ref-03.jpg"]);
  await image("ref-03.jpg", []);
  const character = join(root, "characters", "hero", "character.json");
  await writeFile(character, JSON.stringify({ ...JSON.parse(await readFile(character, "utf8")), favorite: "images/sheet-02.png" }));

  for (const photo of ["ref-01.jpg", "ref-02.jpg"]) {
    await expect(deleteMedia(projectId, `characters/hero/images/${photo}`, db)).rejects.toThrow(
      "characters/hero/images/sheet-02.png was made from this file",
    );
  }
  const preview = await deleteMediaBatch(
    projectId,
    ["characters/hero/images/ref-01.jpg", "characters/hero/images/sheet-01.png", "characters/hero/images/ref-03.jpg"],
    db,
    { dryRun: true },
  );
  expect(preview.results.map((result) => [result.media_id, result.would_delete])).toEqual([
    ["characters/hero/images/ref-01.jpg", false],
    ["characters/hero/images/sheet-01.png", true],
    ["characters/hero/images/ref-03.jpg", true],
  ]);
  expect(existsSync(join(images, "ref-01.jpg"))).toBe(true);
});

test("a batch delete reports a file the Trash refused as not deleted, and keeps it listed", async () => {
  const { deleteMediaBatch } = await import("../src/server/ops/lib/selections");
  const { moveManyToSystemTrash } = await import("../src/server/media/system-trash");
  const fs = await import("node:fs");
  await mkdir(join(root, "unassigned", "audio"), { recursive: true });
  for (const name of ["music-01", "music-02"]) await writeFile(join(root, "unassigned", "audio", `${name}.wav`), "audio");
  vi.mocked(moveManyToSystemTrash).mockImplementationOnce((paths: string[], reasons?: Map<string, string>) => {
    for (const file of paths) if (!file.endsWith("music-02.wav")) fs.rmSync(file, { force: true });
    for (const file of paths)
      if (file.endsWith("music-02.wav")) reasons?.set(file, "The process cannot access the file. Open in Some Player (4242).");
    return paths.filter((file) => fs.existsSync(file));
  });
  const result = await deleteMediaBatch(projectId, ["unassigned/audio/music-01.wav", "unassigned/audio/music-02.wav"], db);
  expect(result).toMatchObject({ deleted: 1, refused: 1 });
  // The system's reason, and what holds the file, reach the caller so the user knows what to close.
  expect(result.results[1]).toMatchObject({
    deleted: false,
    media_id: "unassigned/audio/music-02.wav",
    reason: "The operating system Trash refused it: The process cannot access the file. Open in Some Player (4242). It stays listed.",
  });
  expect(existsSync(join(root, "unassigned", "audio", "music-02.wav"))).toBe(true);
});

test("list_media unused keeps the clean and effects versions the cut plays, and delete_media refuses them", async () => {
  const { listMedia } = await import("../src/server/ops/lib/projects");
  const { deleteMediaBatch } = await import("../src/server/ops/lib/selections");
  const audio = join(root, "cut", "audio");
  await mkdir(audio, { recursive: true });
  const derived = (folder: string, name: string, role: string, parent: string) =>
    Promise.all([
      writeFile(join(folder, `${name}.wav`), name),
      writeFile(
        join(folder, `${name}.json`),
        JSON.stringify({ id: crypto.randomUUID(), kind: "audio", role, origin: "valryn", created_at: "2026-01-01T00:00:00Z", parent }),
      ),
    ]);
  // A narration cue set to its clean voice, and a take whose clean voice the item plays.
  await writeFile(join(audio, "speech-01.wav"), "speech");
  await derived(audio, "clean-01", "clean", "cut/audio/speech-01.wav");
  await derived(audio, "effects-01", "effects", "cut/audio/speech-01.wav");
  await writeFile(join(audio, "spare-01.wav"), "spare");
  await mkdir(join(shotDir(), "takes"), { recursive: true });
  await mkdir(join(shotDir(), "audio"), { recursive: true });
  await writeFile(join(shotDir(), "takes", "take-01.mp4"), "take");
  const shot = "scenes/01-start/shots/01-intro";
  await derived(join(shotDir(), "audio"), "clean-01", "clean", `${shot}/takes/take-01.mp4`);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ shot: ids.shot, take: "takes/take-01.mp4", voice: "clean" }],
      cues: [{ id: crypto.randomUUID(), kind: "narration", path: "cut/audio/speech-01.wav", start_s: 0, voice: "clean" }],
    }),
  );

  const unused = (await listMedia(projectId, db, { unused: true })).media.map((row) => row.path).filter((path) => path.endsWith(".wav"));
  expect(unused).toEqual(["cut/audio/spare-01.wav"]);

  const preview = await deleteMediaBatch(
    projectId,
    ["cut/audio/clean-01.wav", "cut/audio/effects-01.wav", `${shot}/audio/clean-01.wav`, "cut/audio/spare-01.wav"],
    db,
    { dryRun: true },
  );
  expect(preview).toMatchObject({ would_delete: 1, refused: 3 });
  for (const result of preview.results.slice(0, 3))
    expect(result).toMatchObject({ would_delete: false, reason: expect.stringContaining("The cut plays this file") });
});

test("rename_project moves the folder and keeps it registered; unregister_project keeps every file", async () => {
  const { renameFilmProject, unregisterFilmProject, registeredRoot } = await import("../src/server/ops/lib/projects");
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('busy', ?, 'image_generate', 'running', '{}', '2020')`,
  ).run(projectId);
  await expect(renameFilmProject(projectId, "Renamed", db)).rejects.toThrow("queued or running");
  await expect(unregisterFilmProject({ id: projectId, root }, db)).rejects.toThrow("queued or running");
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = 'busy'").run();
  await expect(renameFilmProject(projectId, "../escape", db)).rejects.toThrow("Choose a folder name");

  const name = `Renamed Film ${projectId.slice(0, 8)}`;
  const renamed = await renameFilmProject(projectId, name, db);
  roots.push(renamed.path);
  expect(renamed.path).toBe(join(root, "..", name));
  expect(existsSync(root)).toBe(false);
  expect(await registeredRoot(projectId, db)).toBe(renamed.path);
  expect(JSON.parse(await readFile(join(renamed.path, "valryn.json"), "utf8")).name).toBe(name);

  expect(await unregisterFilmProject({ id: projectId, root: renamed.path }, db)).toMatchObject({
    unregistered: true,
    folder_preserved: true,
  });
  await expect(registeredRoot(projectId, db)).rejects.toThrow("not registered");
  expect(existsSync(join(renamed.path, "characters", "hero", "character.json"))).toBe(true);
});

test("unregister_project forgets a project whose folder is gone, by id, and other ops still need the folder", async () => {
  const { projectOp } = await import("./helpers/api");
  const moved = `${root}-moved`;
  await rename(root, moved);
  roots.push(moved);
  expect((await projectOp(projectId, "list_jobs")).status).toBe(404);
  expect(await projectOp(projectId, "unregister_project")).toMatchObject({
    ok: true,
    result: { unregistered: true, project_id: projectId },
  });
  expect(db.prepare("SELECT COUNT(*) AS n FROM project_roots WHERE project_id = ?").get(projectId)).toEqual({ n: 0 });
  expect(existsSync(join(moved, "valryn.json"))).toBe(true);
});

test("delete_shot and delete_scene validate ownership, refuse active jobs, keep a folder that fails to trash, and trash the rest", async () => {
  const { deleteShotFolder, deleteSceneFolder } = await import("../src/server/ops/lib/selections");
  const { moveManyToSystemTrash } = await import("../src/server/media/system-trash");
  const fs = await import("node:fs");
  // The shared mock unlinks files; these tools trash whole folders.
  vi.mocked(moveManyToSystemTrash).mockImplementation((paths: string[]) => {
    for (const file of paths) fs.rmSync(file, { recursive: true, force: true });
    return [];
  });
  const sceneDir = join(root, "scenes", "01-start");
  const talkDir = join(sceneDir, "shots", "02-talk");
  const { getShot } = await import("../src/server/project/shots");
  const shotRow = (id: string) => getShot(id, db) ?? undefined;

  await expect(deleteShotFolder(projectId, crypto.randomUUID(), db)).rejects.toThrow("No shot with that id or folder");
  await expect(deleteSceneFolder(projectId, crypto.randomUUID(), db)).rejects.toThrow("Scene not found");

  const job = crypto.randomUUID();
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES (?, ?, 'video_generate', 'queued', ?, ?)`,
  ).run(
    job,
    projectId,
    JSON.stringify({ folder: { target_id: ids.talk, target_kind: "shot", subfolder: "takes", role: "take" } }),
    new Date().toISOString(),
  );
  await expect(deleteShotFolder(projectId, ids.talk, db)).rejects.toThrow("queued or running");
  await expect(deleteSceneFolder(projectId, ids.scene, db)).rejects.toThrow("queued or running");
  expect(existsSync(talkDir)).toBe(true);
  db.prepare(`UPDATE jobs SET status = 'canceled' WHERE id = ?`).run(job);

  vi.mocked(moveManyToSystemTrash).mockImplementationOnce((paths) => paths);
  await expect(deleteShotFolder(projectId, ids.talk, db)).rejects.toThrow("Could not move");
  expect(existsSync(join(talkDir, "shot.json"))).toBe(true);
  expect(shotRow(ids.talk)).toBeDefined();

  expect(await deleteShotFolder(projectId, ids.talk, db)).toMatchObject({ deleted: true, shot_id: ids.talk, destination: "system_trash" });
  expect(existsSync(talkDir)).toBe(false);
  expect(shotRow(ids.talk)).toBeUndefined();
  expect(existsSync(join(shotDir(), "shot.json"))).toBe(true);
  expect(shotRow(ids.shot)).toBeDefined();

  expect(await deleteSceneFolder(projectId, ids.scene, db)).toMatchObject({ deleted: true, scene_id: ids.scene, shots: 1 });
  expect(existsSync(sceneDir)).toBe(false);
  expect(shotRow(ids.shot)).toBeUndefined();
  expect(existsSync(join(root, "characters", "hero", "character.json"))).toBe(true);
});

test("a take renders with shot.json conditioning, sends the prompt byte-for-byte, and records its references", async () => {
  const prompt = "Hero opens the door slowly.  Exactly these bytes.";
  const shotJsonBefore = readFileSync(join(shotDir(), "shot.json"));
  const result = await generation.generateVideos(
    projectId,
    { shots: [ids.shot], workflow: "happywan", prompt, allow_unknown_cost: true },
    db,
  );
  expect(result.items[0]).toMatchObject({ status: "queued", prompt });
  const done = await runJob(result.items[0].job_ids![0]);

  expect(done.status).toBe("done");
  expect(fal.generateVideoWithFalWorkflow).toHaveBeenCalledWith(
    expect.objectContaining({
      values: expect.objectContaining({ prompt }),
      startFramePath: join(shotDir(), "storyboards", "opening-01.png"),
    }),
  );
  expect(done.output_path).toBe("scenes/01-start/shots/01-intro/takes/take-01.mp4");
  const sidecar = JSON.parse(await readFile(join(shotDir(), "takes", "take-01.json"), "utf8"));
  expect(sidecar.prompt).toBe(prompt);
  expect(sidecar.references).toContainEqual({
    path: "scenes/01-start/shots/01-intro/storyboards/opening-01.png",
    sha256: sha("opening-frame-bytes"),
  });
  // The worker adds files; it never rewrites the shot the agent owns.
  expect(readFileSync(join(shotDir(), "shot.json"))).toEqual(shotJsonBefore);

  // The wait reports the landed take as the shot's current one, and its measured length from the sidecar.
  const takeSidecar = join(shotDir(), "takes", "take-01.json");
  await writeFile(takeSidecar, JSON.stringify({ ...JSON.parse(await readFile(takeSidecar, "utf8")), duration_s: 4.04 }));
  const waited = await generation.waitForJobs(projectId, [done.id], 1, db);
  expect(waited.jobs[0]).toMatchObject({
    current_take: done.output_path,
    is_current_take: true,
    output_duration_s: 4.04,
    target: { id: ids.shot, path: "scenes/01-start/shots/01-intro" },
  });

  // A pinned older take stays current: a new take says so instead of implying it replaced it.
  await writeFile(join(shotDir(), "takes", "take-00.mp4"), "older");
  const shotFile = JSON.parse(readFileSync(join(shotDir(), "shot.json"), "utf8"));
  await writeFile(join(shotDir(), "shot.json"), JSON.stringify({ ...shotFile, pinned_take: "takes/take-00.mp4" }));
  const pinned = await generation.waitForJobs(projectId, [done.id], 1, db);
  expect(pinned.jobs[0]).toMatchObject({ current_take: "scenes/01-start/shots/01-intro/takes/take-00.mp4", is_current_take: false });
  await writeFile(join(shotDir(), "shot.json"), JSON.stringify(shotFile));

  const again = await generation.generateVideos(projectId, { shots: [ids.shot], workflow: "happywan", allow_unknown_cost: true }, db);
  expect(again.items[0].status).toBe("skipped");
});

test("a conditioning file changed after enqueue fails the job before any output lands", async () => {
  const result = await generation.generateVideos(projectId, { shots: [ids.shot], workflow: "happywan", allow_unknown_cost: true }, db);
  await writeFile(join(shotDir(), "storyboards", "opening-01.png"), "edited-after-enqueue");
  const done = await runJob(result.items[0].job_ids![0]);
  expect(done.status).toBe("failed");
  expect(fal.generateVideoWithFalWorkflow).not.toHaveBeenCalled();
  expect(existsSync(join(shotDir(), "takes"))).toBe(false);
});

test("a shot whose conditioning file is missing waits and queues nothing", async () => {
  await rm(join(shotDir(), "storyboards", "opening-01.png"));
  const result = await generation.generateVideos(projectId, { shots: [ids.shot], workflow: "happywan", allow_unknown_cost: true }, db);
  expect(result.items[0]).toMatchObject({ status: "waiting" });
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
});

test("a still can edit a real photograph the agent saved into the project", async () => {
  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  await writeFile(join(root, "unassigned", "images", "banknote-scan.jpg"), "jpeg-bytes");
  await expect(
    generation.generateImages(
      projectId,
      { targets: ["unassigned"], prompt: "Worn note", references: ["unassigned/images/missing.jpg"] },
      db,
    ),
  ).rejects.toThrow(/missing\.jpg is not one/);
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });

  const result = await generation.generateImages(
    projectId,
    {
      targets: ["unassigned"],
      prompt: "The banknote from <image1>, folded and worn.",
      references: ["unassigned/images/banknote-scan.jpg"],
    },
    db,
  );
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.reference_images).toEqual([`/project-media/${projectId}/unassigned/images/banknote-scan.jpg`]);
});

test("a character sheet drawn from a photo keeps the drafted layout and names the photo", async () => {
  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  await writeFile(join(root, "unassigned", "images", "hero-photo.jpg"), "jpeg-bytes");
  const result = await generation.generateImages(
    projectId,
    { targets: ["Hero"], references: ["unassigned/images/hero-photo.jpg"], allow_unknown_cost: true },
    db,
  );
  expect(result.items[0].prompt).toContain("Left half: one tight front-view head close-up");
  expect(result.items[0].prompt).toContain("the person in <image1>:");
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.prompt).toBe(result.items[0].prompt);
  expect(params.reference_images).toEqual([`/project-media/${projectId}/unassigned/images/hero-photo.jpg`]);
});

test("a first line in a voice on FAL costs an unknown amount (its clone is unpriced), so it needs consent; once cloned, lines are priced", async () => {
  await expect(generation.generateSpeech(projectId, { shots: [ids.talk], max_usd: 1 }, db)).rejects.toThrow(/allow_unknown_cost/);
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  const first = await generation.generateSpeech(projectId, { shots: [ids.talk], allow_unknown_cost: true }, db);
  expect(first.items[0].estimate_usd).toBeNull();
  const done = await runJob(first.items[0].job_ids![0]);
  expect(done.cost_usd).toBeNull();
  expect((fal as any).cloneVoiceWithFal).toHaveBeenCalledOnce();

  await writeFile(
    join(root, "scenes", "01-start", "shots", "02-talk", "shot.json"),
    JSON.stringify({
      id: ids.talk,
      duration_s: 5,
      action: "Hero speaks.",
      dialogue: [{ speaker: "Hero", language: "English", text: "And then we rest." }],
    }),
  );
  const again = await generation.generateSpeech(projectId, { shots: [ids.talk], max_usd: 1 }, db);
  expect(again.items[0].estimate_usd).toBeGreaterThan(0);
  expect((await runJob(again.items[0].job_ids![0])).cost_usd).toBeGreaterThan(0);
  expect((fal as any).cloneVoiceWithFal).toHaveBeenCalledOnce();
});

test("two lines in the same new FAL voice running at once pay for one clone", async () => {
  const first = await generation.generateSpeech(projectId, { shots: [ids.talk], allow_unknown_cost: true }, db);
  const second = await generation.generateSpeech(projectId, { shots: [ids.talk], allow_unknown_cost: true, queue_behind: true }, db);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked((fal as any).cloneVoiceWithFal).mockImplementation(async () => {
    await gate;
    return "https://fal.media/speaker.safetensors";
  });
  const running = Promise.all([runJob(first.items[0].job_ids![0]), runJob(second.items[0].job_ids![0])]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  const [a, b] = await running;
  expect([a.status, b.status]).toEqual(["done", "done"]);
  expect((fal as any).cloneVoiceWithFal).toHaveBeenCalledOnce();
});

test("speech lands in the shot audio folder in the speaker voice", async () => {
  const result = await generation.generateSpeech(projectId, { shots: [ids.talk], allow_unknown_cost: true }, db);
  expect(result.items[0]).toMatchObject({ status: "queued", prompt: "We must press on." });
  const done = await runJob(result.items[0].job_ids![0]);
  expect(done.output_path).toBe("scenes/01-start/shots/02-talk/audio/speech-01.mp3");
  // FAL clones the stock sample once, then speaks from the cached embedding with the passage as transcript.
  expect((fal as any).cloneVoiceWithFal).toHaveBeenCalledWith(
    expect.objectContaining({ samplePath: expect.stringMatching(/en-m-hero\.mp3$/) }),
  );
  expect((fal as any).generateSpeechWithFal).toHaveBeenCalledWith(
    expect.objectContaining({
      text: "We must press on.",
      embeddingPath: expect.stringMatching(/\.safetensors$/),
      transcript: expect.stringContaining("the river froze"),
    }),
  );
});

test("generate_voice accepts name, sex, age, and records metadata in the voice job params", async () => {
  const result = await generation.generateVoice(
    projectId,
    {
      name: "Old Ferryman",
      description: "A hoarse old voice, slow and weary",
      sex: "male",
      age: "60+",
      language: "English",
    },
    db,
  );
  expect(result.items[0]).toMatchObject({ status: "queued", prompt: "A hoarse old voice, slow and weary" });
  const jobId = result.items[0].job_ids![0];
  const params = JSON.parse(jobRow(jobId).params_json);
  expect(params).toMatchObject({
    voice_name: "Old Ferryman",
    voice_sex: "male",
    voice_age: "60+",
    language_code: "English",
  });
  // The prompt is sent byte-for-byte; sex and age are labels, never prose.
  expect(params.voice_design).toBe("A hoarse old voice, slow and weary");
  expect(JSON.stringify(params)).not.toMatch(/elderly|Male,/);
});

test("generate_voice reads the given text as its transcript, and designs count candidates", async () => {
  const line = "I've rowed this river forty years.";
  const result = await generation.generateVoice(
    projectId,
    { description: "A hoarse old voice", language: "English", text: line, count: 3 },
    db,
  );
  const jobIds = result.items[0].job_ids!;
  expect(jobIds).toHaveLength(3);
  const params = jobIds.map((id) => JSON.parse(jobRow(id).params_json));
  for (const p of params) expect(p.text).toBe(line);
  const { estimateFalTtsCost } = await import("../src/providers/fal-cost");
  expect(result.estimate_usd).toBeCloseTo(3 * estimateFalTtsCost(line.length).totalUsd!);

  const done = await runJob(jobIds[0]);
  const { projectVoices } = await import("../src/server/voices/project");
  const { scanProject } = await import("../src/server/project-fs/scan");
  const voice = projectVoices(await scanProject(root)).find((v) => v.path === done.output_path)!;
  expect(voice.transcript).toBe(line);

  // Renaming touches only the labels: the sample and transcript a character names stay as they were.
  const { labelVoice } = await import("../src/server/ops/lib/selections");
  await labelVoice(projectId, voice.path, { name: "Old Ferryman", age: "60+" }, db);
  let relabeled = projectVoices(await scanProject(root)).find((v) => v.path === voice.path)!;
  expect(relabeled).toMatchObject({ name: "Old Ferryman", age: "60+", transcript: line, description: "A hoarse old voice" });
  await labelVoice(projectId, voice.path, { age: null }, db);
  relabeled = projectVoices(await scanProject(root)).find((v) => v.path === voice.path)!;
  expect(relabeled).toMatchObject({ name: "Old Ferryman", age: null });
  await expect(labelVoice(projectId, "voices/missing.mp3", { name: "x" }, db)).rejects.toThrow(/list_voices/);
});

test("an opening storyboard needs the cast still, then draws from it", async () => {
  const refused = await generation.generateStoryboards(
    projectId,
    { shots: [ids.shot], slot: "opening", rerender: true, allow_unknown_cost: true },
    db,
  );
  expect(refused.items[0]).toMatchObject({ status: "waiting" });
  expect(refused.items[0].reason).toMatch(/Hero/);

  await writeFile(join(root, "characters", "hero", "images", "sheet-01.png"), "hero-sheet");
  const queued = await generation.generateStoryboards(
    projectId,
    { shots: [ids.shot], slot: "opening", rerender: true, allow_unknown_cost: true },
    db,
  );
  expect(queued.items[0].status).toBe("queued");
  const params = JSON.parse(jobRow(queued.items[0].job_ids![0]).params_json);
  expect(params.reference_images).toEqual([`/project-media/${projectId}/characters/hero/images/sheet-01.png`]);
  const done = await runJob(queued.items[0].job_ids![0]);
  expect(done.output_path).toBe("scenes/01-start/shots/01-intro/storyboards/opening-02.png");
});

test("wait_for_jobs reports landed output from the local queue without touching a provider", async () => {
  const result = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true }, db);
  const jobId = result.items[0].job_ids![0];
  await runJob(jobId);
  vi.clearAllMocks();
  const waited = await generation.waitForJobs(projectId, [jobId], 1, db);
  expect(waited).toMatchObject({
    complete: true,
    jobs: [{ id: jobId, status: "done", output_path: "characters/hero/images/sheet-01.png" }],
  });
  for (const fn of Object.values(fal)) if (vi.isMockFunction(fn)) expect(fn).not.toHaveBeenCalled();
});

test("a project budget refuses the whole second batch and accounts for queued commitments", async () => {
  const { setBudget, getBudget } = await import("../src/server/queue/budget");
  const estimate = await generation.estimateWork(projectId, { images: ["Hero"] }, db);
  setBudget(db, projectId, estimate.estimate_usd! * 1.5);
  await generation.generateImages(projectId, { targets: ["Hero"] }, db);
  expect(getBudget(db, projectId).committed_usd).toBeGreaterThan(0);
  const before = db.prepare("SELECT COUNT(*) AS n FROM jobs").get();
  await expect(generation.generateImages(projectId, { targets: ["House", "unassigned"], prompt: "House" }, db)).rejects.toThrow(
    "Nothing was queued",
  );
  expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual(before);
  const { enqueueAssetImage } = await import("../src/server/queue/intake");
  expect(() =>
    enqueueAssetImage({ projectId, prompt: "House", aspectRatio: "16:9", imageQuality: "1080p", count: 4, notify: false, db }),
  ).toThrow("Nothing was queued");
  expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual(before);
});

test("budget updates preserve measured spend and refuse known cost past the cap", async () => {
  const { setBudget, getBudget, checkBudget } = await import("../src/server/queue/budget");
  setBudget(db, projectId, 1);
  const queued = await generation.generateImages(projectId, { targets: ["Hero"] }, db);
  await runJob(queued.items[0].job_ids![0]);
  const spent = getBudget(db, projectId).spent_usd;
  expect(spent).toBeGreaterThan(0);
  setBudget(db, projectId, 0.01);
  expect(getBudget(db, projectId).spent_usd).toBe(spent);
  expect(() => checkBudget(db, projectId, 1)).toThrow("Nothing was queued");
  setBudget(db, projectId, null);
  expect(getBudget(db, projectId).budget_usd).toBeNull();
});

test("a budget never blocks app work whose cost is unknown; it is reported, and known spend still counts", async () => {
  const { setBudget, getBudget } = await import("../src/server/queue/budget");
  const { enqueueAssetImage } = await import("../src/server/queue/intake");
  setBudget(db, projectId, 1);
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    "INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')",
  ).run();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)").run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  // The app has no allow_unknown_cost; a click is the consent. This used to throw once a budget existed.
  const { jobIds } = enqueueAssetImage({
    projectId,
    prompt: "House",
    aspectRatio: "16:9",
    imageQuality: "1080p",
    count: 1,
    notify: false,
    db,
  });
  db.prepare("UPDATE jobs SET status = 'done', started_at = 'now' WHERE id = ?").run(jobIds[0]);
  expect(getBudget(db, projectId)).toMatchObject({ spent_usd: null, known_spent_usd: 0, unknown_jobs: 1 });
  // Modal boot time recorded for the project belongs to no job but is its spend.
  db.prepare(
    "INSERT INTO activity_events (at, level, source, message, cost_json, project_id) VALUES (?, 'info', 'cost', 'boot', ?, ?)",
  ).run(new Date().toISOString(), JSON.stringify({ system: "modal", kind: "boot", status: "done", usd: 0.25 }), projectId);
  expect(getBudget(db, projectId).known_spent_usd).toBeCloseTo(0.25);
  // Unknown spend does not stop Local or FAL work either.
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)").run(
    JSON.stringify({ connection_id: "fal-default" }),
  );
  expect((await generation.generateImages(projectId, { targets: ["Hero"] }, db)).items[0].status).toBe("queued");
});

test("draft/final estimates match submitted controls, preserve prompts and seeds, and do not pin", async () => {
  const draft = await generation.estimateWork(projectId, { videos: [ids.shot], workflow: "happywan", quality: "draft" }, db);
  const final = await generation.estimateWork(projectId, { videos: [ids.shot], workflow: "happywan", quality: "final" }, db);
  const small = await generation.estimateWork(projectId, { videos: [ids.shot], workflow: "happywan", video_quality: "480p" }, db);
  // A video's final is H3's largest native canvas, as its draft is.
  expect(final.estimate_usd).toBe(draft.estimate_usd);
  expect(small.estimate_usd!).toBeLessThan(draft.estimate_usd!);
  const result = await generation.generateVideos(
    projectId,
    { shots: [ids.shot], workflow: "happywan", prompt: "  Exact prompt\n", quality: "draft", seed: 42 },
    db,
  );
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params).toMatchObject({ render_preset: "draft", quality: "768p", resolution: "720p" });
  // HappyWan takes no seed, so none is recorded as the take's.
  expect(params.seed).toBeNull();
  expect(params.prompt_json.text).toBe("  Exact prompt\n");
  expect(params.cost.estimated_usd).toBeCloseTo(draft.estimate_usd!);
  expect(JSON.parse(await readFile(join(shotDir(), "shot.json"), "utf8")).pinned_take).toBeUndefined();
});

test("estimate prices one named shot on the provider asked, and refuses a shot that is not there", async () => {
  const { projectOp } = await import("./helpers/api");
  const named = await projectOp(projectId, "estimate", { shot: ids.shot, provider: "fal", workflow: "happywan" });
  const listed = await generation.estimateWork(projectId, { videos: [ids.shot], provider: "fal", workflow: "happywan" }, db);
  expect(named.result).toMatchObject({ provider: "fal", estimate_usd: listed.estimate_usd, items: [{ kind: "video", target: ids.shot }] });
  expect(listed.estimate_usd).toBeGreaterThan(0);
  const missing = await projectOp(projectId, "estimate", { shot: "no-such-shot", provider: "fal", workflow: "happywan" });
  expect(missing.status).toBe(404);
});

test("a complete film session over the API selects, budgets, drafts, waits, pins and previews", async () => {
  const { projectOp, studioOp } = await import("./helpers/api");
  const { probeVideoAsync } = await import("../src/server/media/probe");
  const studio = new Set(["set_provider"]);
  async function call(name: string, args: Record<string, unknown>) {
    const { project, ...input } = args as { project?: string };
    const reply = studio.has(name) ? await studioOp(name, input) : await projectOp(project!, name, input);
    expect(reply.ok, JSON.stringify(reply.error)).toBe(true);
    expect(reply.status).toBe(200);
    return reply.result;
  }
  expect(await call("set_provider", { provider: "fal" })).toMatchObject({ provider: "fal", status: "available" });
  expect(await call("set_budget", { project: projectId, max_usd: 1 })).toMatchObject({ budget_usd: 1, committed_usd: 0 });
  // Real playable output, with provider transport mocked: no paid call or user project is touched.
  vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url, destination) => {
    await promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x180:r=24",
      "-t",
      "1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      destination,
    ]);
  });
  const draft = await call("generate_videos", { project: projectId, shots: [ids.shot], workflow: "happywan", quality: "draft", seed: 92 });
  const jobId = draft.items[0].job_ids[0];
  expect((await call("get_budget", { project: projectId })).committed_usd).toBeGreaterThan(0);
  const wait = call("wait_for_jobs", { project: projectId, job_ids: [jobId], timeout_s: generation.WAIT_MAX_SECONDS, mode: "all" });
  const done = await runJob(jobId);
  expect((await wait).jobs[0]).toMatchObject({ id: jobId, status: "done" });
  const sidecar = JSON.parse(await readFile(join(root, done.output_path.replace(/\.mp4$/, ".json")), "utf8"));
  expect(sidecar.settings.render_preset).toBe("draft");
  expect(await call("pin_take", { project: projectId, shot_id: "01-start/01-intro", take_id: sidecar.id })).toMatchObject({
    take_id: sidecar.id,
  });
  // pin_take names a take as update_item does: take, by file name too.
  expect(await call("pin_take", { project: projectId, shot_id: "01-start/01-intro", take: "take-01" })).toMatchObject({
    take_id: sidecar.id,
  });
  expect((await projectOp(projectId, "pin_take", { shot_id: "01-start/01-intro", take: "take-09" })).error?.message).toMatch(
    /take-09 is not a take of this shot/,
  );
  expect((await projectOp(projectId, "wait_for_jobs", { job_ids: [jobId], timeout_s: 1, timeout_seconds: 2 })).error?.message).toMatch(
    /not both/,
  );
  const preview = await call("preview_scene", { project: projectId, scene_id: ids.scene });
  expect(preview).toMatchObject({ disposable: true });
  expect(preview.missing).toContainEqual({ shot_id: ids.talk, take: true, speech: true });
  expect(await probeVideoAsync(join(root, preview.path))).toMatchObject({ width: 640, height: 360, has_audio: true });
  const takes = await call("list_media", { project: projectId, owner: ids.shot, kind: "video" });
  expect(takes.media).toEqual([
    expect.objectContaining({ id: sidecar.id, path: done.output_path, role: "take", selected: true, owner_kind: "shot" }),
  ]);
  const sheet = await call("contact_sheet", { project: projectId, video_path: done.output_path, frame_count: 2 });
  // The sheet is a file the agent opens, not bytes in the answer.
  expect(sheet).not.toHaveProperty("data");
  expect(sheet.path).toMatch(/^\.valryn\/previews\/[^/]+\/take-01-sheet\.jpg$/);
  expect(sheet.absolute_path).toBe(join(root, sheet.path));
  expect((await sharp(join(root, sheet.path)).metadata()).format).toBe("jpeg");
  // Stills side by side, one cell each; a video named as a still is refused.
  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  for (const name of ["board-1.png", "board-2.png"])
    await sharp({ create: { width: 160, height: 90, channels: 3, background: "#336699" } })
      .png()
      .toFile(join(root, "unassigned", "images", name));
  const boards = await call("contact_sheet", {
    project: projectId,
    images: ["unassigned/images/board-1.png", "unassigned/images/board-2.png"],
  });
  expect(boards.cells.map((cell: { path: string }) => cell.path)).toEqual([
    "unassigned/images/board-1.png",
    "unassigned/images/board-2.png",
  ]);
  expect(boards.path).toMatch(/images-[0-9a-f]{8}-sheet\.jpg$/);
  expect((await projectOp(projectId, "contact_sheet", { images: [done.output_path] })).error?.message).toMatch(/is not a still image/);
  const budget = await call("get_budget", { project: projectId });
  expect(budget.committed_usd).toBe(0);
  expect(budget.spent_usd).toBeGreaterThan(0);
  expect(vi.mocked(fal.generateVideoWithFalWorkflow)).toHaveBeenCalledTimes(1);
}, 30_000);

test("explicit storyboard references and independent closing source preserve seed and reject outsiders and over-cap input", async () => {
  const image = "scenes/01-start/shots/01-intro/storyboards/opening-01.png";
  const result = await generation.generateStoryboards(
    projectId,
    {
      shots: [ids.shot],
      slot: "closing",
      from: "none",
      references: [image],
      seed: 123,
      prompt: "  Exact closing\n",
      allow_unknown_cost: true,
    },
    db,
  );
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.seed).toBe(123);
  expect(params.prompt).toBe("  Exact closing\n");
  expect(params.reference_images).toEqual([`/project-media/${projectId}/${image}`]);
  await writeFile(join(shotDir(), "storyboards", "opening-01.png"), "changed bytes");
  vi.clearAllMocks();
  await runJob(result.items[0].job_ids![0]);
  expect(jobRow(result.items[0].job_ids![0]).status).toBe("failed");
  expect(fal.generateImageWithFal).not.toHaveBeenCalled();
  await expect(
    generation.generateStoryboards(
      projectId,
      {
        shots: [ids.talk],
        slot: "opening",
        references: Array(17).fill(image),
        prompt: "x",
        allow_unknown_cost: true,
      },
      db,
    ),
  ).rejects.toThrow("maximum");
  await expect(
    generation.generateStoryboards(
      projectId,
      {
        shots: [ids.talk],
        slot: "opening",
        references: ["foreign.png"],
        prompt: "x",
      },
      db,
    ),
  ).rejects.toThrow("not found");
  // A folder is not a reference, and the refusal says what is.
  await expect(
    generation.generateStoryboards(
      projectId,
      {
        shots: [ids.talk],
        slot: "opening",
        references: ["scenes/01-start/shots/01-intro/storyboards"],
        prompt: "x",
      },
      db,
    ),
  ).rejects.toThrow("A folder is not a reference");

  // An asset name means its favorite still, as in conditioning; another shot's storyboard works by path.
  await expect(
    generation.generateStoryboards(
      projectId,
      {
        shots: [ids.talk],
        slot: "opening",
        references: ["Hero"],
        prompt: "x",
        allow_unknown_cost: true,
      },
      db,
    ),
  ).rejects.toThrow("no favorite still");
  await writeFile(join(root, "characters", "hero", "images", "sheet-01.png"), "hero-sheet");
  const named = await generation.generateStoryboards(
    projectId,
    {
      shots: [ids.talk],
      slot: "opening",
      references: ["Hero", image],
      prompt: "x",
      rerender: true,
      allow_unknown_cost: true,
    },
    db,
  );
  expect(JSON.parse(jobRow(named.items[0].job_ids![0]).params_json).reference_images).toEqual([
    `/project-media/${projectId}/characters/hero/images/sheet-01.png`,
    `/project-media/${projectId}/${image}`,
  ]);
});

test("storyboards are 1080p whatever the project image quality, unless a call asks for 2K", async () => {
  const project = join(root, "valryn.json");
  await writeFile(project, JSON.stringify({ ...JSON.parse(await readFile(project, "utf8")), image_quality: "2K", video_quality: "480p" }));
  const talk = join(root, "scenes", "01-start", "shots", "02-talk", "shot.json");
  await writeFile(
    talk,
    JSON.stringify({
      ...JSON.parse(await readFile(talk, "utf8")),
      storyboard_plan: { first: "Hero talks.", last: null, continues_previous: false },
    }),
  );
  const params = (result: { items: Array<{ job_ids?: string[] }> }) => JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  const plain = params(
    await generation.generateStoryboards(projectId, { shots: [ids.talk], slot: "opening", allow_unknown_cost: true }, db),
  );
  expect(plain).toMatchObject({ width: 1920, height: 1088, quality: "1080p" });
  const close = params(
    await generation.generateStoryboards(
      projectId,
      { shots: [ids.shot], slot: "closing", from: "none", resolution: "2K", prompt: "x", allow_unknown_cost: true },
      db,
    ),
  );
  expect(close).toMatchObject({ width: 2560, height: 1440, quality: "2K" });
});

test("one storyboard call sends each shot its own prompt, byte-for-byte, and refuses prompts for shots it does not list", async () => {
  const sent = (result: { items: Array<{ job_ids?: string[] }> }, index: number) =>
    JSON.parse(jobRow(result.items[index].job_ids![0]).params_json).prompt;
  const result = await generation.generateStoryboards(
    projectId,
    {
      shots: [ids.shot, ids.talk],
      slot: "closing",
      from: "none",
      prompts: { [ids.shot]: " Door shuts.\n", [ids.talk]: "Hero turns away." },
      allow_unknown_cost: true,
    },
    db,
  );
  expect([sent(result, 0), sent(result, 1)]).toEqual([" Door shuts.\n", "Hero turns away."]);
  await expect(
    generation.generateStoryboards(
      projectId,
      {
        shots: [ids.shot],
        slot: "opening",
        prompts: { [ids.talk]: "x" },
        allow_unknown_cost: true,
      },
      db,
    ),
  ).rejects.toThrow("which shots does not list");
  await expect(
    generation.generateStoryboards(
      projectId,
      {
        shots: [ids.shot],
        slot: "opening",
        prompt: "x",
        prompts: { [ids.shot]: "y" },
        allow_unknown_cost: true,
      },
      db,
    ),
  ).rejects.toThrow("not both");
});

test("an extra storyboard reference may be named relative to its shot folder", async () => {
  const talk = join(root, "scenes", "01-start", "shots", "02-talk");
  await mkdir(join(talk, "storyboards"), { recursive: true });
  await writeFile(join(talk, "storyboards", "ref.png"), "talk-ref");
  const result = await generation.generateStoryboards(
    projectId,
    {
      shots: [ids.talk],
      slot: "opening",
      extra_reference: "storyboards/ref.png",
      prompt: "x",
      allow_unknown_cost: true,
    },
    db,
  );
  expect(JSON.parse(jobRow(result.items[0].job_ids![0]).params_json).reference_images).toEqual([
    `/project-media/${projectId}/scenes/01-start/shots/02-talk/storyboards/ref.png`,
  ]);
  await expect(
    generation.generateStoryboards(
      projectId,
      {
        shots: [ids.shot],
        slot: "opening",
        rerender: true,
        extra_reference: "storyboards/ref.png",
        prompt: "x",
        allow_unknown_cost: true,
      },
      db,
    ),
  ).rejects.toThrow("not found");
});

test("storyboard reference choices keep the drafted prompt and the closing start frame", async () => {
  await writeFile(join(root, "characters", "hero", "images", "sheet-01.png"), "hero-sheet");
  await mkdir(join(root, "locations", "house", "images"), { recursive: true });
  await writeFile(join(root, "locations", "house", "images", "extra.png"), "house-extra");
  const start = `/project-media/${projectId}/scenes/01-start/shots/01-intro/storyboards/opening-01.png`;
  const hero = `/project-media/${projectId}/characters/hero/images/sheet-01.png`;
  const house = `/project-media/${projectId}/locations/house/images/extra.png`;

  // An extra still is appended; the cast's roles still reach the drafted prompt.
  const opening = await generation.generateStoryboards(
    projectId,
    {
      shots: [ids.shot],
      slot: "opening",
      rerender: true,
      extra_reference: "locations/house/images/extra.png",
      allow_unknown_cost: true,
    },
    db,
  );
  const openingParams = JSON.parse(jobRow(opening.items[0].job_ids![0]).params_json);
  expect(openingParams.reference_images).toEqual([hero, house]);
  expect(openingParams.prompt).toContain("the character Hero");
  expect(openingParams.prompt).toContain("the location House");

  // A closing frame drawn from the start frame (the default) keeps it first, whatever else is chosen.
  const shot = JSON.parse(await readFile(join(shotDir(), "shot.json"), "utf8"));
  shot.storyboard_plan.last = "Hero steps through.";
  await writeFile(join(shotDir(), "shot.json"), JSON.stringify(shot));
  const closing = await generation.generateStoryboards(
    projectId,
    {
      shots: [ids.shot],
      slot: "closing",
      references: ["characters/hero/images/sheet-01.png"],
      allow_unknown_cost: true,
    },
    db,
  );
  const closingParams = JSON.parse(jobRow(closing.items[0].job_ids![0]).params_json);
  expect(closingParams.reference_images).toEqual([start, hero]);
  expect(closingParams.prompt).toContain("moments later");
});

test("one long SQLite wait resolves a job at 120 seconds", async () => {
  const result = await generation.generateImages(projectId, { targets: ["Hero"] }, db);
  const jobId = result.items[0].job_ids![0];
  vi.useFakeTimers();
  try {
    const wait = generation.waitForJobs(projectId, [jobId], generation.WAIT_MAX_SECONDS, db);
    await vi.advanceTimersByTimeAsync(1_000);
    db.prepare("UPDATE jobs SET status = 'running', progress = 0.5 WHERE id = ?").run(jobId);
    setTimeout(() => db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(jobId), 120_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await wait).toMatchObject({ complete: true, mode: "all", finished: 1, jobs: [{ id: jobId, status: "done" }] });
    await expect(generation.waitForJobs(projectId, ["foreign"], 30, db)).rejects.toThrow("not found");
  } finally {
    vi.useRealTimers();
  }
});

test("a wait returns as soon as the queue reports its job finished, not at the next read", async () => {
  const jobId = (await generation.generateImages(projectId, { targets: ["Hero"] }, db)).items[0].job_ids![0];
  const subscribed = vi.spyOn(getQueueWorker(), "subscribe");
  const wait = generation.waitForJobs(projectId, [jobId], 30, db);
  // The wait has read SQLite once and is listening for the queue; its next read is a second away.
  await vi.waitFor(() => expect(subscribed).toHaveBeenCalled(), { interval: 5 });
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(jobId);
  getQueueWorker().notify({ jobId, status: "done" });
  const early = await Promise.race([wait, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 300))]);
  expect(early).toMatchObject({ complete: true, jobs: [{ id: jobId, status: "done" }] });
});

test("a wait whose request is dropped ends at once, not at its next read", async () => {
  const jobId = (await generation.generateImages(projectId, { targets: ["Hero"] }, db)).items[0].job_ids![0];
  const subscribed = vi.spyOn(getQueueWorker(), "subscribe");
  const controller = new AbortController();
  const wait = generation.waitForJobs(projectId, [jobId], 30, db, { signal: controller.signal });
  await vi.waitFor(() => expect(subscribed).toHaveBeenCalled(), { interval: 5 });
  controller.abort();
  const early = await Promise.race([
    wait.then(
      () => "returned",
      (error: Error) => error.message,
    ),
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 300)),
  ]);
  expect(early).toBe("Wait canceled.");
});

test("wait_for_jobs waits for every job by default; mode any returns at the first", async () => {
  const first = (await generation.generateImages(projectId, { targets: ["Hero"] }, db)).items[0].job_ids![0];
  const second = (await generation.generateImages(projectId, { targets: ["House"] }, db)).items[0].job_ids![0];
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(first);
  expect(await generation.waitForJobs(projectId, [first, second], 1, db)).toMatchObject({ complete: false, finished: 1, total: 2 });
  expect(await generation.waitForJobs(projectId, [first, second], 1, db, { mode: "any" })).toMatchObject({ complete: true, finished: 1 });

  // A batch estimates what is left from its own finished jobs: one queued job at their mean.
  expect(await generation.waitForJobs(projectId, [first, second], 1, db)).toMatchObject({ remaining_eta_seconds: null });
  db.prepare("UPDATE jobs SET started_at = '2026-10-02T00:00:00Z', finished_at = '2026-10-02T00:01:40Z' WHERE id = ?").run(first);
  expect(await generation.waitForJobs(projectId, [first, second], 1, db)).toMatchObject({
    queued: 1,
    running: 0,
    remaining_eta_seconds: 100,
    remaining_eta_basis: "estimated",
  });
  // A queued take is estimated from finished takes, not from quick stills.
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at, started_at, finished_at)
    VALUES ('take-done', ?, 'video_generate', 'done', '{}', '2020', '2026-10-02T00:00:00Z', '2026-10-02T00:10:00Z'),
           ('take-queued', ?, 'video_generate', 'queued', '{}', '2020', NULL, NULL)`,
  ).run(projectId, projectId);
  expect(await generation.waitForJobs(projectId, [first, second, "take-done", "take-queued"], 1, db)).toMatchObject({
    queued: 2,
    remaining_eta_seconds: 100 + 600,
  });
});

test("pinning through the op and direct owner edits agree with what the app shows", async () => {
  const { pinTake } = await import("../src/server/ops/lib/selections");
  const { scanProject, currentTake } = await import("../src/server/project-fs/scan");
  const { getShot } = await import("../src/server/project/shots");
  const { closeProjectWatcher } = await import("../src/server/project-fs/watch");
  await mkdir(join(shotDir(), "takes"), { recursive: true });
  for (const n of [1, 2]) {
    await writeFile(join(shotDir(), "takes", `take-0${n}.mp4`), "fake take");
    await writeFile(
      join(shotDir(), "takes", `take-0${n}.json`),
      JSON.stringify({
        id: `00000000-0000-4000-8000-00000000000${n}`,
        kind: "video",
        role: "take",
        created_at: `2026-09-26T00:00:0${n}Z`,
        origin: "valryn",
      }),
    );
  }
  const notify = vi.spyOn(getQueueWorker(), "notify");
  // Outside tests the folder is watched, and a change to it refreshes open workspaces.
  vi.stubEnv("VITEST", "");
  try {
    await pinTake(projectId, ids.shot, "00000000-0000-4000-8000-000000000001", db);
    await vi.waitFor(
      () => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ projectId, type: "project-changed", status: "synced" })),
      { timeout: 5000 },
    );
  } finally {
    vi.unstubAllEnvs();
    closeProjectWatcher(projectId);
  }
  const agrees = async (id: string) => {
    const scan = await scanProject(root);
    expect(currentTake(scan.scenes[0].shots[0])?.sidecar?.id).toBe(id);
    expect(getShot(ids.shot, db)?.current_take?.id).toBe(id);
  };
  await agrees("00000000-0000-4000-8000-000000000001");
  const owner = JSON.parse(await readFile(join(shotDir(), "shot.json"), "utf8"));
  owner.pinned_take = "takes/take-02.mp4";
  await writeFile(join(shotDir(), "shot.json"), JSON.stringify(owner));
  await agrees("00000000-0000-4000-8000-000000000002");
  await expect(pinTake(projectId, ids.talk, "00000000-0000-4000-8000-000000000001", db)).rejects.toThrow("is not a take of this shot");
});

test("audio in a scene folder without a music or SFX role lists as other audio, never as speech", async () => {
  const { listProjectAudio } = await import("../src/server/project/media-library");
  const audio = join(root, "scenes", "01-start", "audio");
  await mkdir(audio, { recursive: true });
  const id = "00000000-0000-4000-8000-0000000000b1";
  await writeFile(join(audio, "room-tone.wav"), "fake audio");
  await writeFile(
    join(audio, "room-tone.json"),
    JSON.stringify({ id, kind: "audio", role: "extract", created_at: "2026-09-26T00:00:01Z", origin: "imported" }),
  );
  const row = listProjectAudio(projectId, "all", db).find((item) => item.id === id)!;
  expect(row).toMatchObject({ scene_id: ids.scene, prompt_mode: null });
  expect(row.name).toMatch(/Audio$/);
  expect(listProjectAudio(projectId, "all", db, { audioKind: "speech" })).toEqual([]);
});

test("Modal completion records the same measured cost on the job, sidecar and activity ledger", async () => {
  const { setRememberedProvider } = await import("../src/server/providers/routing");
  const { costOf } = await import("../src/server/cost");
  db.prepare(
    "INSERT INTO backends (id, name, kind, url, last_status, last_seen_at) VALUES ('modal-test', 'Modal', 'modal', 'https://workspace--valryn-studio-proxy.modal.run', 'connected', ?)",
  ).run(new Date().toISOString());
  setRememberedProvider("modal-test", db);
  const queued = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true }, db);
  const jobId = queued.items[0].job_ids![0];
  vi.spyOn(worker, "getModalJobClient").mockReturnValue({
    submit: vi.fn().mockResolvedValue("call-test"),
    status: vi.fn().mockResolvedValue({
      status: "completed",
      attempt: 2,
      gpu_attempts: [
        { attempt: 1, gpu_seconds: 20, complete: true },
        { attempt: 2, gpu_seconds: 30, complete: true },
      ],
      result: { outputs: { "1": { images: [{ filename: "out.png", subfolder: jobId }] } } },
    }),
    download: vi.fn(async (_folder, _file, dest) => {
      await writeFile(dest, "fake png");
    }),
    release: vi.fn().mockResolvedValue({}),
  });
  await worker.processJob(jobRow(jobId), db, {}, "modal-test", "modal");
  // Attempts are priced one by one, so the total is costOf(50) up to float summation.
  expect(jobRow(jobId)).toMatchObject({ status: "done", cost_basis: "measured" });
  expect(jobRow(jobId).cost_usd).toBeCloseTo(costOf(50), 10);
  const sidecar = JSON.parse(await readFile(join(root, "characters", "hero", "images", "sheet-01.json"), "utf8"));
  expect(sidecar.cost).toEqual({ usd: jobRow(jobId).cost_usd, basis: "measured" });
  // A wait's top-level `complete` is the only field of that name in its result.
  const waited = await generation.waitForJobs(projectId, [jobId], 1, db);
  expect(waited.jobs[0].gpu_attempts).toEqual([
    { attempt: 1, gpu_seconds: 20, gpu_attempt_complete: true },
    { attempt: 2, gpu_seconds: 30, gpu_attempt_complete: true },
  ]);
  const event = db.prepare("SELECT cost_json FROM activity_events WHERE job_id = ? AND cost_json IS NOT NULL").get(jobId) as {
    cost_json: string;
  };
  expect(JSON.parse(event.cost_json).usd).toBe(jobRow(jobId).cost_usd);
});

test("provider selection leaves queued routing intact, and a refused selection says why", async () => {
  const { projectOp, studioOp } = await import("./helpers/api");
  const generated = await generation.generateImages(projectId, { targets: ["Hero"] }, db);
  const jobId = generated.items[0].job_ids![0];
  const routing = JSON.parse(jobRow(jobId).params_json).routing;
  db.prepare(
    "INSERT INTO backends (id, name, kind, url, last_status, last_seen_at) VALUES ('local-test', 'Local', 'local', 'http://127.0.0.1:8188', 'connected', ?)",
  ).run(new Date().toISOString());
  expect((await studioOp("set_provider", { provider: "local" })).result).toMatchObject({ provider: "local", queued_jobs_unaffected: 1 });
  expect(JSON.parse(jobRow(jobId).params_json).routing).toEqual(routing);
  // An untested connection may be picked, by the app and the agent alike; a failing one may not.
  db.prepare("UPDATE backends SET last_status = 'configured' WHERE kind = 'fal'").run();
  expect((await studioOp("set_provider", { provider: "fal" })).result).toMatchObject({ provider: "fal", status: "not_tested" });
  await studioOp("set_provider", { provider: "local" });
  db.prepare("UPDATE backends SET last_status = 'failed' WHERE kind = 'fal'").run();
  expect(await studioOp("set_provider", { provider: "fal" })).toMatchObject({
    ok: false,
    status: 409,
    error: { data: { provider: "fal", status: "unavailable" } },
  });
  expect((await studioOp("get_studio_status")).result.selected_provider).toBe("local");
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(jobId);
  expect(
    (await projectOp(projectId, "wait_for_jobs", { job_ids: [jobId], timeout_seconds: generation.WAIT_MAX_SECONDS })).result,
  ).toMatchObject({ complete: true });
});

test("a local connection missing the weights a job names refuses the call and queues nothing", async () => {
  const { studioOp, projectOp } = await import("./helpers/api");
  const models = await mkdtemp(join(tmpdir(), "valryn-gen-models-"));
  roots.push(models);
  db.prepare(
    "INSERT INTO backends (id, name, kind, url, last_status, last_seen_at, models_dir) VALUES ('local-test', 'Local', 'local', 'http://127.0.0.1:8188', 'connected', ?, ?)",
  ).run(new Date().toISOString(), models);
  await studioOp("set_provider", { provider: "local" });
  const refused = await projectOp(projectId, "generate_music", { prompt: "soft piano", duration_s: 5, allow_unknown_cost: true });
  expect(refused).toMatchObject({
    ok: false,
    status: 409,
    error: {
      message: expect.stringMatching(/missing ACE Music Flash weights: checkpoints\/ace_music_v1_flash_int8_convrot\.safetensors/),
      data: { missing_models: [{ backend_id: "local-test" }] },
    },
  });
  expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });
});

test("asset favorites use the owner file and emit the same workspace refresh event", async () => {
  const { setFavorite } = await import("../src/server/ops/lib/selections");
  const generated = await generation.generateImages(projectId, { targets: ["Hero"] }, db);
  await runJob(generated.items[0].job_ids![0]);
  const sidecar = JSON.parse(await readFile(join(root, "characters", "hero", "images", "sheet-01.json"), "utf8"));
  const { closeProjectWatcher } = await import("../src/server/project-fs/watch");
  const notify = vi.spyOn(getQueueWorker(), "notify");
  vi.stubEnv("VITEST", "");
  try {
    await setFavorite(projectId, sidecar.id, true, db);
    expect(JSON.parse(await readFile(join(root, "characters", "hero", "character.json"), "utf8")).favorite).toBe("images/sheet-01.png");
    await vi.waitFor(
      () => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ projectId, type: "project-changed", status: "synced" })),
      { timeout: 5000 },
    );
  } finally {
    vi.unstubAllEnvs();
    closeProjectWatcher(projectId);
  }
  await setFavorite(projectId, sidecar.id, false, db);
  expect(JSON.parse(await readFile(join(root, "characters", "hero", "character.json"), "utf8")).favorite).toBeUndefined();
  await expect(setFavorite(projectId, "foreign", true, db)).rejects.toThrow("in this project");
});

test("delete_media trashes subtitles and zips in exports/ by path, but not the subtitles the cut shows", async () => {
  const { deleteMedia } = await import("../src/server/ops/lib/selections");
  await mkdir(join(root, "exports"), { recursive: true });
  const srt = "1\n00:00:00,000 --> 00:00:01,000\nHi\n";
  await writeFile(join(root, "exports", "subtitles-cut.srt"), srt);
  await writeFile(join(root, "exports", "subtitles-cut-02.srt"), srt);
  await writeFile(join(root, "cut.json"), JSON.stringify({ subtitles: "exports/subtitles-cut-02.srt" }));
  expect(await deleteMedia(projectId, "exports/subtitles-cut.srt", db)).toMatchObject({ deleted: true });
  expect(existsSync(join(root, "exports", "subtitles-cut.srt"))).toBe(false);
  await expect(deleteMedia(projectId, "exports/subtitles-cut-02.srt", db)).rejects.toThrow("set_subtitles");
  expect(existsSync(join(root, "exports", "subtitles-cut-02.srt"))).toBe(true);
});

test("list_media unused offers each film's older exports with their delivery copies and .srt, never the newest", async () => {
  const { listMedia } = await import("../src/server/ops/lib/projects");
  const { deleteMedia, deleteMediaBatch } = await import("../src/server/ops/lib/selections");
  const exports = join(root, "exports");
  await mkdir(exports, { recursive: true });
  const render = async (name: string, at: string, extra: Record<string, unknown> = {}) => {
    await writeFile(join(exports, `${name}.mp4`), name);
    await writeFile(
      join(exports, `${name}.json`),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "video",
        role: "export",
        origin: "valryn",
        created_at: at,
        resolution: "1280x720",
        ...extra,
      }),
    );
  };
  const srt = "1\n00:00:00,000 --> 00:00:01,000\nHi\n";
  // The whole film twice, each with a delivery copy and the .srt written beside it.
  await render("film-a", "2026-01-01T00:00:00Z");
  await render("film-a-web", "2026-01-01T00:01:00Z", { delivery: { source: "exports/film-a.mp4", preset: "web" } });
  await writeFile(join(exports, "film-a.srt"), srt);
  await render("film-b", "2026-01-03T00:00:00Z");
  await render("film-b-web", "2026-01-03T00:01:00Z", { delivery: { source: "exports/film-b.mp4", preset: "web" } });
  await writeFile(join(exports, "film-b.srt"), srt);
  // One scene twice, newer than the film's newest: a scene export never replaces the film, nor the film a scene.
  await render("scene-1", "2026-01-02T00:00:00Z", { settings: { scene_id: ids.scene } });
  await writeFile(join(exports, "scene-1.srt"), srt);
  await render("scene-2", "2026-01-04T00:00:00Z", { settings: { scene_id: ids.scene } });
  // Another scene's delivery copy whose render is gone stands in for it; an imported file and a soundtrack stay.
  await render("other-web", "2026-01-05T00:00:00Z", {
    settings: { scene_id: crypto.randomUUID() },
    delivery: { source: "exports/gone.mp4", preset: "web" },
  });
  await writeFile(join(exports, "imported.mp4"), "imported");
  await writeFile(join(exports, "film-a-audio.mp3"), "audio");
  await writeFile(
    join(exports, "film-a-audio.json"),
    JSON.stringify({ id: crypto.randomUUID(), kind: "audio", role: "extract", origin: "valryn", created_at: "2025-01-01T00:00:00Z" }),
  );
  // The cut shows the older scene render's .srt, so that file stays.
  await writeFile(join(root, "cut.json"), JSON.stringify({ subtitles: "exports/scene-1.srt" }));

  const offered = (await listMedia(projectId, db, { owner: "exports", unused: true })).media;
  expect(offered.map((row) => [row.path, row.travels_with])).toEqual([
    ["exports/film-a.mp4", ["exports/film-a-web.mp4", "exports/film-a.srt"]],
    ["exports/scene-1.mp4", undefined],
  ]);

  const chosen = offered.map((row) => row.id);
  const preview = await deleteMediaBatch(projectId, chosen, db, { dryRun: true });
  expect(preview).toMatchObject({ dry_run: true, would_delete: 2, refused: 0 });
  expect(preview.results[0]).toMatchObject({ with: ["exports/film-a-web.mp4", "exports/film-a.srt"] });
  expect(existsSync(join(exports, "film-a.mp4"))).toBe(true);

  expect(await deleteMediaBatch(projectId, chosen, db)).toMatchObject({ deleted: 2, refused: 0 });
  for (const gone of ["film-a.mp4", "film-a.json", "film-a-web.mp4", "film-a-web.json", "film-a.srt", "scene-1.mp4", "scene-1.json"])
    expect(existsSync(join(exports, gone))).toBe(false);
  for (const kept of [
    "film-b.mp4",
    "film-b.json",
    "film-b-web.mp4",
    "film-b.srt",
    "scene-1.srt",
    "scene-2.mp4",
    "other-web.mp4",
    "imported.mp4",
    "film-a-audio.mp3",
  ])
    expect(existsSync(join(exports, kept))).toBe(true);
  // The newest render of each film is never offered.
  expect((await listMedia(projectId, db, { owner: "exports", unused: true })).media).toEqual([]);

  // An .srt deleted on its own leaves the film of the same name its sidecar.
  expect(await deleteMedia(projectId, "exports/film-b.srt", db)).toMatchObject({ deleted: true });
  expect(existsSync(join(exports, "film-b.json"))).toBe(true);
});

test("set_favorite marks any other file in its sidecar, and leaves a take to pin_take", async () => {
  const { setFavorite } = await import("../src/server/ops/lib/selections");
  const audio = join(root, "unassigned", "audio");
  await mkdir(audio, { recursive: true });
  await writeFile(join(audio, "speech-01.wav"), "speech");
  await writeFile(
    join(audio, "speech-01.json"),
    JSON.stringify({ id: crypto.randomUUID(), kind: "audio", role: "speech", created_at: "2026-09-01T00:00:00.000Z", origin: "valryn" }),
  );
  await setFavorite(projectId, "unassigned/audio/speech-01.wav", true, db);
  expect(JSON.parse(await readFile(join(audio, "speech-01.json"), "utf8")).favorite).toBe(true);
  await setFavorite(projectId, "unassigned/audio/speech-01.wav", false, db);
  expect(JSON.parse(await readFile(join(audio, "speech-01.json"), "utf8"))).not.toHaveProperty("favorite");
  const takes = join(shotDir(), "takes");
  await mkdir(takes, { recursive: true });
  await writeFile(join(takes, "take-01.mp4"), "take");
  await writeFile(
    join(takes, "take-01.json"),
    JSON.stringify({ id: crypto.randomUUID(), kind: "video", role: "take", created_at: "2026-09-01T00:00:00.000Z", origin: "valryn" }),
  );
  const take = "scenes/01-start/shots/01-intro/takes/take-01.mp4";
  await expect(setFavorite(projectId, take, true, db)).rejects.toThrow("pin_take");
});

test("a running job whose progress stops moving is reported stalled, with no ETA", async () => {
  const ago = new Date(Date.now() - 20 * 60_000).toISOString();
  const insert = db.prepare(
    "INSERT INTO jobs (id, project_id, type, status, params_json, created_at, started_at, progress) VALUES (?, ?, 'video_generate', 'running', '{}', ?, ?, 0.5)",
  );
  insert.run("stuck", projectId, ago, ago);
  insert.run("moving", projectId, ago, ago);
  // The trigger stamps a change of progress, which is what keeps a job from reading as stalled.
  db.prepare("UPDATE jobs SET progress = 0.6 WHERE id = 'moving'").run();
  const { jobs } = await generation.listProjectJobs(projectId, db);
  const view = (id: string) => jobs.find((job: { id: string }) => job.id === id)!;
  expect(view("stuck")).toMatchObject({ stalled: true, eta_seconds: null });
  expect(view("stuck").stalled_for_seconds).toBeGreaterThanOrEqual(generation.STALL_SECONDS);
  expect(view("moving")).not.toHaveProperty("stalled");
  expect(view("moving").eta_seconds).toBeGreaterThan(0);
});

test("cancel_jobs refuses a job of another project", async () => {
  const other = crypto.randomUUID();
  db.prepare(
    "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, 'registration-only', 'Other', 'now')",
  ).run(other);
  db.prepare(
    "INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('foreign', ?, 'image_generate', 'queued', '{}', 'now')",
  ).run(other);
  const result = await generation.cancelJobs(projectId, { job_ids: ["foreign"] }, db);
  expect(result.results[0]).toMatchObject({ canceled: false });
  expect(jobRow("foreign").status).toBe("queued");
  // all: true reaches only this project's open jobs, and queued_only leaves a started one alone.
  const insert = db.prepare(
    "INSERT INTO jobs (id, project_id, type, status, params_json, created_at, started_at) VALUES (?, ?, 'image_generate', ?, '{}', 'now', ?)",
  );
  insert.run("mine-queued", projectId, "queued", null);
  insert.run("mine-running", projectId, "running", "now");
  const queued = await generation.cancelJobs(projectId, { all: true, queuedOnly: true }, db);
  expect(queued.results).toEqual([expect.objectContaining({ id: "mine-queued", canceled: true, was: "queued", started: false })]);
  expect(jobRow("mine-running").status).toBe("running");
  expect(jobRow("foreign").status).toBe("queued");
});

test("cancel_jobs all cancels queued work before running work, so a freed slot is never handed to a job about to be canceled", async () => {
  const insert = db.prepare(
    "INSERT INTO jobs (id, project_id, type, status, params_json, created_at, started_at) VALUES (?, ?, 'image_generate', ?, '{}', ?, ?)",
  );
  insert.run("later-queued", projectId, "queued", "2026-01-02", null);
  insert.run("earlier-running", projectId, "running", "2026-01-01", "2026-01-01");
  const { getQueueWorker } = await import("../src/server/queue/worker");
  const order: string[] = [];
  vi.spyOn(getQueueWorker(), "cancelJob").mockImplementation(async (id: string) => {
    order.push(id);
    return true;
  });
  await generation.cancelJobs(projectId, { all: true }, db);
  expect(order).toEqual(["later-queued", "earlier-running"]);
});

test("a references shot mixes a storyboard, cast stills and an audio file, numbered cast first then files in listed order", async () => {
  await writeFile(join(root, "characters", "hero", "images", "sheet-01.png"), "hero-sheet-bytes");
  await writeFile(
    join(root, "characters", "hero", "character.json"),
    JSON.stringify({
      id: ids.hero,
      name: "Hero",
      description: "A tall woman in a grey coat",
      favorite: "images/sheet-01.png",
    }),
  );
  await mkdir(join(shotDir(), "audio"), { recursive: true });
  await writeFile(join(shotDir(), "audio", "voice-01.wav"), "voice-bytes");
  await writeFile(
    join(shotDir(), "shot.json"),
    JSON.stringify({
      id: ids.shot,
      duration_s: 5,
      action: "Hero opens the door.",
      shot_size: "medium",
      cast: { characters: ["Hero"], locations: [], objects: [] },
      conditioning: { mode: "references", references: ["storyboards/opening-01.png", "Hero", "audio/voice-01.wav"] },
    }),
  );
  vi.mocked(fal.generateVideoWithFalWorkflow).mockResolvedValue("https://fal.media/out.mp4" as any);

  const result = await generation.generateVideos(projectId, { shots: [ids.shot], workflow: "happywan", allow_unknown_cost: true }, db);
  const drafted = result.items[0].prompt!;
  // The guide tells the agent this numbering; the draft is the only place it is observable.
  expect(drafted).toContain("<Subject 1> is the character in <Picture 1>");
  expect(drafted).toContain("<Picture 2> is a reference image");
  expect(drafted).toContain("<Audio 1> is an audio reference.");
  expect(drafted).not.toContain("<Picture 3>");

  const done = await runJob(result.items[0].job_ids![0]);
  expect(done.status).toBe("done");
  expect(fal.generateVideoWithFalWorkflow).toHaveBeenCalledWith(
    expect.objectContaining({
      referenceImagePaths: [join(root, "characters", "hero", "images", "sheet-01.png"), join(shotDir(), "storyboards", "opening-01.png")],
      referenceAudioPaths: [join(shotDir(), "audio", "voice-01.wav")],
    }),
  );
});

test("a cast shot set to render from frames needs no cast still and is priced as the text-to-video render it queues", async () => {
  // Hero has no still: a text-to-video render does not send one, so nothing waits for it.
  const shot = JSON.parse(await readFile(join(shotDir(), "shot.json"), "utf8"));
  delete shot.conditioning;
  shot.generator = "frames";
  await writeFile(join(shotDir(), "shot.json"), JSON.stringify(shot));
  const estimate = await generation.estimateWork(projectId, { videos: [ids.shot], workflow: "happywan" }, db);
  const result = await generation.generateVideos(projectId, { shots: [ids.shot], workflow: "happywan", allow_unknown_cost: true }, db);
  expect(result.items[0]).toMatchObject({ status: "queued" });
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.routing.model_id).toBe("alibaba/happy-wan/text-to-video");
  expect(params.cost.estimated_usd).toBeCloseTo(estimate.estimate_usd!);
});

test("a final-quality take renders at the final frame size, not the project default", async () => {
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({ ...JSON.parse(await readFile(join(root, "valryn.json"), "utf8")), video_quality: "480p" }),
  );
  const onFal = await generation.generateVideos(
    projectId,
    { shots: [ids.shot], workflow: "happywan", quality: "final", allow_unknown_cost: true },
    db,
  );
  expect(JSON.parse(jobRow(onFal.items[0].job_ids![0]).params_json)).toMatchObject({
    render_preset: "final",
    quality: "768p",
    resolution: "720p",
  });
  db.prepare("DELETE FROM jobs").run();
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  const result = await generation.generateVideos(projectId, { shots: [ids.shot], quality: "final", allow_unknown_cost: true }, db);
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params).toMatchObject({ render_preset: "final", quality: "768p", width: 1344, height: 768 });
  // The project's own default is untouched.
  expect(JSON.parse(await readFile(join(root, "valryn.json"), "utf8")).video_quality).toBe("480p");
});

test("a call without turbo renders the project's image_engine and video_engine; turbo false renders full steps; FAL refuses the project's Turbo by name", async () => {
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      ...JSON.parse(await readFile(join(root, "valryn.json"), "utf8")),
      video_engine: "h3-turbo",
      image_engine: "qwen-turbo",
    }),
  );
  // FAL renders no Turbo build: the project's is refused, never dropped.
  await expect(
    generation.generateImages(projectId, { targets: ["unassigned"], prompt: "A pier", allow_unknown_cost: true }, db),
  ).rejects.toThrow(/image_engine in valryn\.json/);
  expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  // A workflow is its own model, so the project's video_engine does not reach it.
  const plugin = await generation.generateVideos(projectId, { shots: [ids.shot], workflow: "happywan", allow_unknown_cost: true }, db);
  expect(plugin.items[0].status).toBe("queued");
  db.prepare("DELETE FROM jobs").run();

  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  const model = (result: Awaited<ReturnType<typeof generation.generateVideos>>) =>
    JSON.parse(jobRow(result.items[0].job_ids![0]).params_json).routing.model_id;
  expect(model(await generation.generateVideos(projectId, { shots: [ids.shot], allow_unknown_cost: true }, db))).toBe(H3_TURBO_MODEL);
  expect(
    model(
      await generation.generateVideos(projectId, { shots: [ids.shot], turbo: false, queue_behind: true, allow_unknown_cost: true }, db),
    ),
  ).toBe(H3_MODEL);
  expect(
    model(await generation.generateImages(projectId, { targets: ["unassigned"], prompt: "A pier", allow_unknown_cost: true }, db)),
  ).toBe(QWEN_STILLS_TURBO_MODEL);
  expect(
    model(
      await generation.generateImages(projectId, { targets: ["unassigned"], prompt: "A pier", turbo: false, allow_unknown_cost: true }, db),
    ),
  ).toBe(QWEN_STILLS_MODEL);
});

test("MiniMax H3 renders 1088p on our own ComfyUI", async () => {
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  const result = await generation.generateVideos(
    projectId,
    { shots: [ids.shot], video_quality: "1088p", seed: 42, allow_unknown_cost: true },
    db,
  );
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params).toMatchObject({ seed: 42, quality: "1088p", width: 1920, height: 1088 });
  const sizes = Object.values(params.promptGraph as Record<string, { inputs?: { width?: number; height?: number } }>)
    .filter((node) => node.inputs?.width)
    .map((node) => [node.inputs!.width, node.inputs!.height]);
  expect(sizes).toEqual([[1920, 1088]]);
});

test("MiniMax H3 refuses 1080p rather than render another size; HappyWan renders it natively", async () => {
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  await expect(
    generation.generateVideos(projectId, { shots: [ids.shot], video_quality: "1080p", allow_unknown_cost: true }, db),
  ).rejects.toThrow(/480p, 768p or 1088p, not 1080p/);
  expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });
  expect((await generation.estimateWork(projectId, { videos: [ids.shot], video_quality: "1080p" }, db)).estimate_usd).toBeNull();

  db.prepare("UPDATE settings SET value = '{\"connection_id\":\"fal-default\"}' WHERE key = 'generation_provider'").run();
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare("UPDATE backends SET is_active = 1 WHERE kind = 'fal'").run();
  const happywan = await generation.generateVideos(
    projectId,
    { shots: [ids.shot], workflow: "happywan", video_quality: "1080p", allow_unknown_cost: true },
    db,
  );
  const params = JSON.parse(jobRow(happywan.items[0].job_ids![0]).params_json);
  expect(params).toMatchObject({
    quality: "1080p",
    resolution: "1080p",
    width: 1920,
    height: 1080,
    workflow: { id: "happywan", resolution: "1080p" },
  });
  // HappyWan takes no seed, so the take records none.
  expect(params.seed).toBeNull();
});

test("an agent render guides with the shot speech by the same rules as the app", async () => {
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  await writeFile(join(root, "characters", "hero", "images", "sheet-01.png"), "hero-sheet");
  const talk = join(root, "scenes", "01-start", "shots", "02-talk");
  await mkdir(join(talk, "audio"), { recursive: true });
  await writeFile(join(talk, "audio", "speech-01.mp3"), "speech");
  const speech = (text: string) =>
    writeFile(
      join(talk, "audio", "speech-01.json"),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "audio",
        role: "speech",
        created_at: "2026-09-01T00:00:00.000Z",
        origin: "valryn",
        prompt: text,
        settings: { voice_id: "stock:en-m-hero", duration_s: 5.5 },
      }),
    );
  const shot = JSON.parse(await readFile(join(talk, "shot.json"), "utf8"));
  await writeFile(join(talk, "shot.json"), JSON.stringify({ ...shot, cast: { characters: ["Hero"], locations: [], objects: [] } }));

  // Speech for a line the shot no longer has is not sent: the take renders without it and says so.
  await speech("An older line.");
  const stale = await generation.generateVideos(projectId, { shots: [ids.talk], count: 1, allow_unknown_cost: true }, db);
  expect(stale.items[0].notes?.join(" ")).toMatch(/does not match/);
  expect(JSON.parse(jobRow(stale.items[0].job_ids![0]).params_json).guide_audio_generation_id).toBeFalsy();

  db.prepare("DELETE FROM jobs").run();
  await speech("We must press on.");
  const result = await generation.generateVideos(projectId, { shots: [ids.talk], count: 2, allow_unknown_cost: true }, db);
  expect(result.items[0].job_ids).toHaveLength(2);
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.guide_audio_generation_id).toBeTruthy();
  expect(params.requested_duration_s).toBe(7);
  expect(JSON.parse(jobRow(result.items[0].job_ids![1]).params_json).guide_audio_generation_id).toBe(params.guide_audio_generation_id);
  // The create bar names its guide audio or none: null renders the same shot without the speech, as asked.
  const unguided = await generation.generateVideos(
    projectId,
    { shots: [ids.talk], count: 2, guide_speech: null, queue_behind: true, allow_unknown_cost: true },
    db,
  );
  expect(unguided.items[0].job_ids).toHaveLength(2);
  expect(JSON.parse(jobRow(unguided.items[0].job_ids![0]).params_json).guide_audio_generation_id).toBeFalsy();
  // ...and an id renders against that clip, as chosen.
  const chosen = await generation.generateVideos(
    projectId,
    { shots: [ids.talk], guide_speech: params.guide_audio_generation_id, queue_behind: true, allow_unknown_cost: true },
    db,
  );
  expect(JSON.parse(jobRow(chosen.items[0].job_ids![0]).params_json).guide_audio_generation_id).toBe(params.guide_audio_generation_id);
  db.prepare(
    "DELETE FROM jobs WHERE id IN (" + [...unguided.items[0].job_ids!, ...chosen.items[0].job_ids!].map(() => "?").join(",") + ")",
  ).run(...unguided.items[0].job_ids!, ...chosen.items[0].job_ids!);
  // estimate prices that take as intake reserves it: the lengthened clip, times count.
  const { estimateFromHistory } = await import("../src/server/cost");
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at)
    VALUES ('measured', ?, 'video_generate', 'done', ?, 0.1, 'measured', '2020-01-01')`,
  ).run(
    projectId,
    JSON.stringify({
      routing: { provider: "modal", model_id: params.routing.model_id },
      width: params.width,
      height: params.height,
      duration_s: 2,
      reference_images: [],
    }),
  );
  const priced = await generation.estimateWork(projectId, { videos: [ids.talk], count: 2 }, db);
  expect(priced.estimate_usd).not.toBeNull();
  expect(priced.estimate_usd).toBeCloseTo(estimateFromHistory(db, "modal", "video_generate", params).totalUsd! * 2, 4);

  // A references shot conditioned on its storyboard alone still has its speaker in the cast, so the speech guides it.
  db.prepare("DELETE FROM jobs").run();
  await mkdir(join(talk, "storyboards"), { recursive: true });
  await writeFile(join(talk, "storyboards", "opening-01.png"), "storyboard");
  const boardOnly = {
    ...shot,
    cast: { characters: ["Hero"], locations: [], objects: [] },
    conditioning: { mode: "references", references: ["storyboards/opening-01.png"] },
  };
  await writeFile(join(talk, "shot.json"), JSON.stringify(boardOnly));
  const boarded = await generation.generateVideos(projectId, { shots: [ids.talk], count: 1, allow_unknown_cost: true }, db);
  expect(JSON.parse(jobRow(boarded.items[0].job_ids![0]).params_json).guide_audio_generation_id).toBe(params.guide_audio_generation_id);

  // Spoken off-screen: with the speaker out of the cast, the speech never guides the face on screen, however the shot is conditioned.
  for (const offscreenShot of [
    { ...shot, cast: { characters: [], locations: [], objects: [] } },
    { ...boardOnly, cast: { characters: [], locations: [], objects: [] } },
  ]) {
    db.prepare("DELETE FROM jobs").run();
    await writeFile(join(talk, "shot.json"), JSON.stringify(offscreenShot));
    const offscreen = await generation.generateVideos(projectId, { shots: [ids.talk], count: 1, allow_unknown_cost: true }, db);
    expect(JSON.parse(jobRow(offscreen.items[0].job_ids![0]).params_json).guide_audio_generation_id).toBeFalsy();
  }
});

test("a timed-out Modal status read is retried, so the durable render still lands and is released", async () => {
  const { setRememberedProvider } = await import("../src/server/providers/routing");
  db.prepare(
    "INSERT INTO backends (id, name, kind, url, last_status, last_seen_at) VALUES ('modal-test', 'Modal', 'modal', 'https://workspace--valryn-studio-proxy.modal.run', 'connected', ?)",
  ).run(new Date().toISOString());
  setRememberedProvider("modal-test", db);
  const queued = await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true }, db);
  const jobId = queued.items[0].job_ids![0];
  const status = vi
    .fn()
    .mockRejectedValueOnce(new Error("Modal control plane timed out."))
    .mockResolvedValue({
      status: "completed",
      attempt: 1,
      gpu_attempts: [{ attempt: 1, gpu_seconds: 20, complete: true }],
      result: { outputs: { "1": { images: [{ filename: "out.png", subfolder: jobId }] } } },
    });
  const release = vi.fn().mockResolvedValue({});
  (worker as any).modalPollMs = 1;
  vi.spyOn(worker, "getModalJobClient").mockReturnValue({
    submit: vi.fn().mockResolvedValue("call-test"),
    status,
    cancel: vi.fn(),
    download: vi.fn(async (_folder, _file, dest) => {
      await writeFile(dest, "fake png");
    }),
    release,
  });
  await worker.processJob(jobRow(jobId), db, {}, "modal-test", "modal");
  expect(status).toHaveBeenCalledTimes(2);
  expect(jobRow(jobId)).toMatchObject({ status: "done", cost_basis: "measured" });
  expect(release).toHaveBeenCalledWith(jobId);
});

test("a named designed voice is listed with its name beside the value, so the value saves into character.json", async () => {
  const { characterSchema } = await import("../src/server/project-fs/format");
  const { studioOp } = await import("./helpers/api");
  await mkdir(join(root, "voices"), { recursive: true });
  await writeFile(join(root, "voices", "voice-01.mp3"), "voice-bytes");
  await writeFile(
    join(root, "voices", "voice-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "voice",
      created_at: new Date().toISOString(),
      origin: "valryn",
      prompt: "The river froze that winter.",
      settings: {
        voice_design: "A hoarse old voice",
        voice_name: "Old Ferryman",
        voice_sex: "male",
        voice_age: "60+",
        language_code: "English",
      },
    }),
  );
  const listed = (await studioOp("list_voices", { project: projectId })).result;
  // On the project's own path, the path names the project.
  const { projectOp } = await import("./helpers/api");
  expect((await projectOp(projectId, "list_voices")).result.project).toEqual(listed.project);
  expect((await projectOp(projectId, "list_voices", { project: "another" })).status).toBe(400);
  const designed = listed.project[0];
  expect(designed).toMatchObject({
    name: "Old Ferryman",
    sex: "male",
    age: "60+",
    preview_url: `/api/project-media/${projectId}/voices/voice-01.mp3`,
  });
  expect(designed.qwen_voice).not.toHaveProperty("name");
  // The listed value is what a character names; the strict voice schema must take it as it stands.
  expect(characterSchema.safeParse({ id: ids.hero, name: "Hero", qwen_voice: designed.qwen_voice }).success).toBe(true);
  // Every stock voice offered has its sample to listen to.
  expect(listed.stock.every((voice: any) => voice.preview_url.startsWith("/api/voices/preview?id="))).toBe(true);
});

test("a music job that returns far less than the length asked for is kept and flagged as short", async () => {
  const folder = join(root, "scenes", "01-start", "audio");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "music-01.mp3"), "audio-bytes");
  await writeFile(
    join(folder, "music-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "music",
      origin: "valryn",
      created_at: new Date().toISOString(),
      duration_s: 3.7,
    }),
  );
  const insert = db.prepare(`INSERT INTO jobs (id, project_id, type, status, params_json, output_path, created_at, finished_at)
    VALUES (?, ?, 'audio_generate', 'done', ?, 'scenes/01-start/audio/music-01.mp3', 'now', 'now')`);
  insert.run("short", projectId, JSON.stringify({ requested_duration_s: 40 }));
  insert.run("full", projectId, JSON.stringify({ requested_duration_s: 4 }));
  const waited = await generation.waitForJobs(projectId, ["short", "full"], 1, db);
  expect(waited.jobs[0]).toMatchObject({ status: "done", output_duration_s: 3.7, requested_duration_s: 40 });
  expect((waited.jobs[0] as { short_output?: string }).short_output).toContain("3.7 s of the 40 s");
  expect(waited.jobs[1]).not.toHaveProperty("short_output");
});

test("a shot is named by its id, its folder path, its scene and shot folders, or its unique shot folder", async () => {
  const { findTake } = await import("../src/server/project-fs/assembly/plan");
  const { findScannedShot, scanProject } = await import("../src/server/project-fs/scan");
  const scan = await scanProject(root);
  for (const key of [ids.shot, "scenes/01-start/shots/01-intro", "01-start/01-intro", "01-intro", "01-start\\01-intro/"]) {
    expect(findScannedShot(scan, key)?.shot.data.id, key).toBe(ids.shot);
  }
  expect(findScannedShot(scan, "02-start/01-intro")).toBeNull();
  // generate ops and the cut take the same names; a miss says which names work.
  const queued = await generation.generateStoryboards(
    projectId,
    { shots: ["01-start/01-intro"], slot: "opening", rerender: true, allow_unknown_cost: true },
    db,
  );
  expect(queued.items[0].reason ?? "").not.toContain("No shot with that id");
  const missed = await generation
    .generateStoryboards(projectId, { shots: ["01-start/99-none"], slot: "opening", allow_unknown_cost: true }, db)
    .catch((error) => error);
  expect(missed).toMatchObject({ status: 400, message: expect.stringContaining("scene and shot folders") });
  expect(() => findTake(scan, { shot: "01-start/99-none" }, "Item 1")).toThrow(/not in this project\. Name a shot by its id/);
  expect(() => findTake(scan, { shot: "01-start/01-intro" }, "Item 1")).not.toThrow(/not in this project/);
});

test("a generate call returns a batch id for the jobs it queued, and wait_for_jobs takes it in place of their ids", async () => {
  const result = await generation.generateImages(projectId, { targets: ["Hero", "House"], allow_unknown_cost: true }, db);
  const jobIds = result.items.flatMap((item) => item.job_ids ?? []);
  expect(jobIds).toHaveLength(2);
  expect(result.batch_id).toEqual(expect.any(String));
  for (const id of jobIds) expect(JSON.parse(jobRow(id).params_json).batch_id).toBe(result.batch_id);
  const waited = await generation.waitForJobs(projectId, [], 1, db, { batchIds: [result.batch_id!] });
  expect(waited).toMatchObject({ complete: false, total: 2 });
  expect(waited.jobs.map((job) => job.id).sort()).toEqual([...jobIds].sort());
  expect(waited.jobs[0]).toMatchObject({ batch_id: result.batch_id, provider: "fal" });
  await expect(generation.waitForJobs(projectId, [], 1, db, { batchIds: ["no-such-batch"] })).rejects.toThrow(
    "No job of this project has batch_id",
  );
  // The short ids ops print stand for the whole ones.
  const short = await generation.waitForJobs(projectId, [], 1, db, { batchIds: [result.batch_id!.slice(0, 8)] });
  expect(short.jobs.map((job) => job.id).sort()).toEqual([...jobIds].sort());
  expect((await generation.waitForJobs(projectId, [jobIds[0].slice(0, 8)], 1, db)).jobs.map((job) => job.id)).toEqual([jobIds[0]]);
  await expect(generation.waitForJobs(projectId, [], 1, db)).rejects.toThrow("job_ids or batch_ids");
  // A call that queues nothing has no batch.
  expect(await generation.generateImages(projectId, { targets: ["Hero"], allow_unknown_cost: true }, db)).not.toHaveProperty("batch_id");
});

test("a call that names a provider renders there, priced as that provider, and leaves the selected one alone", async () => {
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at) VALUES ('local-1', 'Local', 'local', 'http://127.0.0.1:8188', 0, 'connected', ?)`,
  ).run(new Date().toISOString());
  const result = await generation.generateImages(projectId, { targets: ["Hero"], provider: "local" }, db);
  expect(result).toMatchObject({ provider: "local", estimate_usd: 0, queued: 1 });
  expect(JSON.parse(jobRow(result.items[0].job_ids![0]).params_json).routing).toMatchObject({
    provider: "local",
    connection_id: "local-1",
  });
  // The next call, naming none, is on the selected provider again.
  const next = await generation.generateImages(projectId, { targets: ["House"], allow_unknown_cost: true }, db);
  expect(next.provider).toBe("fal");
  // A provider that is not set up refuses the whole call.
  await expect(generation.generateImages(projectId, { targets: ["House"], provider: "modal", queue_behind: true }, db)).rejects.toThrow(
    "Modal is not available",
  );
});

test("a Local render records a measured $0.00, in its sidecar and in list_media", async () => {
  const { landJobOutput } = await import("../src/server/project-fs/job-output");
  const { listMedia } = await import("../src/server/ops/lib/projects");
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at) VALUES ('local-1', 'Local', 'local', 'http://127.0.0.1:8188', 0, 'connected', ?)`,
  ).run(new Date().toISOString());
  const result = await generation.generateImages(projectId, { targets: ["Hero"], provider: "local" }, db);
  const job = jobRow(result.items[0].job_ids![0]);
  const staged = join(root, "staged.png");
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "#808080" } })
    .png()
    .toFile(staged);
  const landed = landJobOutput(db, job, JSON.parse(job.params_json), staged, "image", { width: 8, height: 8 });
  const sidecar = JSON.parse(await readFile(join(root, landed.path.replace(/\.png$/, ".json")), "utf8"));
  expect(sidecar.cost).toEqual({ usd: 0, basis: "measured" });
  // The sidecar says how many steps the graph that ran took.
  expect(sidecar.settings).toMatchObject({ steps: 40 });
  expect(sidecar.settings.turbo).toBe(false);
  // A Local sidecar written without a cost reads as free too, never as unknown.
  await writeFile(join(root, landed.path.replace(/\.png$/, ".json")), JSON.stringify({ ...sidecar, cost: null }));
  const listed = (await listMedia(projectId, db, { owner: ids.hero })).media.find((media) => media.path === landed.path);
  expect(listed).toMatchObject({ cost_usd: 0, cost_basis: "measured" });
});

test("a copied project with the same ids renders each project with its own reference still", async () => {
  // The same character folder, ids and all, in two registered projects; the copy is opened last.
  const sheetId = crypto.randomUUID();
  await writeFile(join(root, "characters", "hero", "images", "sheet-01.png"), "original-sheet");
  await writeFile(
    join(root, "characters", "hero", "images", "sheet-01.json"),
    JSON.stringify({
      id: sheetId,
      kind: "image",
      role: "sheet",
      origin: "valryn",
      created_at: "2026-01-01T00:00:00Z",
    }),
  );
  const shotFile = join(shotDir(), "shot.json");
  await writeFile(
    shotFile,
    JSON.stringify({ ...JSON.parse(await readFile(shotFile, "utf8")), conditioning: { mode: "references", references: ["Hero"] } }),
  );
  const copy = await mkdtemp(join(tmpdir(), "valryn-gen-copy-"));
  roots.push(copy);
  const { cp } = await import("node:fs/promises");
  await cp(root, copy, { recursive: true });
  const copyId = crypto.randomUUID();
  await writeFile(
    join(copy, "valryn.json"),
    JSON.stringify({ ...JSON.parse(await readFile(join(root, "valryn.json"), "utf8")), id: copyId, name: "Copy Film" }),
  );
  await writeFile(join(copy, "characters", "hero", "images", "sheet-01.png"), "copy-sheet");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await registerProjectRoot(copy, db, { installRoot: join(tmpdir(), "not-the-install") });

  for (const [project, folder, bytes] of [
    [projectId, root, "original-sheet"],
    [copyId, copy, "copy-sheet"],
  ] as const) {
    const result = await generation.generateVideos(project, { shots: [ids.shot], workflow: "happywan", allow_unknown_cost: true }, db);
    expect(result.items[0], JSON.stringify(result.items[0])).toMatchObject({ status: "queued" });
    const job = jobRow(result.items[0].job_ids![0]);
    expect(job.project_id).toBe(project);
    const [reference] = JSON.parse(job.params_json).snapshot.media.references;
    expect(reference).toMatchObject({
      id: sheetId,
      asset_id: ids.hero,
      file_path: `/project-media/${project}/characters/hero/images/sheet-01.png`,
      fingerprint: sha(bytes),
    });
    expect(readFileSync(join(folder, "characters", "hero", "images", "sheet-01.png"), "utf8")).toBe(bytes);
  }

  // validate_project names the shared ids without calling them problems.
  const { validateRegisteredProject } = await import("../src/server/ops/lib/projects");
  const report = await validateRegisteredProject({ root, id: projectId }, db);
  expect(report.issues).toEqual([]);
  expect(report.shared_ids).toContainEqual({
    id: ids.hero,
    kind: "asset",
    path: "characters/hero",
    also_in: [{ project_id: copyId, name: "Copy Film" }],
  });
  expect(report.shared_ids).toContainEqual(
    expect.objectContaining({ id: sheetId, kind: "media", path: "characters/hero/images/sheet-01.png" }),
  );
});

test("a reference outside the job project is refused with both projects and the reference named", async () => {
  const { validateSnapshotInputs } = await import("../src/server/prompt/snapshot");
  const other = crypto.randomUUID();
  db.prepare(`INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, 'Other Film', ?)`).run(
    other,
    join(tmpdir(), "other-film"),
    new Date().toISOString(),
  );
  const snapshot = {
    identity: { project_id: projectId },
    mode: "Ref2VA",
    media: {
      frame_anchors: {},
      references: [
        {
          kind: "image",
          label: "<Subject 1>",
          asset_name: "Hero",
          file_path: `/project-media/${other}/characters/hero/images/sheet-01.png`,
        },
      ],
    },
  } as any;
  expect(() => validateSnapshotInputs(snapshot, projectId, db)).toThrow(
    `Foreign project reference is not allowed in project "Gen Film" (${projectId}): Hero -> /project-media/${other}/characters/hero/images/sheet-01.png resolved in project "Other Film" (${other}).`,
  );
});

test("generate_videos accepts video paths in references for V2V repair and labels them as video", async () => {
  await mkdir(join(shotDir(), "takes"), { recursive: true });
  const takeRel = "scenes/01-start/shots/01-intro/takes/take-01.mp4";
  await writeFile(join(root, takeRel), "video-bytes-for-v2v");
  const shotPath = join(shotDir(), "shot.json");
  const shotData = JSON.parse(await readFile(shotPath, "utf8"));
  await writeFile(
    shotPath,
    JSON.stringify({
      ...shotData,
      cast: { characters: [], locations: [], objects: [] },
      conditioning: { mode: "references", references: ["storyboards/opening-01.png"] },
    }),
  );
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status) VALUES ('modal-1', 'Modal', 'modal', 'https://x--valryn-studio-web.modal.run', 1, 'connected')`,
  ).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  const queued = await generation.generateVideos(
    projectId,
    {
      shots: [ids.shot],
      prompt: "Keep <Video 1> motion and framing; fix the billboard text.",
      references: [takeRel],
      rerender: true,
      allow_unknown_cost: true,
    },
    db,
  );
  expect(queued.items[0].status).toBe("queued");
  const params = JSON.parse(jobRow(queued.items[0].job_ids![0]).params_json);
  expect(params.snapshot.media.references).toContainEqual(
    expect.objectContaining({
      kind: "video",
      label: "<Video 1>",
      file_path: `/project-media/${projectId}/${takeRel}`,
    }),
  );
  await expect(
    generation.generateVideos(
      projectId,
      {
        shots: [ids.shot],
        prompt: "x",
        references: ["scenes/01-start/shots/01-intro/takes/missing.mp4"],
        rerender: true,
        queue_behind: true,
        allow_unknown_cost: true,
      },
      db,
    ),
  ).rejects.toThrow("images or videos");
});

test("a target named twice in one call, by id and by folder, is made and paid for once", async () => {
  const paid = { allow_unknown_cost: true, rerender: true, queue_behind: true };
  const twice = { status: "skipped", reason: "Named more than once in this call." };
  const stills = await generation.generateImages(projectId, { targets: ["Hero", ids.hero], ...paid }, db);
  const lines = await generation.generateSpeech(projectId, { shots: [ids.talk, ids.talk], ...paid }, db);
  const boards = await generation.generateStoryboards(
    projectId,
    { shots: [ids.shot, "01-start/01-intro"], slot: "opening", references: [], ...paid },
    db,
  );
  for (const made of [stills, lines, boards]) expect(made.items).toMatchObject([{ status: "queued" }, twice]);
  expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 3 });
});
