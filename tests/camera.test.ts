import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Camera finishes: every preset is a filter graph FFmpeg runs at any size,
  its sizes follow the picture's height, strength 0 or no preset is no
  finish, and in an export the finish lands on its own items' frames, after
  the grade and under the layers, never on a title card. The takes are flat
  grey, so a finish's grain shows as spread in the pixels and a plain frame
  has none. Real FFmpeg; every file is disposable.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut, assembleCut } = await import("../src/server/project-fs/cut");
const { setCamera } = await import("../src/server/project-fs/cut-edit");
const { previewCameras } = await import("../src/server/project-fs/cut-match");
const { CAMERAS, cameraChains, cameraGraph, resolveCamera } = await import("../src/server/media/cameras");

const run = promisify(execFile);
let root: string;
let projectId: string;
const ids = { a: crypto.randomUUID(), b: crypto.randomUUID(), title: crypto.randomUUID() };

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-camera-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Camera Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  for (const [folder, id] of [
    ["01-a", ids.a],
    ["02-b", ids.b],
  ] as const) {
    const shot = join(root, "scenes", "01-intro", "shots", folder);
    await mkdir(join(shot, "takes"), { recursive: true });
    await writeFile(join(shot, "shot.json"), JSON.stringify({ id, duration_s: 2 }));
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x606060:s=320x180:r=24",
      "-t",
      "1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      join(shot, "takes", "take-01.mp4"),
    ]);
  }
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: ids.a, shot: ids.a },
        { id: ids.b, shot: ids.b },
        { id: ids.title, title: "END", duration_s: 1 },
      ],
    }),
  );
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

/** A box of the frame right of centre, clear of the layer still and the bars; and one inside the layer still. */
const GREY = "iw/4:ih/4:iw*5/8:ih*3/8";
const WHITE = "iw/8:ih/4:iw*3/16:ih*3/8";

/** The spread (standard deviation) of luma in a box of the frame at a time: grain makes it, a flat plain frame has none. */
async function spread(file: string, at: number, box = GREY): Promise<number> {
  const { stdout } = (await run(
    "ffmpeg",
    ["-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1", "-vf", `crop=${box},format=gray`, "-f", "rawvideo", "-"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 } as never,
  )) as unknown as { stdout: Buffer };
  const mean = stdout.reduce((sum, value) => sum + value, 0) / stdout.length;
  return Math.sqrt(stdout.reduce((sum, value) => sum + (value - mean) ** 2, 0) / stdout.length);
}

test("every finish runs in FFmpeg at two sizes, frame for frame, and adds texture to a flat frame", async () => {
  const work = join(root, "work");
  await mkdir(work);
  const source = join(work, "grey.mp4");
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x808080:s=256x144:r=24",
    "-frames:v",
    "6",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    source,
  ]);
  for (const camera of CAMERAS) {
    for (const frame of [
      { width: 256, height: 144 },
      { width: 384, height: 216 },
    ]) {
      const out = join(work, `${camera.id}-${frame.height}.mp4`);
      const graph = cameraGraph([{ from: 0, to: 6, finish: { preset: camera.id, strength: 1 } }], frame, 24);
      await run("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-i",
        source,
        "-filter_complex",
        `[0:v]scale=${frame.width}:${frame.height}[s];${graph.replace("[0:v]", "[s]")}`,
        "-map",
        "[v]",
        "-c:v",
        "libx264",
        "-crf",
        "10",
        out,
      ]);
      const { stdout } = await run("ffprobe", [
        "-v",
        "error",
        "-count_frames",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=nb_read_frames,width,height",
        "-of",
        "csv=p=0",
        out,
      ]);
      expect(stdout.trim(), camera.id).toBe(`${frame.width},${frame.height},6`);
    }
    expect(await spread(join(work, `${camera.id}-144.mp4`), 0.1), camera.id).toBeGreaterThan(1);
  }
}, 120_000);

test("a finish's sizes follow the picture's height, so 4K looks as 768p does", () => {
  const sigmas = (height: number) =>
    cameraChains({ preset: "16mm", strength: 1 }, { width: Math.round((height * 16) / 9), height }, 24, 24, "c")
      .join(";")
      .match(/gblur=sigma=[\d.]+/g)!
      .map((entry) => Number(entry.split("=")[2]));
  const [at768, at2160] = [sigmas(768), sigmas(2160)];
  expect(at768.length).toBeGreaterThan(0);
  for (const [index, sigma] of at768.entries()) expect(at2160[index]).toBeCloseTo((sigma * 2160) / 768, 2);
});

test("strength, inheritance and a missing preset resolve to the finish an item gets", () => {
  expect(resolveCamera({ preset: "cinema" }, undefined)).toEqual({ preset: "cinema", strength: 1 });
  expect(resolveCamera({ preset: "cinema" }, { preset: "16mm", strength: 0.6 })).toEqual({ preset: "16mm", strength: 0.6 });
  expect(resolveCamera({ preset: "cinema" }, { preset: null })).toBeNull();
  expect(resolveCamera({ preset: "cinema", strength: 0 }, undefined)).toBeNull();
  expect(resolveCamera({ preset: "no-such-camera" }, undefined)).toBeNull();
  expect(resolveCamera(null, undefined)).toBeNull();
  // Under full strength the plain picture is laid back over the finished one, at what the finish does not take.
  expect(cameraChains({ preset: "creator", strength: 0.25 }, { width: 64, height: 36 }, 1, 24, "c").at(-1)).toContain(
    "blend=all_mode=normal:all_opacity=0.75",
  );
  expect(cameraChains({ preset: "creator", strength: 1 }, { width: 64, height: 36 }, 1, 24, "c").join(";")).not.toContain(
    "all_mode=normal",
  );
});

test("neighbouring spans with one finish are drawn as one, and a film with one finish throughout is not split", () => {
  const finish = { preset: "cinema", strength: 1 };
  const whole = cameraGraph(
    [
      { from: 0, to: 10, finish },
      { from: 10, to: 20, finish: { ...finish } },
    ],
    { width: 64, height: 36 },
    24,
  );
  expect(whole).not.toContain("concat");
  expect(whole).not.toContain("trim=start_frame");
  const parts = cameraGraph(
    [
      { from: 0, to: 10, finish },
      { from: 10, to: 20, finish: null },
      { from: 20, to: 30, finish },
    ],
    { width: 64, height: 36 },
    24,
  );
  expect(parts).toContain("split=3");
  expect(parts).toContain("concat=n=3");
});

test("set_camera writes the film's finish and items' own, refuses what cannot be, and get_cut resolves each item's", async () => {
  await expect(setCamera(root, projectId, { camera: { preset: "no-such-camera" } })).rejects.toThrow("No camera finish");
  await expect(setCamera(root, projectId, { item_ids: [ids.title], camera: { preset: "cinema" } })).rejects.toThrow("title card");
  await expect(setCamera(root, projectId, { camera: { preset: null } })).rejects.toThrow("camera null");
  await setCamera(root, projectId, { camera: { preset: "16mm", strength: 1 } });
  await setCamera(root, projectId, { item_ids: [ids.b], camera: { preset: null } });
  const cut = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
  // Full strength is the default and stays out of the file.
  expect(cut.camera).toEqual({ preset: "16mm" });
  const timeline = await resolveCut(root);
  expect(timeline.items.map((item) => item.camera)).toEqual([{ preset: "16mm", strength: 1 }, null, null]);
  expect(timeline.cameras.map((camera) => camera.id)).toEqual(CAMERAS.map((camera) => camera.id));
  // An item's camera null returns it to the film's.
  await setCamera(root, projectId, { item_ids: [ids.b], camera: null });
  expect((await resolveCut(root)).items[1].camera).toEqual({ preset: "16mm", strength: 1 });
});

test("a finish lands on its own items' frames only, under the layers, never on a title card, and the sidecar says so", async () => {
  // A flat white still on the overlay track over the first item's left half, to show layers are laid after the finish.
  await mkdir(join(root, "cut", "overlays"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=white:s=160x180",
    "-frames:v",
    "1",
    join(root, "cut", "overlays", "white.png"),
  ]);
  const cut = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      ...cut,
      layers: {
        overlay: [{ id: crypto.randomUUID(), path: "cut/overlays/white.png", start_s: 0, duration_s: 1, x: 0.25, y: 0.5, scale: 0.5 }],
        graphics: [],
      },
    }),
  );
  const plain = await assembleCut(root);
  const plainSidecar = JSON.parse(await readFile(join(root, plain.sidecar_path), "utf8"));
  expect(plainSidecar.settings.stages).not.toContain("camera");
  expect(await spread(join(root, plain.path), 0.5)).toBeLessThan(1);

  await setCamera(root, projectId, { camera: { preset: "16mm" } });
  await setCamera(root, projectId, { item_ids: [ids.b], camera: { preset: null } });
  const film = await assembleCut(root);
  const file = join(root, film.path);
  // The first item is finished; the second opted out and stays flat; the title card stays as plain as it was.
  expect(await spread(file, 0.5)).toBeGreaterThan(2);
  expect(await spread(file, 1.5)).toBeLessThan(1);
  expect(await spread(file, 2.5)).toBeCloseTo(await spread(join(root, plain.path), 2.5), 0);
  // The white layer over the finished item is drawn after the finish, so it carries no grain.
  expect(await spread(join(root, plain.path), 0.5, WHITE)).toBeLessThan(1);
  expect(await spread(file, 0.5, WHITE)).toBeLessThan(1);
  const sidecar = JSON.parse(await readFile(join(root, film.sidecar_path), "utf8"));
  expect(sidecar.settings.item_cameras).toEqual([{ preset: "16mm", strength: 1 }, null, null]);
  // Without an upscale the film is joined from scene renders, which each draw their own items' finish between the picture and the layers.
  expect(film.scene_renders?.length).toBeGreaterThan(0);
  const scene = JSON.parse(await readFile(join(root, film.scene_renders![0].path.replace(/\.mp4$/, ".json")), "utf8"));
  expect(scene.settings.stages).toEqual(["picture", "camera", "layers"]);
}, 120_000);

test("the camera tiles are one frame plain and through every finish", async () => {
  const answer = await previewCameras(root);
  expect(answer.tiles.map((tile) => tile.camera)).toEqual([null, ...CAMERAS.map((camera) => camera.id)]);
  for (const tile of answer.tiles) expect((await stat(join(root, tile.path))).size).toBeGreaterThan(0);
  expect(await spread(join(root, answer.tiles[0].path), 0, "iw:ih:0:0")).toBeLessThan(1.5);
  expect(await spread(join(root, answer.tiles.find((tile) => tile.camera === "16mm")!.path), 0, "iw:ih:0:0")).toBeGreaterThan(2);
}, 60_000);
