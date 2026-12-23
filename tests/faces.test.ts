import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql, migrate } from "../src/server/db/migrate";
import {
  analyzeTake,
  compositePlan,
  fixSummary,
  frameWeight,
  gateWeights,
  isSmallFace,
  pasteEllipse,
  toggles,
  CODEFORMER_MIX,
  GATE,
  PASTE,
  STEADY,
  type FixMeasure,
  type FixRow,
  type TakeMeasure,
} from "../src/server/media/faces";
import { laneOf } from "../src/server/queue/lanes";

/*
  The finishing pass on faces. The decisions (who is whom, the never-worse
  gate, the paste-back ellipse) are pure arithmetic and tested as such; the
  ops and jobs run through the API and the queue with the face tool's process
  mocked (it writes what a real run would), so a test sees what the job asked
  it to paint. One test runs the real composite step on synthetic video when
  VALRYN_FACES_PYTHON names a Python with numpy, OpenCV and onnxruntime.
*/

const good = (i: number, extra: Partial<FixRow> = {}): FixRow => ({
  i,
  target: true,
  box: [40, 20, 80, 70],
  before: 0.4,
  after: 0.8,
  before_sheet: 0.4,
  after_sheet: 0.8,
  yaw_before: 0,
  yaw_after: 0.02,
  expression: 0.01,
  bystander_min: 0.9,
  fixed_box: [41, 21, 81, 71],
  ...extra,
});
const measureOf = (rows: FixRow[], frames = rows.length): FixMeasure => ({ frames, fps: 24, width: 160, height: 90, stride: 1, rows });

describe("the never-worse gate", () => {
  test("keeps a frame the swap makes at least as like the source, and drops one it makes worse", () => {
    expect(frameWeight(good(0))).toBe(1);
    // As good within a point: kept. Four points worse: the original.
    expect(frameWeight(good(0, { after: 0.4 - GATE.likeness.keep }))).toBeCloseTo(1);
    expect(frameWeight(good(0, { after: 0.4 - GATE.likeness.drop }))).toBe(0);
    expect(frameWeight(good(0, { after: 0.38 }))).toBeGreaterThan(0);
    expect(frameWeight(good(0, { after: 0.38 }))).toBeLessThan(1);
  });

  test("drops a frame where the face is lost, the expression changes, the head turns, or anyone else changes", () => {
    expect(frameWeight(good(0, { after: null }))).toBe(0);
    expect(frameWeight(good(0, { expression: GATE.expression.drop }))).toBe(0);
    expect(frameWeight(good(0, { expression: GATE.expression.keep }))).toBe(1);
    expect(frameWeight(good(0, { expression: (GATE.expression.keep + GATE.expression.drop) / 2 }))).toBeCloseTo(0.5);
    expect(frameWeight(good(0, { yaw_after: GATE.yaw + 0.01 }))).toBe(0);
    expect(frameWeight(good(0, { bystander_min: GATE.bystander - 0.01 }))).toBe(0);
    expect(frameWeight(good(0, { bystander_min: null }))).toBe(1);
    // Where the original has no target there is nothing to measure: the neighbours decide.
    expect(frameWeight({ i: 0, target: false })).toBeNull();
  });

  test("a dropped frame takes its neighbours with it and the fix cross-fades back", () => {
    const rows = Array.from({ length: 30 }, (_, i) => good(i, i === 15 ? { after: 0.2 } : {}));
    const weights = gateWeights(rows, 30);
    // The bad frame is the original; its neighbours mostly so, fading back to the fix over the smoothing.
    expect(weights[15]).toBe(0);
    // Erosion covers the smoothing kernel, so the bad frame gets nothing of its neighbours' fix.
    expect(GATE.erode).toBe(Math.floor(GATE.smooth.length / 2));
    expect(weights[14]).toBeLessThan(0.12);
    expect(weights[16]).toBeLessThan(0.12);
    expect(weights[13]).toBeLessThan(0.34);
    expect(weights[15 + GATE.erode + 1]).toBeGreaterThan(0.5);
    expect(weights[15 + GATE.erode + 1]).toBeLessThan(1);
    expect(weights[5]).toBe(1);
    expect(weights[25]).toBe(1);
  });

  test("a short kept stretch between drops is dropped too, so the face does not flick", () => {
    const bad = new Set([10, 20]);
    const rows = Array.from({ length: 40 }, (_, i) => good(i, bad.has(i) ? { after: 0.2 } : {}));
    const weights = gateWeights(rows, 40);
    // Frames 14 to 16 pass the gate, but three frames between drops would flick: the original throughout.
    for (let i = 10; i <= 20; i++) expect(weights[i]).toBe(0);
    const plan = weights.map((weight) => ({ weight, ellipse: null }));
    expect(toggles(plan)).toBe(2);
    expect(fixSummary(measureOf(rows, 40), plan).toggles).toBe(2);
    // Removed, two short stretches of fix flick in and out.
    expect(toggles([1, 0, 0, 1, 1, 0, 1, 1].map((weight) => ({ weight, ellipse: null })))).toBe(4);
  });

  test("the run-length rule only drops: a stretch it leaves is unchanged and a dropped frame never comes back", () => {
    const rows = Array.from({ length: 30 }, (_, i) => good(i, i === 15 ? { after: 0.2 } : {}));
    const weights = gateWeights(rows, 30);
    expect(weights[15]).toBe(0);
    expect(weights[3]).toBe(1);
    expect(weights[27]).toBe(1);
    // A take shorter than the run is kept when every frame passes.
    expect(gateWeights([good(0), good(1), good(2)], 3)).toEqual([1, 1, 1]);
  });

  test("frames measured every other frame are interpolated", () => {
    const rows = [good(0), good(2, { after: 0.2 }), good(4), good(6), good(8), good(10), good(12)];
    const weights = gateWeights(rows, 13);
    expect(weights[1]).toBe(0);
    expect(weights[12]).toBe(1);
  });
});

describe("paste-back", () => {
  test("takes an ellipse around the face, feathered by a quarter of its size", () => {
    const e = pasteEllipse([100, 100, 200, 220]);
    expect(e).toEqual({ cx: 150, cy: 160 + PASTE.dy * 120, ax: PASTE.rx * 120, ay: PASTE.ry * 120, blur: 31 });
  });

  test("every frame gets the gate weight and the ellipse around the fixed face, held where it was missed", () => {
    const rows = [
      { i: 0, target: false } as FixRow,
      good(1),
      good(2, { fixed_box: undefined, box: [10, 10, 30, 40] }),
      { i: 3, target: false } as FixRow,
      good(4),
    ];
    const plan = compositePlan(measureOf(rows));
    expect(plan[0].ellipse).toBeNull();
    expect(plan[1].ellipse).toEqual(pasteEllipse([41, 21, 81, 71]));
    expect(plan[2].ellipse).toEqual(pasteEllipse([10, 10, 30, 40]));
    expect(plan[3].ellipse).toEqual(pasteEllipse([10, 10, 30, 40]));
    expect(plan.every((frame) => frame.weight >= 0 && frame.weight <= 1)).toBe(true);
  });
});

describe("who is whom", () => {
  const face = (box: [number, number, number, number], sims: Record<string, number>, extra: { yaw?: number; score?: number } = {}) => ({
    box,
    score: extra.score ?? 0.9,
    yaw: extra.yaw ?? 0,
    sims,
  });
  const take = (samples: TakeMeasure["samples"], height = 768): TakeMeasure => ({
    fps: 24,
    width: 1344,
    height,
    frames: samples.length,
    stride: 1,
    samples,
  });

  test("identifies cast by likeness to their sheet face, never by size or position", () => {
    // A large stranger on the left, Ana small on the right.
    const samples = Array.from({ length: 10 }, (_, i) => ({
      i,
      faces: [
        face([100, 100, 400, 500], { "ana:sheet": 0.08, "ben:sheet": 0.1 }),
        face([1000, 300, 1040, 350], { "ana:sheet": 0.62, "ben:sheet": 0.05 }),
      ],
    }));
    const { cast, unidentified } = analyzeTake(take(samples), [
      { id: "ana", name: "Ana", sheet: "ana:sheet" },
      { id: "ben", name: "Ben", sheet: "ben:sheet" },
    ]);
    expect(cast.map((c) => c.character)).toEqual(["ana"]);
    expect(cast[0].frames[0].box).toEqual([1000, 300, 1040, 350]);
    expect(cast[0].face_px.median).toBe(50);
    expect(cast[0].small).toBe(true);
    expect(cast[0].low).toBe(false);
    expect(unidentified).toBe(1);
  });

  test("reports melting frames, skipped profiles and low likeness", () => {
    const samples = Array.from({ length: 12 }, (_, i) => ({
      i,
      faces: [face([500, 100, 700, 350], { "ana:sheet": i === 6 ? 0.2 : 0.55 }, { yaw: i === 9 ? 0.6 : 0 })],
    }));
    const [ana] = analyzeTake(take(samples), [{ id: "ana", name: "Ana", sheet: "ana:sheet" }]).cast;
    expect(ana.melting).toEqual([6]);
    expect(ana.skipped.profile).toEqual([9]);
    expect(ana.small).toBe(false);
    expect(ana.low).toBe(true);
    expect(ana.likeness.worst_frame).toBe(6);
  });

  test("a face is small under the threshold at 768p, scaled to other frame sizes", () => {
    expect(isSmallFace(99, 768)).toBe(true);
    expect(isSmallFace(100, 768)).toBe(false);
    expect(isSmallFace(62, 480)).toBe(true);
    expect(isSmallFace(63, 480)).toBe(false);
  });

  test("optimal 1-to-1 matching avoids greedy misassignment when two cast scores are close", () => {
    // Track 1 (left) scores slightly higher for Ben (0.40) than Track 2 (right, 0.38),
    // but only Track 1 matches Ana (0.25 vs 0.05). Greedy would give Track 1 to Ben and
    // drop Track 2 (sum 0.40); optimal assigns Track 1 -> Ana, Track 2 -> Ben (sum 0.63).
    const samples = Array.from({ length: 6 }, (_, i) => ({
      i,
      faces: [
        face([100, 100, 220, 240], { "ana:sheet": 0.25, "ben:sheet": 0.4 }),
        face([600, 100, 720, 240], { "ana:sheet": 0.05, "ben:sheet": 0.38 }),
      ],
    }));
    const { cast } = analyzeTake(take(samples), [
      { id: "ana", name: "Ana", sheet: "ana:sheet" },
      { id: "ben", name: "Ben", sheet: "ben:sheet" },
    ]);
    const byId = Object.fromEntries(cast.map((c) => [c.character, c.frames[0].box]));
    expect(byId.ana).toEqual([100, 100, 220, 240]);
    expect(byId.ben).toEqual([600, 100, 720, 240]);
  });
});

test("the jobs run on this computer: a check on its own lane, a fix on Local", () => {
  expect(laneOf("face_check", "local")).toBe("faces");
  expect(laneOf("face_fix", "local")).toBe("local");
});

test("a database from before the face jobs is upgraded to queue them, keeping its jobs", () => {
  const db = new Database(":memory:");
  db.exec(getSchemaSql().replace("'motion_render', 'face_check', 'face_fix', ", "'motion_render', "));
  db.pragma("user_version = 1");
  db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', '/p', 'P', 'now')").run();
  db.prepare("INSERT INTO jobs (id, project_id, type, params_json, created_at) VALUES ('old', 'p', 'assemble', '{}', 'now')").run();
  expect(() =>
    db.prepare("INSERT INTO jobs (id, project_id, type, params_json, created_at) VALUES ('f', 'p', 'face_fix', '{}', 'now')").run(),
  ).toThrow();
  migrate(db);
  db.prepare("INSERT INTO jobs (id, project_id, type, params_json, created_at) VALUES ('f', 'p', 'face_fix', '{}', 'now')").run();
  expect(db.prepare("SELECT id FROM jobs ORDER BY id").all()).toEqual([{ id: "f" }, { id: "old" }]);
});

// --- the ops and jobs, with the face tool mocked ---

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/models/host", async (original) => ({
  ...(await original<typeof import("../src/server/models/host")>()),
  assertHostPackInstalled: async () => {},
}));
const toolCalls: Array<{ command: string; job: any }> = [];
/** What the mocked `fix` measures, frame by frame. */
let fixRows: FixRow[] = [];
/** What the mocked `measure` finds in every frame. */
let measuredFaces: TakeMeasure["samples"][number]["faces"] = [];
vi.mock("../src/server/media/face-tools", async (original) => ({
  ...(await original<typeof import("../src/server/media/face-tools")>()),
  facesPython: async () => "python",
  runFaceTool: async (options: { command: string; job: any }) => {
    toolCalls.push({ command: options.command, job: options.job });
    const job = options.job;
    if (options.command === "measure") {
      for (const video of job.videos) {
        const samples = Array.from({ length: Math.ceil(48 / job.stride) }, (_, k) => ({ i: k * job.stride, faces: measuredFaces }));
        await writeFile(video.out, JSON.stringify({ fps: 24, width: 160, height: 90, frames: 48, stride: job.stride, samples }));
      }
    } else if (options.command === "fix") {
      await copyFile(job.original, job.swapped);
      await writeFile(job.measure_out, JSON.stringify(measureOf(fixRows, 48)));
    } else if (options.command === "composite") {
      await copyFile(job.original, job.out);
    } else if (options.command === "contact") {
      await writeFile(job.out, "jpg");
    }
  },
}));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { getQueueWorker } = await import("../src/server/queue/worker");
const { currentTake, scanProject, findScannedShot } = await import("../src/server/project-fs/scan");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;
const shotId = crypto.randomUUID();
const heroId = crypto.randomUUID();
const shotPath = "scenes/01-intro/shots/01-meet";
const original = `${shotPath}/takes/take-01.mp4`;
const sha = async (relative: string) =>
  createHash("sha256")
    .update(await readFile(join(root, ...relative.split("/"))))
    .digest("hex");

async function ui(op: string, input: object) {
  const reply = await projectOp(projectId, op, input);
  return { status: reply.status, body: reply.ok ? reply.result : { error: reply.error?.message } };
}

async function settle(id: string) {
  for (let tries = 0; tries < 300; tries++) {
    await getQueueWorker().tick();
    const row = db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(id) as { status: string; error: string | null };
    if (["done", "failed", "canceled"].includes(row.status)) return row;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Job ${id} did not finish.`);
}

describe("face_check and face_fix", () => {
  beforeEach(async () => {
    toolCalls.length = 0;
    // Hero is the right-hand face, the stranger the larger one on the left.
    measuredFaces = [
      { box: [10, 5, 70, 85], score: 0.9, yaw: 0, sims: { [`${heroId}:sheet`]: 0.05 } },
      { box: [100, 20, 140, 70], score: 0.9, yaw: 0, sims: { [`${heroId}:sheet`]: 0.5 } },
    ];
    fixRows = Array.from({ length: 48 }, (_, i) => good(i, i === 20 ? { after: 0.1 } : {}));
    db = new Database(":memory:");
    db.exec(getSchemaSql());
    db.prepare(
      `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at, models_dir) VALUES ('local-comfy', 'Local ComfyUI', 'local', 'http://127.0.0.1:8188', 1, 'connected', ?, 'C:/ComfyUI/models')`,
    ).run(new Date().toISOString());
    db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
      JSON.stringify({ connection_id: "local-comfy" }),
    );
    root = await mkdtemp(join(tmpdir(), "valryn-faces-"));
    projectId = crypto.randomUUID();
    await mkdir(join(root, shotPath, "takes"), { recursive: true });
    await mkdir(join(root, "characters", "hero", "images"), { recursive: true });
    await writeFile(
      join(root, "valryn.json"),
      JSON.stringify({
        format: 1,
        id: projectId,
        name: "Faces Film",
        aspect_ratio: "16:9",
        video_quality: "768p",
        image_quality: "1080p",
        style_preset: "cinematic",
      }),
    );
    await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
    await writeFile(join(root, shotPath, "shot.json"), JSON.stringify({ id: shotId, duration_s: 2 }));
    await writeFile(
      join(root, "characters", "hero", "character.json"),
      JSON.stringify({ id: heroId, name: "Hero", favorite: "images/sheet-01.png" }),
    );
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=64x64",
      "-frames:v",
      "1",
      join(root, "characters", "hero", "images", "sheet-01.png"),
    ]);
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=160x90:r=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=300:sample_rate=32000",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      join(root, ...original.split("/")),
    ]);
    await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  });

  afterEach(async () => {
    getQueueWorker().stopPolling();
    await getQueueWorker().whenIdle();
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  test("face_fix lands a new take, gated frame by frame and pasted back around the face only, pinned, the original untouched", async () => {
    const before = await sha(original);
    const queued = await ui("face_fix", { character: "Hero", shots: [shotId] });
    expect(queued).toMatchObject({
      status: 200,
      body: { source: "sheet", provider: "local", estimate_usd: 0, shots: [{ status: "queued", take: original }] },
    });
    const [jobId] = queued.body.job_ids;
    const job = db
      .prepare(`SELECT type, json_extract(params_json, '$.routing.provider') AS provider FROM jobs WHERE id = ?`)
      .get(jobId) as { type: string; provider: string };
    expect(job).toEqual({ type: "face_fix", provider: "local" });
    expect(await settle(jobId)).toMatchObject({ status: "done", error: null });

    // The fix swapped the face the sheet matches, and the composite was told which frames to keep and where.
    const fix = toolCalls.find((call) => call.command === "fix")!;
    expect(fix.job).toMatchObject({ codeformer_mix: CODEFORMER_MIX, steady: STEADY });
    expect(fix.job.target_refs).toEqual([join(root, "characters", "hero", "images", "sheet-01.png")]);
    const composite = toolCalls.filter((call) => call.command === "composite");
    expect(composite).toHaveLength(1);
    const frames = composite[0].job.frames as Array<{ weight: number; ellipse: unknown }>;
    expect(frames).toHaveLength(48);
    expect(frames[20].weight).toBe(0);
    for (let i = 19; i <= 21; i++) expect(frames[i].weight).toBeLessThan(0.12);
    expect(frames[5]).toEqual({ weight: 1, ellipse: pasteEllipse([41, 21, 81, 71]) });
    expect(composite[0].job.original).toBe(join(root, ...original.split("/")));

    const result = (await ui("wait_for_jobs", { job_ids: [jobId], timeout_seconds: 1 })).body.jobs[0].result;
    expect(result).toMatchObject({ parent: original, character: heroId, small: false, pinned: true });
    expect(result.kept_pct).toBeLessThan(100);
    expect(result.toggles).toBe(2);
    const fixed = result.path as string;
    expect(fixed).toMatch(new RegExp(`^${shotPath}/takes/`));
    const sidecar = JSON.parse(await readFile(join(root, ...fixed.replace(/\.mp4$/, ".json").split("/")), "utf8"));
    expect(sidecar).toMatchObject({
      prompt_mode: "face_fix",
      parent: original,
      settings: { character: heroId, source_kind: "sheet" },
      cost: { usd: 0, basis: "measured" },
    });
    expect(await sha(original)).toBe(before);
    expect(db.prepare("SELECT cost_usd, cost_basis FROM jobs WHERE id = ?").get(jobId)).toEqual({ cost_usd: 0, cost_basis: "measured" });

    // Pinned, so it plays; unpinned, the original is current again: a fix is never current by being newest.
    let scan = await scanProject(root);
    expect(currentTake(findScannedShot(scan, shotId)!.shot)?.path).toBe(fixed);
    await ui("pin_take", { shot_id: shotId, take: null });
    scan = await scanProject(root);
    expect(currentTake(findScannedShot(scan, shotId)!.shot)?.path).toBe(original);

    // Asked again, the shot already has this character's fix.
    expect((await ui("face_fix", { character: "Hero", shots: [shotId] })).body.shots[0]).toMatchObject({ status: "exists", path: fixed });

    // A call's own CodeFormer mix reaches the script and is recorded with the fix.
    await ui("pin_take", { shot_id: shotId, take: fixed });
    const again = await ui("face_fix", { character: "Hero", shots: [shotId], rerender: true, codeformer_mix: 0.3 });
    expect(await settle(again.body.job_ids[0])).toMatchObject({ status: "done", error: null });
    expect(toolCalls.filter((call) => call.command === "fix").at(-1)!.job.codeformer_mix).toBe(0.3);
    const refixed = (await ui("wait_for_jobs", { job_ids: again.body.job_ids, timeout_seconds: 1 })).body.jobs[0].result.path as string;
    const refixedSidecar = JSON.parse(await readFile(join(root, ...refixed.replace(/\.mp4$/, ".json").split("/")), "utf8"));
    expect(refixedSidecar.settings.codeformer_mix).toBe(0.3);
    expect((await ui("face_fix", { character: "Hero", shots: [shotId], codeformer_mix: 2 })).status).toBe(400);
  });

  test("face_fix refuses face_source when the character file names none", async () => {
    const refused = await ui("face_fix", { character: "Hero", shots: [shotId], source: "face_source" });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/face_source/);
  });

  test("face_check looks for the cast a shot lists alone, unless characters are named", async () => {
    const villainId = crypto.randomUUID();
    await mkdir(join(root, "characters", "villain", "images"), { recursive: true });
    await writeFile(
      join(root, "characters", "villain", "character.json"),
      JSON.stringify({ id: villainId, name: "Villain", favorite: "images/sheet-01.png" }),
    );
    await copyFile(
      join(root, "characters", "hero", "images", "sheet-01.png"),
      join(root, "characters", "villain", "images", "sheet-01.png"),
    );
    await writeFile(
      join(root, shotPath, "shot.json"),
      JSON.stringify({ id: shotId, duration_s: 2, cast: { characters: ["Hero"], locations: [], objects: [] } }),
    );
    // The stranger on the left looks enough like Villain to be taken for him.
    measuredFaces = [
      { box: [10, 5, 70, 85], score: 0.9, yaw: 0, sims: { [`${heroId}:sheet`]: 0.05, [`${villainId}:sheet`]: 0.4 } },
      { box: [100, 20, 140, 70], score: 0.9, yaw: 0, sims: { [`${heroId}:sheet`]: 0.5, [`${villainId}:sheet`]: 0.05 } },
    ];
    const check = async (input: object) => {
      const queued = await ui("face_check", { shots: [shotId], contact_sheets: false, ...input });
      expect(await settle(queued.body.job_id)).toMatchObject({ status: "done" });
      return (await ui("wait_for_jobs", { job_ids: [queued.body.job_id], timeout_seconds: 1 })).body.jobs[0].result.shots[0].cast.map(
        (c: { character: string }) => c.character,
      );
    };
    expect(await check({})).toEqual([heroId]);
    expect((await check({ characters: ["Villain", "Hero"] })).sort()).toEqual([heroId, villainId].sort());
    // exclude_characters skips named characters even when listed in shot.json.
    await writeFile(
      join(root, shotPath, "shot.json"),
      JSON.stringify({ id: shotId, duration_s: 2, cast: { characters: ["Hero", "Villain"], locations: [], objects: [] } }),
    );
    expect(await check({ exclude_characters: ["Villain"] })).toEqual([heroId]);
  });

  test("face_fix leaves take unpinned when min_kept_pct or max_toggles guard trips, and preserves muted_on across face_fix chain", async () => {
    // Fix with max_toggles: 1 (default fixRows produces 2 toggles): lands on disk, stays unpinned.
    const guarded = await ui("face_fix", { character: "Hero", shots: [shotId], max_toggles: 1 });
    expect(await settle(guarded.body.job_ids[0])).toMatchObject({ status: "done", error: null });
    const guardResult = (await ui("wait_for_jobs", { job_ids: guarded.body.job_ids, timeout_seconds: 1 })).body.jobs[0].result;
    expect(guardResult.pinned).toBe(false);
    expect(guardResult.unpinned_reason).toMatch(/toggles 2 exceeds max_toggles 1/);
    expect(currentTake(findScannedShot(await scanProject(root), shotId)!.shot)?.path).toBe(original);
    // Exact probed fps is passed to fix and composite, and ffmpeg to measure.
    expect(toolCalls.find((c) => c.command === "measure")!.job.ffmpeg).toBeTruthy();
    expect(toolCalls.find((c) => c.command === "fix")!.job.fps).toBe(24);
    expect(toolCalls.find((c) => c.command === "composite")!.job.fps).toBe(24);

    // Pinning the face_fix take keeps muted_on valid (audio is copied untouched), while still flagging takes_not_passed.
    const itemId = crypto.randomUUID();
    await writeFile(
      join(root, "cut.json"),
      JSON.stringify({
        edit: [{ id: itemId, shot: shotId, mute: true, muted_on: original }],
      }),
    );
    await ui("pin_take", { shot_id: shotId, take: guardResult.path });
    const cut = (await ui("get_cut", {})).body.timeline;
    expect(cut.issues).toEqual([]);
    expect(cut.takes_not_passed.map((t: { path: string }) => t.path)).toEqual([guardResult.path]);
  });

  test("face_check reports each cast member it identifies, writes a contact sheet for low likeness, and keeps its measurements", async () => {
    const queued = await ui("face_check", { stride: 2 });
    expect(queued).toMatchObject({ status: 200, body: { status: "queued", takes: 1, cast: ["Hero"] } });
    expect(await settle(queued.body.job_id)).toMatchObject({ status: "done" });
    const result = (await ui("wait_for_jobs", { job_ids: [queued.body.job_id], timeout_seconds: 1 })).body.jobs[0].result;
    const [shot] = result.shots;
    expect(shot).toMatchObject({ shot_id: shotId, take: original, unidentified_faces: 1 });
    expect(shot.cast[0]).toMatchObject({ character: heroId, face_px: { median: 50 }, likeness: { mean: 50 }, low: true, small: false });
    expect(shot.cast[0].frames[0].box).toEqual([100, 20, 140, 70]);
    expect(result.low).toEqual([{ shot_id: shotId, take: original, character: heroId, likeness: 50 }]);
    expect(existsSync(join(root, ...result.contact_sheets[heroId].split("/")))).toBe(true);
    expect(existsSync(join(root, ...result.report.split("/")))).toBe(true);
    expect(toolCalls.filter((call) => call.command === "measure")).toHaveLength(1);

    // Asked again with nothing changed, the take is not measured again.
    const again = await ui("face_check", { stride: 2 });
    expect(await settle(again.body.job_id)).toMatchObject({ status: "done" });
    expect(toolCalls.filter((call) => call.command === "measure")).toHaveLength(1);
    expect((await readdir(join(root, ".valryn", "faces", "measure"))).length).toBe(1);
  });
});

// --- the real composite step, when a face-tools Python is named ---

const python = process.env.VALRYN_FACES_PYTHON;
test.skipIf(!python)(
  "composite takes only the weighted ellipse from the fix and every other pixel, and the sound, from the original",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "valryn-faces-px-"));
    try {
      const orig = join(dir, "orig.mp4"),
        fixed = join(dir, "fixed.mkv"),
        out = join(dir, "out.mp4"),
        job = join(dir, "job.json");
      // The sound ends a little before the picture, as a take's AAC often does.
      await run("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-t",
        "0.5",
        "-i",
        "color=c=0x202020:s=160x96:r=24",
        "-f",
        "lavfi",
        "-t",
        "0.4",
        "-i",
        "sine=frequency=300:sample_rate=32000",
        "-c:v",
        "libx264",
        "-crf",
        "0",
        "-pix_fmt",
        "yuv444p",
        "-c:a",
        "aac",
        orig,
      ]);
      await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0xe0e0e0:s=160x96:r=24", "-t", "0.5", "-c:v", "ffv1", fixed]);
      const ellipse = { cx: 80, cy: 48, ax: 20, ay: 25, blur: 1 };
      const frames = Array.from({ length: 12 }, (_, i) => ({ weight: i < 6 ? 1 : 0, ellipse }));
      await writeFile(job, JSON.stringify({ ffmpeg: "ffmpeg", original: orig, swapped: fixed, out, frames }));
      await run(python!, ["-I", join(process.cwd(), "scripts", "faces.py"), "composite", job]);
      const pixel = async (frame: number, x: number, y: number) => {
        const { stdout } = await run(
          "ffmpeg",
          [
            "-v",
            "error",
            "-i",
            out,
            "-vf",
            `select=eq(n\\,${frame}),format=gray,crop=1:1:${x}:${y}`,
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "-",
          ],
          { encoding: "buffer" },
        );
        return (stdout as Buffer)[0];
      };
      expect(await pixel(2, 80, 48)).toBeGreaterThan(200); // inside the ellipse, a kept frame: the fix
      expect(await pixel(2, 10, 10)).toBeLessThan(60); // outside it: the original
      expect(await pixel(9, 80, 48)).toBeLessThan(60); // a dropped frame: the original everywhere
      const { stdout } = await run("ffprobe", [
        "-v",
        "error",
        "-select_streams",
        "a",
        "-show_entries",
        "stream=codec_type",
        "-of",
        "csv=p=0",
        out,
      ]);
      expect(stdout.trim()).toBe("audio");
      // Every frame of the original, none cut to the sound's length.
      const counted = await run("ffprobe", [
        "-v",
        "error",
        "-count_frames",
        "-select_streams",
        "v",
        "-show_entries",
        "stream=nb_read_frames",
        "-of",
        "csv=p=0",
        out,
      ]);
      expect(Number(counted.stdout.trim())).toBe(12);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!python)(
  "smoothed points stay within max_drift of the detected ones on a fast move",
  async () => {
    // A jump of 20 px in one frame: the One Euro filter alone lags it by more than 1.5 px; max_drift holds it.
    const code = [
      "import sys, json, numpy as np",
      `sys.path.insert(0, ${JSON.stringify(join(process.cwd(), "scripts"))})`,
      "import faces as F",
      "seq = [np.array([0.0 if k < 10 else 20.0, 5.0], np.float32) for k in range(20)]",
      "drift = lambda out: float(max(np.abs(o - s).max() for o, s in zip(out, seq)))",
      "print(json.dumps([drift(F.steady_points(seq, 24, 1.2, 0.04)), drift(F.steady_points(seq, 24, 1.2, 0.04, 1.5))]))",
    ].join("\n");
    const { stdout } = await run(python!, ["-I", "-c", code]);
    const [free, held] = JSON.parse(stdout.trim().split("\n").at(-1)!) as number[];
    expect(free).toBeGreaterThan(1.5);
    expect(held).toBeLessThanOrEqual(1.5 + 1e-4);
    expect(STEADY.points.max_drift).toBe(1.5);
  },
  60_000,
);
