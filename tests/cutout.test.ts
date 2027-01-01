import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Background removal in the editor and Continue shot, against real FFmpeg:
  BiRefNet's matte (ComfyUI stubbed by the frames it would save) joined with
  the untouched take into a transparent cutout that lands beside it, the
  cutout used over a backdrop with the take's sound kept, and a new shot
  opening on a take's last frame. FAL and ComfyUI are never called.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut, assembleCut } = await import("../src/server/project-fs/cut");
const { videoMatte } = await import("../src/server/queue/media/matte");
const { buildBiRefNetMatteGraph } = await import("../src/server/comfy/graphs/birefnet");
const { scanProject } = await import("../src/server/project-fs/scan");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;
const ids = { shot: crypto.randomUUID(), next: crypto.randomUUID(), hero: crypto.randomUUID() };
const shotDir = () => join(root, "scenes", "01-intro", "shots", "01-door");
const TAKE = "scenes/01-intro/shots/01-door/takes/take-01.mp4";

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-cutout-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Cutout Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(shotDir(), "takes"), { recursive: true });
  await mkdir(join(root, "scenes", "01-intro", "shots", "02-hall"), { recursive: true });
  await mkdir(join(root, "characters", "hero"), { recursive: true });
  await writeFile(join(root, "characters", "hero", "character.json"), JSON.stringify({ id: ids.hero, name: "Hero" }));
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(
    join(shotDir(), "shot.json"),
    JSON.stringify({ id: ids.shot, duration_s: 2, description: "Door", cast: { characters: ["Hero"], locations: [], objects: [] } }),
  );
  await writeFile(
    join(root, "scenes", "01-intro", "shots", "02-hall", "shot.json"),
    JSON.stringify({ id: ids.next, duration_s: 2, description: "Hall" }),
  );
  // Blue for its first second, red for its last; a 440 Hz tone throughout.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=24:d=1",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=160x90:r=24:d=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=32000",
    "-filter_complex",
    "[0:v][1:v]concat=n=2:v=1[v]",
    "-map",
    "[v]",
    "-map",
    "2:a",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    join(shotDir(), "takes", "take-01.mp4"),
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

/** One pixel's RGBA at a time and place, from the frame as decoded with its alpha. */
async function pixel(file: string, at: number, x: number, y: number): Promise<number[]> {
  const decoder = file.endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : [];
  const { stdout } = (await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-ss",
      String(at),
      ...decoder,
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      `crop=1:1:${x}:${y},format=rgba`,
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer" } as never,
  )) as unknown as { stdout: Buffer };
  return [...stdout];
}

/** An op through /api/ops, answered as its result, or `{ error }` when refused. */
async function op(name: string, input: object) {
  const reply = await projectOp(projectId, name, input);
  return { status: reply.status, body: reply.ok ? reply.result : { error: reply.error?.message } };
}

test("the BiRefNet graph is the template's nodes over the take's frames, saving only the matte", () => {
  const graph = buildBiRefNetMatteGraph({ video: "take.mp4", prefix: "valryn/m" });
  expect(Object.values(graph).map((node: any) => node.class_type)).toEqual([
    "LoadVideo",
    "GetVideoComponents",
    "LoadBackgroundRemovalModel",
    "RemoveBackground",
    "MaskToImage",
    "SaveImage",
  ]);
  expect(graph["3"].inputs.bg_removal_name).toBe("birefnet_v2_dis5k_bf16.safetensors");
  expect(graph["4"].inputs).toEqual({ bg_removal_model: ["3", 0], image: ["2", 0] });
});

/** A Local job whose ComfyUI saves a matte that keeps the left half of each of the take's 48 frames. */
function localHooks() {
  return {
    db,
    root,
    signal: new AbortController().signal,
    job: { id: crypto.randomUUID(), project_id: projectId } as any,
    params: { routing: { schema_version: 2, provider: "local", connection_id: "local", model_id: "birefnet" }, source: TAKE } as any,
    progress: () => {},
    assertLive: () => {},
    falKey: () => "unused",
    recordRequest: () => {},
    download: async () => {},
    setFalCost: () => {},
    comfy: async (graph: Record<string, any>, into: string) => {
      expect(graph["1"].inputs.file).toContain(TAKE);
      const files: string[] = [];
      for (let index = 0; index < 48; index++) {
        const file = join(into, `${String(index).padStart(6, "0")}.png`);
        await run("ffmpeg", [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=160x90",
          "-vf",
          "drawbox=x=0:y=0:w=80:h=90:color=white:t=fill",
          "-frames:v",
          "1",
          file,
        ]);
        files.push(file);
      }
      return files;
    },
  };
}

test("a local cutout joins the model's matte with the untouched take and lands beside it as a transparent take", async () => {
  const result = await videoMatte.run(localHooks() as never);
  expect(result.output_path).toBe("scenes/01-intro/shots/01-door/takes/take-02.webm");
  const sidecar = JSON.parse(await readFile(join(shotDir(), "takes", "take-02.json"), "utf8"));
  expect(sidecar).toMatchObject({
    kind: "video",
    role: "take",
    prompt_mode: "remove_bg",
    parent: TAKE,
    has_alpha: true,
    provider: "local",
    cost: { usd: 0, basis: "measured" },
  });
  // The take's own pixels where the matte is white, transparent where it is black.
  const kept = await pixel(join(root, result.output_path), 0.5, 20, 45);
  expect(kept[2]).toBeGreaterThan(200);
  expect(kept[3]).toBeGreaterThan(240);
  expect((await pixel(join(root, result.output_path), 0.5, 140, 45))[3]).toBeLessThan(15);
  // It is never the shot's current take.
  const shot = (await scanProject(root)).scenes[0].shots[0];
  const { currentTake } = await import("../src/server/project-fs/scan");
  expect(currentTake(shot)?.path).toBe(TAKE);
}, 60_000);

test.each([
  ["ends before", "atrim=end=1"],
  ["runs past", "apad=whole_dur=3"],
])(
  "a take whose sound %s its picture is cut out at the picture's length",
  async (_name, sound) => {
    const take = join(root, TAKE);
    await run("ffmpeg", ["-v", "error", "-i", take, "-map", "0", "-c:v", "copy", "-af", sound, `${take}.mp4`]);
    await rename(`${take}.mp4`, take);
    const { output_path } = await videoMatte.run(localHooks() as never);
    const probe = ["-v", "error", "-count_packets", "-show_entries", "stream=codec_type,nb_read_packets:format=duration", "-of", "json"];
    const { streams, format } = JSON.parse((await run("ffprobe", [...probe, join(root, output_path)])).stdout);
    expect(streams.map((stream: any) => stream.codec_type).sort()).toEqual(["audio", "video"]);
    expect(Number(streams.find((stream: any) => stream.codec_type === "video").nb_read_packets)).toBe(48);
    expect(Number(format.duration)).toBeCloseTo(2, 1);
  },
  60_000,
);

/** A cutout of the take as remove_background leaves it: a red square on transparency, its sidecar naming the take. */
async function makeCutout() {
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red@1.0:s=160x90:r=24:d=2,format=rgba,geq=r=255:g=0:b=0:a='if(lt(abs(X-80),20)*lt(abs(Y-45),20),255,0)'",
    "-c:v",
    "libvpx-vp9",
    "-pix_fmt",
    "yuva420p",
    "-auto-alt-ref",
    "0",
    join(shotDir(), "takes", "take-02.webm"),
  ]);
  await writeFile(
    join(shotDir(), "takes", "take-02.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "take",
      origin: "valryn",
      created_at: new Date().toISOString(),
      prompt_mode: "remove_bg",
      parent: TAKE,
      has_alpha: true,
    }),
  );
}

test("use_cutout lays the cutout over a backdrop in place of the take's picture, and the take's sound plays on", async () => {
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: ids.shot, shot: ids.shot }] }));
  expect((await op("use_cutout", { item_id: ids.shot })).body.error).toContain(
    'remove_background({media: "scenes/01-intro/shots/01-door/takes/take-01.mp4"})',
  );
  await makeCutout();
  expect((await resolveCut(root)).items[0].cutout).toBe("scenes/01-intro/shots/01-door/takes/take-02.webm");
  // Asking to cut it again returns the one there is.
  expect((await op("remove_background", { media: TAKE })).body).toMatchObject({
    status: "exists",
    path: "scenes/01-intro/shots/01-door/takes/take-02.webm",
  });

  const used = await op("use_cutout", { item_id: ids.shot, backdrop: { color: "#00FF00" } });
  expect(used.status).toBe(200);
  const cut = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
  expect(cut.edit[0].backdrop).toEqual({ color: "#00FF00" });
  expect(cut.layers).toMatchObject({
    overlay: [{ path: "scenes/01-intro/shots/01-door/takes/take-02.webm", start_s: 0, in_s: 0, duration_s: 2 }],
  });
  const film = await assembleCut(root);
  const file = join(root, film.path);
  // Green backdrop at the edge where blue was, the red cutout in the middle.
  const [r, g, b] = await pixel(file, 0.5, 5, 5);
  expect(g).toBeGreaterThan(200);
  expect(r + b).toBeLessThan(60);
  const { stdout: size } = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height",
    "-of",
    "csv=p=0",
    file,
  ]);
  const [width, height] = size.trim().split(",").map(Number);
  expect((await pixel(file, 0.5, Math.round(width / 2), Math.round(height / 2)))[0]).toBeGreaterThan(200);
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-i", file, "-af", "volumedetect", "-f", "null", "-"]);
  expect(Number(/mean_volume: (-?[\d.]+) dB/.exec(stderr)![1])).toBeGreaterThan(-40);
  expect((await op("update_item", { item_id: ids.shot, backdrop: null })).status).toBe(200);
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).edit[0].backdrop).toBeUndefined();
}, 60_000);

test("remove_background is refused on Modal, and on FAL the agent must accept a cost that is unknown before it runs", async () => {
  db.prepare(`INSERT INTO backends (id, name, kind, url, is_active) VALUES ('modal-1', 'Modal', 'modal', 'https://x.modal.run', 1)`).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  expect((await op("remove_background", { media: TAKE })).body.error).toContain("cannot run it on Modal");
  db.prepare(`INSERT INTO backends (id, name, kind, url, is_active) VALUES ('fal-1', 'FAL', 'fal', 'https://fal.ai', 0)`).run();
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "fal-1" }),
  );
  const refused = await op("remove_background", { media: TAKE });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain("allow_unknown_cost");
  expect((await op("remove_background", { media: TAKE, allow_unknown_cost: true })).body).toMatchObject({
    status: "queued",
    provider: "fal",
    estimate_usd: null,
  });
  const job = db.prepare(`SELECT type, params_json FROM jobs`).get() as { type: string; params_json: string };
  expect(job.type).toBe("video_matte");
  expect(JSON.parse(job.params_json).routing.model_id).toBe("fal-ai/birefnet/v2/video");
});

test("continue_shot adds a shot right after, opening on the take's last frame with the same cast, and renders nothing", async () => {
  const made = await op("continue_shot", { take_id: TAKE });
  expect(made.status).toBe(200);
  const scan = await scanProject(root);
  expect(scan.scenes[0].shots.map((shot) => shot.data.description)).toEqual(["Door", "Door (continued)", "Hall"]);
  const added = scan.scenes[0].shots[1];
  expect(added.data.conditioning).toEqual({ mode: "start", start: "storyboards/opening-01.png" });
  expect(added.data.cast).toEqual({ characters: ["Hero"], locations: [], objects: [] });
  expect(added.data.duration_s).toBe(2);
  const sidecar = JSON.parse(await readFile(join(root, added.path, "storyboards", "opening-01.json"), "utf8"));
  expect(sidecar).toMatchObject({ kind: "image", role: "opening", parent: TAKE });
  // The take ends red: the opening frame is its last frame, not its first.
  const [r, , b] = await pixel(join(root, added.path, "storyboards", "opening-01.png"), 0, 80, 45);
  expect(r).toBeGreaterThan(200);
  expect(b).toBeLessThan(60);
  expect(await readdir(join(root, added.path))).not.toContain("takes");
  expect((db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
});
