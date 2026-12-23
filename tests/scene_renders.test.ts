import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Scene renders: one stretch of the cut rendered on its own into
  exports/scenes/, with its edit, layers, subtitles and mix, and the film
  joined from them, rendering only the stretches that changed. Three scenes
  of one 2 s shot each, red, green and blue, under one music cue and a line of
  subtitles crossing the first cut.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut, assembleCut, sceneChunks, sceneRenders, planCut } = await import("../src/server/project-fs/cut");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;
const scenes: string[] = [];

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-scene-renders-"));
  projectId = crypto.randomUUID();
  scenes.length = 0;
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  for (const [index, color, hz] of [
    [1, "red", 300],
    [2, "green", 500],
    [3, "blue", 700],
  ] as const) {
    const folder = join(root, "scenes", `0${index}-part`);
    const id = crypto.randomUUID();
    scenes.push(id);
    await mkdir(join(folder, "shots", "01-a", "takes"), { recursive: true });
    await writeFile(join(folder, "scene.json"), JSON.stringify({ id, name: `Part ${index}` }));
    await writeFile(
      join(folder, "shots", "01-a", "shot.json"),
      JSON.stringify({ id: crypto.randomUUID(), duration_s: 2, description: color }),
    );
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=320x180:r=24`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${hz}:sample_rate=48000`,
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      join(folder, "shots", "01-a", "takes", "take-01.mp4"),
    ]);
  }
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=1000:sample_rate=48000",
    "-t",
    "6",
    join(root, "cut", "audio", "music.wav"),
  ]);
  await mkdir(join(root, "subtitles"), { recursive: true });
  await writeFile(join(root, "subtitles", "en.srt"), "1\n00:00:01,500 --> 00:00:02,500\nAcross the cut.\n");
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
}, 60_000);

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

const op = async (name: string, input: object = {}) => {
  const answer = await projectOp(projectId, name, input);
  expect(answer.ok, `${name}: ${JSON.stringify(answer.error)}`).toBe(true);
  return answer.result;
};
const sidecar = async (relative: string) => JSON.parse(await readFile(join(root, relative.replace(/\.mp4$/, ".json")), "utf8"));
/** One decoded frame as raw RGB bytes, to compare pictures exactly. */
const frameBytes = async (relative: string, at: number) =>
  (
    await run(
      "ffmpeg",
      ["-v", "error", "-ss", String(at), "-i", join(root, relative), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
    )
  ).stdout;
const length = async (relative: string) =>
  Number((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(root, relative)])).stdout);

test("a dissolve, a take playing straight on or a layer clip over a cut joins scenes into one stretch; a title belongs to the scene beside it", async () => {
  const timeline = await resolveCut(root);
  const [a, b, c] = timeline.items.map((item) => item.edit as { shot: string });
  expect(sceneChunks(timeline).map((chunk) => chunk.scenes)).toEqual([[scenes[0]], [scenes[1]], [scenes[2]]]);

  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ title: "Opening", duration_s: 1 }, a, { ...b, dissolve_s: 0.5 }, c] }));
  const dissolved = sceneChunks(await resolveCut(root));
  expect(dissolved.map((chunk) => [chunk.first, chunk.last, chunk.scenes])).toEqual([
    [0, 2, [scenes[0], scenes[1]]],
    [3, 3, [scenes[2]]],
  ]);

  // A layer clip over the cut into the third scene holds it to the second.
  await mkdir(join(root, "cut", "overlays"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=white:s=64x64",
    "-frames:v",
    "1",
    join(root, "cut", "overlays", "logo.png"),
  ]);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [a, b, c],
      layers: { overlay: [{ id: crypto.randomUUID(), path: "cut/overlays/logo.png", start_s: 3.5, duration_s: 1 }] },
    }),
  );
  expect(sceneChunks(await resolveCut(root)).map((chunk) => chunk.scenes)).toEqual([[scenes[0]], [scenes[1], scenes[2]]]);
  // The plan lists the stretches, so the agent knows what a scene render will hold.
  expect((await planCut(root)).scene_chunks.map((chunk) => chunk.scenes)).toEqual([[scenes[0]], [scenes[1], scenes[2]]]);
});

test("a scene render is its stretch of the film; the film joins it unchanged and renders only what changed", async () => {
  await op("add_cue", { kind: "music", path: "cut/audio/music.wav", start_s: 0 });
  await op("set_subtitles", { path: "subtitles/en.srt" });

  const second = await assembleCut(root, undefined, {}, [scenes[1]]);
  expect(second.path).toMatch(/^exports\/scenes\/Film-02-part-\d{8}-\d{6}\.mp4$/);
  expect(await length(second.path)).toBeCloseTo(2, 1);
  const own = (await sidecar(second.path)).settings.scene_render;
  expect(own).toMatchObject({ scenes: [scenes[1]], film_from_s: 2, film_to_s: 4 });
  // The line crossing into it is cut to its first half second, on the render's own clock.
  expect(second.subtitle_cues).toBe(1);

  const film = await assembleCut(root);
  expect(film.path).toMatch(/^exports\/Film-\d{8}-\d{6}(-\d\d)?\.mp4$/);
  expect(film.scene_renders.map((entry) => [entry.scenes, entry.reused])).toEqual([
    [[scenes[0]], false],
    [[scenes[1]], true],
    [[scenes[2]], false],
  ]);
  expect(film.scene_renders[1].path).toBe(second.path);
  expect(await length(film.path)).toBeCloseTo(6, 1);
  // The picture is the scene render's own, copied: the same frame decodes from both.
  expect((await frameBytes(film.path, 3)).equals(await frameBytes(second.path, 1))).toBe(true);
  // The joined film decodes cleanly from end to end.
  expect((await run("ffmpeg", ["-v", "error", "-i", join(root, film.path), "-f", "null", "-"])).stderr).toBe("");

  // A trim in the last scene renders only that scene again; the others are joined as they were.
  const items = (await resolveCut(root)).items;
  await op("trim", { item_id: items[2].item_id, out_s: 1.5 });
  const again = await assembleCut(root);
  expect(again.scene_renders.map((entry) => entry.reused)).toEqual([true, true, false]);
  expect(await length(again.path)).toBeCloseTo(5.5, 1);

  // Every render knows whether it is still what the cut plays; the last scene's older render no longer is.
  const now = await sceneRenders(root, await resolveCut(root));
  const byPath = new Map(now.map((entry) => [entry.path, entry]));
  expect(byPath.get(film.scene_renders[2].path)?.current).toBe(false);
  expect(byPath.get(again.scene_renders[2].path)?.current).toBe(true);
  expect(byPath.get(second.path)?.current).toBe(true);
}, 240_000);

test("a scene render of a scene joined to the next by a dissolve brings both; an unknown or skipped scene is refused before queuing", async () => {
  const [a, b, c] = (await resolveCut(root)).items.map((item) => item.edit as { shot: string });
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [a, b, { ...c, dissolve_s: 0.5 }], skip_scenes: [] }));
  const joined = await assembleCut(root, undefined, {}, [scenes[1]]);
  expect(joined.path).toMatch(/^exports\/scenes\/Film-02-part-to-03-part-/);
  expect((await sidecar(joined.path)).settings.scene_render.scenes).toEqual([scenes[1], scenes[2]]);

  const unknown = await projectOp(projectId, "assemble", { cut: true, scenes: ["no-such-scene"] });
  expect(unknown.ok).toBe(false);
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [a, b, c], skip_scenes: [scenes[0]] }));
  const skipped = await projectOp(projectId, "assemble", { cut: true, scenes: [scenes[0]] });
  expect(skipped.ok).toBe(false);
  expect(JSON.stringify(skipped.error)).toMatch(/skipped/);
}, 120_000);

test("a layer clip that ends a rounding past a cut is left out of the next scene render, whose own layer still shows", async () => {
  await mkdir(join(root, "cut", "overlays"), { recursive: true });
  for (const [name, color] of [
    ["before", "yellow"],
    ["own", "white"],
  ]) {
    // 26 frames, in a file that gives its length as 1.084 s: a sliver past 1.0833 s holds no frame.
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=320x180:r=24`,
      "-frames:v",
      "26",
      "-c:v",
      "libvpx-vp9",
      join(root, "cut", "overlays", `${name}.webm`),
    ]);
  }
  const [a, b, c] = (await resolveCut(root)).items.map((item) => item.edit as { shot: string });
  // 1.0000033 s from 1 s runs 3.3 microseconds into the second scene, as a length written to five decimals does.
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [a, b, c],
      layers: {
        graphics: [
          { id: crypto.randomUUID(), path: "cut/overlays/before.webm", start_s: 1, in_s: 2 / 24, duration_s: 1.0000033, fit: "cover" },
          { id: crypto.randomUUID(), path: "cut/overlays/own.webm", start_s: 2, duration_s: 1, fit: "cover" },
        ],
      },
    }),
  );
  const second = await assembleCut(root, undefined, {}, [scenes[1]]);
  expect(await length(second.path)).toBeCloseTo(2, 1);
  const [r, g, blue] = await frameBytes(second.path, 0.5);
  expect(Math.min(r, g, blue)).toBeGreaterThan(220);
  // After its layer ends the scene's own green shows.
  const later = await frameBytes(second.path, 1.5);
  expect(later[0]).toBeLessThan(40);
}, 120_000);

test("a scene bundle reviews the scene render, on the film clock, and says when the scene changed after it", async () => {
  const { buildQaBundle } = await import("../src/server/project-fs/qa");
  await op("add_cue", { kind: "music", path: "cut/audio/music.wav", start_s: 0 });
  const render = await assembleCut(root, undefined, {}, [scenes[1]]);
  // A whole film rendered after it is newer, but the scene's own render is what its review reads.
  await assembleCut(root);
  const bundle = (await buildQaBundle(root, { scene: scenes[1] })) as Record<string, any>;
  expect(bundle.export).toMatchObject({
    path: render.path,
    stale: false,
    scene_render: { scenes: [scenes[1]], film_from_s: 2, film_to_s: 4, current: true },
  });
  expect(bundle.watch.parts.map((part: { film_start_s: number; film_end_s: number }) => [part.film_start_s, part.film_end_s])).toEqual([
    [2, 4],
  ]);
  const [item] = bundle.items;
  expect(item.film_start_s).toBe(2);
  // The item's clip is cut from the render's own start, not 2 s into it: green, not past its end.
  const clip = join(root, item.export_clip_path);
  expect(Number((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", clip])).stdout)).toBeCloseTo(
    2,
    0,
  );
  const [r, g] = [
    ...(
      await run(
        "ffmpeg",
        ["-v", "error", "-ss", "1", "-i", clip, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        { encoding: "buffer" },
      )
    ).stdout,
  ];
  expect(g).toBeGreaterThan(r);

  // A change inside the scene leaves its render behind the cut; the bundle says so.
  await op("trim", { item_id: (await resolveCut(root)).items[1].item_id, out_s: 1.5 });
  const after = (await buildQaBundle(root, { scene: scenes[1], clips: false, watch: false })) as Record<string, any>;
  expect(after.export).toMatchObject({ path: render.path, stale: true, scene_render: { current: false } });
}, 240_000);
