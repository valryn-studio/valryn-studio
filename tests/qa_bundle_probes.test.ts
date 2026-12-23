import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
  A bundle probes each file once, whatever reads it: a take for its sound and
  its frame, the export once for the whole film rather than once per title.
  Every probe is counted by file.
*/
const probed: string[] = [];
vi.mock("../src/server/media/probe", async (original) => {
  const actual = await original<typeof import("../src/server/media/probe")>();
  return {
    ...actual,
    probeVideoAsync: async (file: string) => {
      probed.push(file);
      return actual.probeVideoAsync(file);
    },
  };
});
const { buildQaBundle } = await import("../src/server/project-fs/qa");
const { generateSceneSheet } = await import("../src/server/project-fs/media-helpers");
let sceneId: string;

const run = promisify(execFile);
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-qa-probes-"));
  globalThis.__valrynProbes = undefined;
  probed.length = 0;
  const shot = join(root, "scenes", "01-intro", "shots", "01-a");
  await mkdir(join(shot, "takes"), { recursive: true });
  await mkdir(join(root, "exports"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Probes",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: (sceneId = crypto.randomUUID()), name: "Intro" }));
  const id = crypto.randomUUID();
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id, duration_s: 2 }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=160x90:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shot, "takes", "take-01.mp4"),
  ]);
  // A take and two titles: the titles are gridded from the export.
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({ edit: [{ shot: id }, { title: "One", duration_s: 1 }, { title: "Two", duration_s: 1 }] }),
  );
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=160x90:r=24",
    "-t",
    "4",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(root, "exports", "film.mp4"),
  ]);
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("a bundle probes the export once for all its titles, and a second bundle probes nothing again", async () => {
  const bundle = await buildQaBundle(root, { clips: false });
  expect(bundle.items).toHaveLength(3);
  expect(probed.filter((file) => file.endsWith("film.mp4"))).toHaveLength(1);
  probed.length = 0;
  await buildQaBundle(root, { clips: false });
  expect(probed).toEqual([]);
}, 30_000);

test("a scene sheet of takes probes each take once, and not again the next time", async () => {
  await generateSceneSheet(root, { scene_id: sceneId, kind: "takes" });
  expect(probed.filter((file) => file.endsWith("take-01.mp4"))).toHaveLength(1);
  probed.length = 0;
  await generateSceneSheet(root, { scene_id: sceneId, kind: "takes" });
  expect(probed).toEqual([]);
}, 30_000);
