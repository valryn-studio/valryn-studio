import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const topaz = vi.hoisted(() => ({
  path: "ffmpeg" as string | null,
  calls: [] as Array<{ width: number; height: number }>,
}));

vi.mock("../src/server/media/topaz", async (actual) => ({
  ...(await actual<typeof import("../src/server/media/topaz")>()),
  topazFfmpeg: () => topaz.path,
  topazReady: () => topaz.path !== null,
  proteusArgs: (input: string, output: string, size: { width: number; height: number }) => {
    topaz.calls.push({ width: size.width, height: size.height });
    return [
      "-v",
      "error",
      "-y",
      "-i",
      input,
      "-an",
      "-vf",
      `scale=${size.width}:${size.height}:flags=lanczos`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      output,
    ];
  },
}));

const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { videoUpscale } = await import("../src/server/queue/media/upscale");
const { upscale } = await import("../src/server/ops/media");
const { findReusableUpscale, planExport } = await import("../src/server/project-fs/export-plan");
const { resolveCut } = await import("../src/server/project-fs/cut");
const { scanProject } = await import("../src/server/project-fs/scan");

const run = promisify(execFile);
let root: string;
let projectId: string;

async function makeClip(rel: string, width: number, height: number, color = "blue") {
  const full = join(root, ...rel.split("/"));
  await mkdir(join(full, ".."), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=${width}x${height}:r=24:d=1`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    full,
  ]);
  return full;
}

async function probeSize(file: string): Promise<string> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height",
    "-of",
    "csv=p=0:s=x",
    file,
  ]);
  return stdout.trim();
}

function hooks(params: Record<string, unknown>) {
  return {
    db,
    root,
    signal: new AbortController().signal,
    job: { id: crypto.randomUUID(), project_id: projectId } as any,
    params: {
      routing: { schema_version: 2, provider: "local", connection_id: "local", model_id: "topaz-proteus" },
      upscaler: "topaz-proteus",
      ...params,
    } as any,
    progress: () => {},
    assertLive: () => {},
    falKey: () => "",
    recordRequest: () => {},
    download: async () => {},
    setFalCost: () => {},
    comfy: async () => {
      throw new Error("unexpected comfy call");
    },
  };
}

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-upscale-aspect-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Aspect Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  topaz.path = "ffmpeg";
  topaz.calls = [];
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

test("single-clip upscale preserves source shape with even dimensions for 9:16, 4:3, 16:9 and odd-ratio clips in a 16:9 project", async () => {
  const cases = [
    { rel: "unassigned/videos/vertical.mp4", w: 90, h: 160, expected: "1080x1920" },
    { rel: "unassigned/videos/fourthree.mp4", w: 120, h: 90, expected: "1440x1080" },
    { rel: "unassigned/videos/wide.mp4", w: 160, h: 90, expected: "1920x1080" },
    { rel: "unassigned/videos/minimax.mp4", w: 168, h: 96, expected: "1890x1080" },
  ];
  for (const c of cases) {
    await makeClip(c.rel, c.w, c.h);
    const done = await videoUpscale.run(hooks({ mode: "media", source: c.rel, target: "1080p" }) as never);
    expect(await probeSize(join(root, done.output_path))).toBe(c.expected);
    expect(done.result?.resolution).toBe(c.expected);
    const sidecar = JSON.parse(await readFile(join(root, done.output_path.replace(/\.mp4$/, ".json")), "utf8"));
    const [ew, eh] = c.expected.split("x").map(Number);
    expect(sidecar.settings).toMatchObject({ width: ew, height: eh, target: "1080p" });
    expect(sidecar.prompt).toContain(`to ${c.expected} with Topaz Proteus`);
  }
}, 120_000);

test("upscale op recognises 1890x1080 as already big enough for 1080p, and queues it for 2160p", async () => {
  const rel = "unassigned/videos/already1080.mp4";
  await makeClip(rel, 1890, 1080);
  const ctx = { db, project: { id: projectId, root, name: "Aspect Film" } } as any;
  const at1080 = await upscale.run({ media: rel, target: "1080p", upscaler: "topaz-proteus" }, ctx);
  expect(at1080).toMatchObject({ status: "exists", path: rel, job_id: null, estimate_usd: 0 });
  const at2160 = await upscale.run({ media: rel, target: "2160p", upscaler: "topaz-proteus" }, ctx);
  expect(at2160.status).toBe("queued");
  expect(at2160.job_id).toBeTruthy();
}, 60_000);

test("an older cropped upscale is not reused as a source-shape upscale and is not deleted", async () => {
  const rel = "unassigned/videos/vert.mp4";
  await makeClip(rel, 90, 160);
  // Simulate an older upscale that was cropped to the 16:9 project frame (1920x1080).
  const oldRel = "unassigned/videos/vert-old-upscale.mp4";
  await makeClip(oldRel, 1920, 1080);
  await writeFile(
    join(root, oldRel.replace(/\.mp4$/, ".json")),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "take",
      origin: "valryn",
      created_at: "2026-01-01T00:00:00.000Z",
      prompt_mode: "upscale",
      parent: rel,
      settings: { target: "1080p", upscaler: "topaz-proteus", detail: false, width: 1920, height: 1080 },
    }),
  );
  const scan = await scanProject(root);
  // Sanity: the old cropped upscale IS recognized by scan and by cover-fit film reuse,
  expect(findReusableUpscale(scan, rel, "1080p", { fit: "cover" })?.path).toBe(oldRel);
  // but single-clip upscale must NOT reuse it as if it had the source's 9:16 shape.
  expect(findReusableUpscale(scan, rel, "1080p", { fit: "source", frame: { width: 1080, height: 1920 } })).toBeNull();
  const ctx = { db, project: { id: projectId, root, name: "Aspect Film" } } as any;
  const res = await upscale.run({ media: rel, target: "1080p", upscaler: "topaz-proteus" }, ctx);
  expect(res.status).toBe("queued");
  // The old file must still exist on disk.
  expect((await stat(join(root, oldRel))).size).toBeGreaterThan(0);
}, 60_000);

test("whole-film export accepts source-shape upscales and still honors cover and letterbox", async () => {
  const shotId = crypto.randomUUID();
  const takeRel = "scenes/01-intro/shots/01-a/takes/take-01.mp4";
  await mkdir(join(root, "scenes", "01-intro", "shots", "01-a", "takes"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(join(root, "scenes", "01-intro", "shots", "01-a", "shot.json"), JSON.stringify({ id: shotId, duration_s: 2 }));
  await makeClip(takeRel, 120, 90, "red");

  // Single-clip upscale produces a 4:3 (1440x1080) source-shape upscale.
  const single = await videoUpscale.run(hooks({ mode: "media", source: takeRel, target: "1080p" }) as never);
  expect(await probeSize(join(root, single.output_path))).toBe("1440x1080");
  // Calling upscale op again reuses the newly created source-shape upscale.
  const ctx = { db, project: { id: projectId, root, name: "Aspect Film" } } as any;
  const again = await upscale.run({ media: takeRel, target: "1080p", upscaler: "topaz-proteus" }, ctx);
  expect(again).toMatchObject({ status: "exists", path: single.output_path, job_id: null });
  const callsAfterSingle = topaz.calls.length;

  // Film export with letterbox reuses the 1440x1080 source-shape upscale without re-upscaling, and outputs 1920x1080.
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: crypto.randomUUID(), shot: shotId, fit: "letterbox" }] }));
  const scan = await scanProject(root);
  const timeline = await resolveCut(root);
  const plan = await planExport(root, timeline, scan, { target: "1080p", upscaler: "topaz-proteus" });
  expect(plan.items[0].action).toBe("reuse_upscale");
  expect(plan.items[0].letterbox).toEqual({ x: 480, y: 0 });
  expect(findReusableUpscale(scan, takeRel, "1080p", { fit: "letterbox" })?.path).toBe(single.output_path);

  const film = await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  expect(topaz.calls.length).toBe(callsAfterSingle);
  expect(await probeSize(join(root, film.output_path))).toBe("1920x1080");
  // Verify the left border pixel is black (letterboxed), not red.
  const { stdout: px } = await run("ffmpeg", [
    "-v",
    "error",
    "-i",
    join(root, film.output_path),
    "-vf",
    "crop=4:4:2:540",
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "-",
  ]);
  expect(Buffer.from(px, "binary")[0]).toBeLessThan(20);
}, 120_000);
