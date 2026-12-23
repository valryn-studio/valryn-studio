import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { computeFitGeometry, formatAspect, isUpscaledMedia, planExport } from "../src/server/project-fs/export-plan";

const execFileAsync = promisify(execFile);

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
// Jobs are recorded, never run: these tests read what the ops queue, and a running worker would hold the clips open.
vi.mock("../src/server/queue/worker", async (original) => {
  const actual = await original<typeof import("../src/server/queue/worker")>();
  const idle = { notify: () => {}, tick: async () => {} };
  return {
    ...actual,
    getQueueWorker: () => idle,
    queueJob: ((job, database, options) => actual.queueJob(job, database, { ...options, notify: false })) as typeof actual.queueJob,
  };
});
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut } = await import("../src/server/project-fs/cut");
const { scanProject } = await import("../src/server/project-fs/scan");
const { projectOp } = await import("./helpers/api");

let root: string;
let projectId: string;

async function makeClip(file: string, width: number, height: number, fps = 24, duration = 1) {
  await execFileAsync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=${width}x${height}:r=${fps}:d=${duration}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:sample_rate=48000:d=${duration}`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    file,
  ]);
}

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-export-plan-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Mixed Res QA",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
});

afterEach(async () => {
  db.close();
  // Windows can hold a just-written clip for a moment after the test reads it.
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("computeFitGeometry computes exact cover crop and letterbox padding pixels", () => {
  // 1344x768 (1.75:1) -> 1920x1080 (16:9): cover scales width to 1920, height to 1097, crops 17 px vertically.
  expect(computeFitGeometry(1344, 768, 1920, 1080, "cover")).toEqual({ crop: { x: 0, y: 17 }, letterbox: null });
  // Letterbox scales height to 1080, width to 1890, pads 30 px horizontally.
  expect(computeFitGeometry(1344, 768, 1920, 1080, "letterbox")).toEqual({ crop: null, letterbox: { x: 30, y: 0 } });
  // 1344x768 -> 1280x720 (preview): cover crops 11 px vertically.
  expect(computeFitGeometry(1344, 768, 1280, 720, "cover")).toEqual({ crop: { x: 0, y: 11 }, letterbox: null });
  // 864x480 -> 1920x1080: cover scales height to 1080, width to 1944, crops 24 px horizontally.
  expect(computeFitGeometry(864, 480, 1920, 1080, "cover")).toEqual({ crop: { x: 24, y: 0 }, letterbox: null });
  // 1280x720 -> 1920x1080: exact 16:9, zero crop.
  expect(computeFitGeometry(1280, 720, 1920, 1080, "cover")).toEqual({ crop: null, letterbox: null });
  // 1920x1088 -> 1920x1080: cover crops 8 px vertically.
  expect(computeFitGeometry(1920, 1088, 1920, 1080, "cover")).toEqual({ crop: { x: 0, y: 8 }, letterbox: null });
  expect(formatAspect(1344, 768)).toBe("1.75:1");
  expect(formatAspect(1920, 1080)).toBe("16:9");
});

test("isUpscaledMedia identifies upscaled takes by prompt_mode or upscaler setting", () => {
  expect(isUpscaledMedia({ sidecar: { prompt_mode: "upscale" } as never })).toBe(true);
  expect(isUpscaledMedia({ sidecar: { settings: { upscaler: "rtx-vsr" } } as never })).toBe(true);
  expect(isUpscaledMedia({ sidecar: { prompt_mode: "ref2v" } as never })).toBe(false);
  expect(isUpscaledMedia(null)).toBe(false);
});

test("planExport handles mixed 480p/30fps, 720p, 768p, 1080p, letterbox, and already-upscaled takes", async () => {
  const sceneId = crypto.randomUUID();
  const sceneDir = join(root, "scenes", "01-mixed");
  await mkdir(sceneDir, { recursive: true });
  await writeFile(join(sceneDir, "scene.json"), JSON.stringify({ id: sceneId, name: "Mixed" }));

  const shots = [
    { slug: "01-480p", id: crypto.randomUUID(), w: 864, h: 480, fps: 30 },
    { slug: "02-720p", id: crypto.randomUUID(), w: 1280, h: 720, fps: 24 },
    { slug: "03-768p", id: crypto.randomUUID(), w: 1344, h: 768, fps: 24 },
    { slug: "04-1080p", id: crypto.randomUUID(), w: 1920, h: 1080, fps: 24 },
    { slug: "05-upscaled", id: crypto.randomUUID(), w: 1920, h: 1080, fps: 24, upscaled: true },
  ];

  for (const s of shots) {
    const dir = join(sceneDir, "shots", s.slug);
    await mkdir(join(dir, "takes"), { recursive: true });
    await writeFile(
      join(dir, "shot.json"),
      JSON.stringify({ id: s.id, duration_s: 2, ...(s.upscaled ? { pinned_take: "takes/take-01.mp4" } : {}) }),
    );
    await makeClip(join(dir, "takes", "take-01.mp4"), s.w, s.h, s.fps, 2);
    if (s.upscaled) {
      await writeFile(
        join(dir, "takes", "take-01.json"),
        JSON.stringify({
          id: crypto.randomUUID(),
          kind: "video",
          role: "take",
          created_at: new Date().toISOString(),
          origin: "valryn",
          prompt_mode: "upscale",
          model: "rtx-vsr",
          settings: { target: "1080p", upscaler: "rtx-vsr", detail: false, width: 1920, height: 1080 },
        }),
      );
    }
  }

  // Put a reusable 1080p upscale child beside shot 3 (768p) so 1080p export reuses it instead of re-upscaling.
  const shot3Takes = join(sceneDir, "shots", "03-768p", "takes");
  await makeClip(join(shot3Takes, "take-02.mp4"), 1920, 1080, 24, 2);
  await writeFile(
    join(shot3Takes, "take-02.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "take",
      created_at: new Date().toISOString(),
      origin: "valryn",
      prompt_mode: "upscale",
      model: "topaz-proteus",
      parent: "scenes/01-mixed/shots/03-768p/takes/take-01.mp4",
      settings: { target: "1080p", upscaler: "topaz-proteus", detail: false, width: 1920, height: 1080 },
    }),
  );

  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  const scan = await scanProject(root);
  const timeline = await resolveCut(root);

  // 1. Preview plan (720p, no upscaling)
  const preview = await planExport(root, timeline, scan, { target: "preview" });
  expect(preview.items).toHaveLength(5);
  expect(preview.frame).toMatchObject({ width: 1280, height: 720 });
  expect(preview.needs_upscaling).toBe(false);
  expect(preview.summary.upscale).toBe(0);
  expect(preview.summary.low_quality_warnings).toBe(1);
  expect(preview.summary.fps_converted).toBe(1);
  expect(preview.items[0]).toMatchObject({
    action: "scale_up",
    source_width: 864,
    source_height: 480,
    source_fps: 30,
    fps_converted: true,
  });
  expect(preview.items[1]).toMatchObject({ action: "pass_through", source_width: 1280, source_height: 720, crop: null });
  expect(preview.items[2]).toMatchObject({ action: "scale_down", source_width: 1344, source_height: 768, crop: { x: 0, y: 11 } });
  expect(preview.items[3]).toMatchObject({ action: "scale_down", source_width: 1920, source_height: 1080, crop: null });

  // 2. Final 1080p plan: 480p + 720p upscale, 768p reuses existing 1080p child, 1080p + already-upscaled pass through!
  const final1080 = await planExport(root, timeline, scan, { target: "1080p", upscaler: "rtx-vsr" });
  expect(final1080.frame).toMatchObject({ width: 1920, height: 1080 });
  expect(final1080.needs_upscaling).toBe(true);
  expect(final1080.items[0]).toMatchObject({ action: "upscale", crop: { x: 24, y: 0 } });
  expect(final1080.items[0].estimated_upscale_s).toBeGreaterThan(0);
  expect(final1080.items[1]).toMatchObject({ action: "upscale", crop: null });
  // When upscaler is explicit (rtx-vsr), shot 3's topaz-proteus child is NOT matched; with auto it IS reused!
  const finalAuto = await planExport(root, timeline, scan, { target: "1080p" });
  expect(finalAuto.items[2]).toMatchObject({
    action: "reuse_upscale",
    reused_upscale: "scenes/01-mixed/shots/03-768p/takes/take-02.mp4",
    crop: null,
  });
  expect(finalAuto.items[3]).toMatchObject({ action: "pass_through", already_upscaled: false });
  expect(finalAuto.items[4]).toMatchObject({ action: "pass_through", already_upscaled: true });

  // 3. Final 1440p plan: shot 5 (already upscaled at 1080p) is NEVER upscaled again — scaled plainly with warning!
  const final1440 = await planExport(root, timeline, scan, { target: "1440p" });
  expect(final1440.items[4]).toMatchObject({ action: "scale_up", already_upscaled: true });
  expect(final1440.warnings.some((w) => w.kind === "already_upscaled" && w.item_id === final1440.items[4].item_id)).toBe(true);

  // 4. upscale op refuses to upscale shot 5's already-upscaled take.
  const refused = await projectOp(projectId, "upscale", { media: "scenes/01-mixed/shots/05-upscaled/takes/take-01.mp4", target: "2160p" });
  expect(refused).toMatchObject({ ok: false, status: 400 });
  expect(refused.error!.message).toMatch(/already an upscale/i);

  // 5. update_item sets fit: 'letterbox' on shot 3, reflected in assemble({cut: true, plan: true}).
  const cutBefore = await projectOp(projectId, "get_cut");
  const shot3ItemId = (cutBefore.result as { timeline: { items: Array<{ item_id: string }> } }).timeline.items[2].item_id;
  const updated = await projectOp(projectId, "update_item", { item_id: shot3ItemId, fit: "letterbox" });
  expect(updated.ok).toBe(true);
  const planAfter = await projectOp(projectId, "assemble", { cut: true, plan: true, target: "preview" });
  expect(planAfter.ok).toBe(true);
  const planItem = (
    planAfter.result as { export_plan: { items: Array<{ fit: string; crop: unknown; letterbox: { x: number; y: number } | null }> } }
  ).export_plan.items[2];
  expect(planItem).toMatchObject({ fit: "letterbox", crop: null, letterbox: { x: 20, y: 0 } });
}, 120_000);

// A final-target export renders as a plain assemble job when every clip is at or above the target, and as one upscale job when any clip is below it.
test("assemble at a final target queues an assemble job when nothing needs upscaling, else a film upscale job", async () => {
  const topazDir = await mkdtemp(join(tmpdir(), "valryn-fake-topaz-"));
  await writeFile(join(topazDir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"), "");
  process.env.VALRYN_TOPAZ = topazDir;
  try {
    const sceneDir = join(root, "scenes", "01-route");
    await mkdir(sceneDir, { recursive: true });
    await writeFile(join(sceneDir, "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Route" }));
    const shot = async (slug: string, w: number, h: number) => {
      const dir = join(sceneDir, "shots", slug);
      await mkdir(join(dir, "takes"), { recursive: true });
      await writeFile(join(dir, "shot.json"), JSON.stringify({ id: crypto.randomUUID(), duration_s: 2 }));
      await makeClip(join(dir, "takes", "take-01.mp4"), w, h, 24, 2);
    };
    await shot("01-hero", 1920, 1080);
    await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
    const job = (id: string) =>
      db.prepare("SELECT type, params_json FROM jobs WHERE id = ?").get(id) as { type: string; params_json: string };

    const plain = await projectOp(projectId, "assemble", { cut: true, target: "1080p" });
    expect(plain.ok).toBe(true);
    const plainJob = job((plain.result as { job_id: string }).job_id);
    expect(plainJob.type).toBe("assemble");
    expect(JSON.parse(plainJob.params_json).request).toMatchObject({ mode: "cut", target: "1080p" });

    await shot("02-draft", 864, 480);
    const upscaled = await projectOp(projectId, "assemble", { cut: true, target: "1080p", upscaler: "topaz-proteus" });
    expect(upscaled.ok).toBe(true);
    const upscaleJob = job((upscaled.result as { job_id: string }).job_id);
    expect(upscaleJob.type).toBe("video_upscale");
    expect(JSON.parse(upscaleJob.params_json)).toMatchObject({
      mode: "film",
      target: "1080p",
      upscaler: "topaz-proteus",
      explicit_upscaler: true,
    });

    // Preview never upscales, whatever the clips.
    const preview = await projectOp(projectId, "assemble", { cut: true });
    expect(job((preview.result as { job_id: string }).job_id).type).toBe("assemble");
  } finally {
    delete process.env.VALRYN_TOPAZ;
    await rm(topazDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}, 120_000);
