import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import sharp from "sharp";
import {
  buildQaBundle,
  gridOffsets,
  layerSlivers,
  QA_KEEP_BUNDLES,
  QA_KEEP_RECENT_MS,
  QA_SLIVER_FRAMES,
  sourceTime,
  watchSpans,
} from "../src/server/project-fs/qa";
import { probeVideoAsync } from "../src/server/media/probe";
import { filmFrame } from "../src/server/project-fs/assembly/clock";
import { scanComposition } from "../src/server/motion/composition";

/*
  qa_bundle against real FFmpeg output: it resolves the part of each take the
  cut plays, says when the export is behind the cut and how each cue ends,
  names only paths that exist, and writes nothing outside .valryn/qa/.
*/
const run = promisify(execFile);
let root: string;
const ids = {
  a: crypto.randomUUID(),
  b: crypto.randomUUID(),
  scene: crypto.randomUUID(),
  music: crypto.randomUUID(),
  voice: crypto.randomUUID(),
};
const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-qa-"));
  for (const folder of ["01-a", "02-b"]) await mkdir(join(shot(folder), "takes"), { recursive: true });
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await mkdir(join(root, "exports"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "QA Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(join(root, "script.md"), "# QA Film\n");
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: ids.scene, name: "Intro" }));
  await writeFile(
    join(shot("01-a"), "shot.json"),
    JSON.stringify({ id: ids.a, duration_s: 2, description: "Dawn", action: "Red turns blue." }),
  );
  await writeFile(join(shot("02-b"), "shot.json"), JSON.stringify({ id: ids.b, duration_s: 2, description: "Dusk" }));
  // Shot A's take is red for its first second and blue for its second, so a frame says where in the take it was taken.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=320x180:r=24:d=1",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=24:d=1",
    "-filter_complex",
    "[0][1]concat=n=2:v=1:a=0",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shot("01-a"), "takes", "take-01.mp4"),
  ]);
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=320x180:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shot("02-b"), "takes", "take-01.mp4"),
  ]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=220", "-t", "10", join(root, "cut", "audio", "music-01.wav")]);
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=660", "-t", "0.8", join(root, "cut", "audio", "speech-01.wav")]);
  // Shot A plays from 1 s, so the film is 1 s of A and 2 s of B.
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ shot: ids.a, in_s: 1 }, { shot: ids.b }],
      cues: [
        { id: ids.music, kind: "music", path: "cut/audio/music-01.wav", start_s: 0 },
        { id: ids.voice, kind: "narration", path: "cut/audio/speech-01.wav", start_s: 1 },
      ],
    }),
  );
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=320x180:r=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "3",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    join(root, "exports", "qa-film.mp4"),
  ]);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Every file outside .valryn/, with its size and modification time. */
async function projectFiles(folder = root): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const full = join(folder, entry.name);
    if (entry.name === ".valryn") continue;
    if (entry.isDirectory()) out.push(...(await projectFiles(full)));
    else {
      const info = await stat(full);
      out.push(`${relative(root, full)} ${info.size} ${info.mtimeMs}`);
    }
  }
  return out.sort();
}

async function meanColour(file: string) {
  const { channels } = await sharp(file).stats();
  return { r: channels[0].mean, b: channels[2].mean };
}

// Each bundle runs ffmpeg over every item; under a full parallel run that outlasts the default 5 s.
test("a bundle grids the part of each take the cut plays, names only paths that exist, and writes only under .valryn/qa", async () => {
  const before = await projectFiles();
  const bundle = await buildQaBundle(root);
  expect(await projectFiles()).toEqual(before);
  expect(bundle.bundle_path).toMatch(/^\.valryn\/qa\/[\d-]+$/);
  expect(bundle.missing_paths).toEqual([]);
  expect(bundle.items.map((item) => [item.path, item.film_start_s, item.film_end_s])).toEqual([
    ["scenes/01-intro/shots/01-a/takes/take-01.mp4", 0, 1],
    ["scenes/01-intro/shots/02-b/takes/take-01.mp4", 1, 3],
  ]);
  const [a] = bundle.items as Array<Record<string, any>>;
  expect(a).toMatchObject({ in_s: 1, plays_current_take: true, shot: { action: "Red turns blue." } });
  // The take's first second is red and is trimmed off: the in frame and the grid show blue.
  const inFrame = await meanColour(join(root, a.in_frame_path));
  expect(inFrame.b).toBeGreaterThan(inFrame.r);
  const grid = await meanColour(join(root, a.grid_path));
  expect(grid.b).toBeGreaterThan(grid.r);
  expect(a.grid.every((cell: { take_s: number }) => cell.take_s >= 1)).toBe(true);
  expect((await stat(join(root, a.export_clip_path))).size).toBeGreaterThan(0);
  expect(bundle.references).toMatchObject({ script_path: "script.md" });
  const index = await readFile(join(root, bundle.index_path), "utf8");
  expect(index).toContain("Red turns blue.");
}, 30_000);

test("the export is stale when the cut changed after it, and fresh otherwise", async () => {
  const old = new Date(Date.now() - 60_000);
  await utimes(join(root, "exports", "qa-film.mp4"), old, old);
  const stale = await buildQaBundle(root, { clips: false });
  expect(stale.flags.stale_export).toBe(true);
  expect((stale.export as { newer_than_export: string[] }).newer_than_export).toContain("cut.json");

  const now = new Date();
  await utimes(join(root, "exports", "qa-film.mp4"), now, now);
  const fresh = await buildQaBundle(root, { clips: false });
  expect(fresh.flags.stale_export).toBe(false);
}, 30_000);

test("a cue that runs out ends on its own, one stopped by the film fades, and one stopped with no fade is cut off", async () => {
  const faded = await buildQaBundle(root, { clips: false });
  expect(faded.cues.map((cue) => [cue.kind, cue.ends, cue.stopped_by, cue.cut_off])).toEqual([
    ["music", "faded", "film_end", false],
    ["narration", "own", null, false],
  ]);

  const cut = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
  cut.cues[0].fade_out_s = 0;
  await writeFile(join(root, "cut.json"), JSON.stringify(cut));
  const abrupt = await buildQaBundle(root, { clips: false });
  expect(abrupt.cues[0]).toMatchObject({ ends: "cut", cut_off: true });
  expect(abrupt.flags.cut_off_cues).toEqual([{ cue_id: ids.music, duration_s: null }]);
}, 30_000);

test("nearly black items, the same file twice and two files that look the same are listed, measured and not judged", async () => {
  const c = crypto.randomUUID();
  const d = crypto.randomUUID();
  for (const folder of ["03-c", "04-d"]) await mkdir(join(shot(folder), "takes"), { recursive: true });
  await writeFile(join(shot("03-c"), "shot.json"), JSON.stringify({ id: c, duration_s: 2, description: "Again" }));
  await writeFile(join(shot("04-d"), "shot.json"), JSON.stringify({ id: d, duration_s: 2, description: "Night" }));
  // B and C are the same test pattern rendered into two files; D is black.
  for (const folder of ["02-b", "03-c"])
    await run("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=s=320x180:r=24",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      join(shot(folder), "takes", "take-01.mp4"),
    ]);
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=320x180:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shot("04-d"), "takes", "take-01.mp4"),
  ]);
  // A plays twice: once at the start and again at the end.
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({ edit: [{ shot: ids.a, in_s: 1 }, { shot: ids.b }, { shot: c }, { shot: d }, { shot: ids.a }], cues: [] }),
  );
  const bundle = await buildQaBundle(root, { clips: false, watch: false });
  const items = bundle.items as Array<Record<string, any>>;
  const [first, b, again, night, last] = items;
  expect(night.picture.mean_luma).toBeLessThan(0.05);
  expect(b.picture.mean_luma).toBeGreaterThan(0.2);
  expect(bundle.flags.dark_items).toEqual([night.item_id]);
  expect(bundle.flags.repeated_media).toEqual(["scenes/01-intro/shots/01-a/takes/take-01.mp4"]);
  expect(bundle.picture.repeated[0].at.map((at: any) => at.item_id)).toEqual([first.item_id, last.item_id]);
  // The two pattern takes are different files with the same picture; the flat red, blue and black frames are never matched.
  expect(bundle.flags.similar_items).toEqual([[b.item_id, again.item_id]]);
  const index = await readFile(join(root, bundle.index_path), "utf8");
  expect(index).toContain("Nearly black");
  expect(index).toContain("Same file twice");
  expect(index).toContain("Looks the same");
}, 60_000);

test("a layer clip a few frames short of a cut, of the next clip or of the film end is listed; meeting them, or a long gap, is not", () => {
  // Picture cuts at frames 0, 48, 96 and 144; the film ends at frame 192 (8 s).
  const items = [0, 2, 4, 6].map((start_s, index) => ({
    start_s,
    duration_s: 2,
    path: `scenes/s/shots/${index}/takes/take-01.mp4`,
    edit: {},
  }));
  const clip = (id: string, start_s: number, play_s: number) => ({ id, path: `cut/overlays/${id}.mp4`, start_s, play_s });
  const timeline = {
    total_s: 8,
    items,
    layers: [
      {
        id: "graphics",
        clips: [
          clip("a", 0, 1.9167), // ends at frame 46: 2 frames before the cut at 48
          clip("b", 2, 1.99999), // ends a hair under frame 96: meets the cut
          clip("c", 4.125, 1.5), // starts 3 frames after the cut at 96; ends at frame 135, 9 frames before the next cut: meant
          clip("d", 6, 1),
          clip("e", 7.0417, 0.875), // a 1-frame gap between two clips; e ends 2 frames before the film's end
        ],
      },
      { id: "overlay", clips: [clip("f", 2, 2)] },
    ],
  } as unknown as Parameters<typeof layerSlivers>[0];
  expect(layerSlivers(timeline).map(({ clip_id, side, frames, from_s }) => [clip_id, side, frames, from_s])).toEqual([
    ["a", "end", 2, 1.917],
    ["c", "start", 3, 4],
    ["d", "end", 1, 7],
    ["e", "end", 2, 7.917],
  ]);
  expect(QA_SLIVER_FRAMES).toBeLessThan(9);
  expect(layerSlivers(timeline).every((entry) => entry.kind === "gap")).toBe(true);
});

test("a layer clip a few frames past a picture cut, or starting a few frames before one, spills over the next or last item", () => {
  // Picture cuts at frames 48 and 96; the item at 4 s plays straight on from the one before (a split), so frame 96 is no cut the eye sees.
  const take = "scenes/s/shots/a/takes/take-01.mp4";
  const items = [
    { start_s: 0, duration_s: 2, path: "scenes/s/shots/x/takes/take-01.mp4", edit: {} },
    { start_s: 2, duration_s: 2, path: take, edit: { in_s: 0 } },
    { start_s: 4, duration_s: 2, path: take, edit: { in_s: 2 } },
  ];
  const clip = (id: string, start_s: number, play_s: number) => ({ id, path: `cut/overlays/${id}.mp4`, start_s, play_s });
  const timeline = {
    total_s: 6,
    items,
    layers: [
      {
        id: "graphics",
        clips: [
          clip("a", 0, 2.0833), // ends at frame 50: 2 frames past the cut at 48
          clip("b", 3.875, 1), // starts at frame 93, 3 frames before the split at 96: no spill there
        ],
      },
      { id: "overlay", clips: [clip("c", 1.875, 1)] },
    ],
  } as unknown as Parameters<typeof layerSlivers>[0]; // starts 3 frames before the cut at 48
  expect(
    layerSlivers(timeline)
      .filter((entry) => entry.kind === "spill")
      .map(({ clip_id, side, frames, from_s }) => [clip_id, side, frames, from_s]),
  ).toEqual([
    ["a", "end", 2, 2],
    ["c", "start", 3, 1.875],
  ]);
});

test("each sliver carries the clip times that put it on the frame of the cut it misses", () => {
  // Items on whole frames, as get_cut reports them: cuts at frames 48 and 96.
  const items = [
    { start_s: 0, duration_s: 2, path: "scenes/s/shots/x/takes/take-01.mp4", edit: {} },
    { start_s: 2, duration_s: 2, path: "scenes/s/shots/y/takes/take-01.mp4", edit: {} },
    { start_s: 4, duration_s: 2, path: "scenes/s/shots/z/takes/take-01.mp4", edit: {} },
  ];
  const clip = (id: string, start_s: number, play_s: number) => ({ id, path: `cut/overlays/${id}.mp4`, start_s, play_s });
  const timeline = {
    total_s: 6,
    items,
    layers: [
      {
        id: "graphics",
        clips: [
          clip("late", 49 / 24, 47 / 24), // frames 49 to 96: the item's frame 48 flashes before it
        ],
      },
      {
        id: "overlay",
        clips: [
          clip("spill", 0.5, 3.53), // from 0.5 s to 4.03 s, frame 97: one frame into the item at frame 96
        ],
      },
    ],
  } as unknown as Parameters<typeof layerSlivers>[0];
  const found = layerSlivers(timeline);
  expect(found.map(({ clip_id, kind, side, frames }) => [clip_id, kind, side, frames])).toEqual([
    ["late", "gap", "start", 1],
    ["spill", "spill", "end", 1],
  ]);
  expect(found.find((entry) => entry.clip_id === "late")!.fix).toEqual({ clip_id: "late", start_s: 2, duration_s: 2 });
  expect(found.find((entry) => entry.clip_id === "spill" && entry.side === "end")!.fix).toEqual({
    clip_id: "spill",
    start_s: 0.5,
    duration_s: 3.5,
  });
});

test("a clip off at both ends gets one fix for both; a fix past what its file plays from in_s starts the file at 0, or says the file is too short", () => {
  // Cuts at frames 48, 96 and 144.
  const items = [0, 2, 4, 6].map((start_s, index) => ({
    start_s,
    duration_s: 2,
    path: `scenes/s/shots/${index}/takes/take-01.mp4`,
    edit: {},
  }));
  const clip = (id: string, start_s: number, play_s: number, extra: object = {}) => ({
    id,
    path: `cut/overlays/${id}.mp4`,
    kind: "video",
    start_s,
    play_s,
    ...extra,
  });
  const timeline = {
    total_s: 8,
    items,
    layers: [
      {
        id: "graphics",
        clips: [
          clip("both", 49 / 24, 45 / 24), // frames 49 to 94: late after 48 and short of 96
          clip("offset", 4, 47 / 24, { in_s: 1 / 24, file_duration_s: 2 }), // frames 96 to 143: its 2 s file less one frame of in_s
          clip("short", 6, 1.9, { in_s: 0, file_duration_s: 1.9 }), // frames 144 to 190: the whole file, 2 frames short of the end
        ],
      },
    ],
  } as unknown as Parameters<typeof layerSlivers>[0];
  const found = layerSlivers(timeline);
  const both = found.filter((entry) => entry.clip_id === "both");
  expect(both.map((entry) => entry.side)).toEqual(["end", "start"]);
  for (const entry of both) expect(entry.fix).toEqual({ clip_id: "both", start_s: 2, duration_s: 2 });
  expect(found.find((entry) => entry.clip_id === "offset")!.fix).toEqual({ clip_id: "offset", start_s: 4, duration_s: 2, in_s: 0 });
  const short = found.find((entry) => entry.clip_id === "short")!;
  expect(short.fix).toBeNull();
  expect(short.file_too_short).toEqual({ file_s: 1.9, needs_s: 2 });
});

test("a fix start between frames is kept to five places so it lands on its frame", () => {
  const items = [
    { start_s: 0, duration_s: 49 / 24, path: "scenes/s/shots/x/takes/take-01.mp4", edit: {} },
    { start_s: 49 / 24, duration_s: 2, path: "scenes/s/shots/y/takes/take-01.mp4", edit: {} },
  ];
  const timeline = {
    total_s: 49 / 24 + 2,
    items,
    layers: [{ id: "graphics", clips: [{ id: "late", path: "cut/overlays/late.png", kind: "image", start_s: 50 / 24, play_s: 1 }] }],
  } as unknown as Parameters<typeof layerSlivers>[0];
  const fix = layerSlivers(timeline)[0].fix!;
  expect(filmFrame(fix.start_s)).toBe(49);
});

test("a scope of shots bundles only their items", async () => {
  const bundle = await buildQaBundle(root, { shots: ["02-b"], clips: false });
  expect(bundle.items.map((item) => item.item_id)).toHaveLength(1);
  expect((bundle.items[0] as { shot_path: string }).shot_path).toBe("scenes/01-intro/shots/02-b");
}, 30_000);

test("grid offsets follow fps_grid up to ten frames, and map into the take through in_s, speed and freeze_s", () => {
  expect(gridOffsets(2, 2.5)).toHaveLength(5);
  expect(gridOffsets(60, 2.5)).toHaveLength(10);
  const item = { duration_s: 3, source_s: 10, edit: { in_s: 2, speed: 2, freeze_s: 1 } } as never;
  expect(sourceTime(item, 0)).toBe(2);
  expect(sourceTime(item, 1)).toBe(4);
  // In the freeze the take holds its last moving frame.
  expect(sourceTime(item, 2.5)).toBeCloseTo(sourceTime(item, 2), 1);
});

test("an item whose take yields no frame is flagged with its path, and the bundle is still written", async () => {
  // Shot B's take keeps its header and loses the rest: probed at its full length, it has no frame where the cut asks.
  const take = join(shot("02-b"), "takes", "take-01.mp4");
  const bytes = await readFile(take);
  await writeFile(take, bytes.subarray(0, Math.floor(bytes.length / 4)));
  const bundle = await buildQaBundle(root, { clips: false });
  const [, b] = bundle.items as Array<Record<string, any>>;
  expect(b.grid_path).toBeUndefined();
  expect(b.frame_errors).toEqual([expect.objectContaining({ path: "scenes/01-intro/shots/02-b/takes/take-01.mp4" })]);
  expect(bundle.flags.frame_errors).toEqual([expect.objectContaining({ item_id: b.item_id })]);
  expect((bundle.items[0] as Record<string, any>).grid_path).toBeDefined();
  expect(await readFile(join(root, bundle.manifest_path), "utf8")).toContain("frame_errors");
  expect(await readFile(join(root, bundle.index_path), "utf8")).toContain("Frames missing");
}, 30_000);

test("the watch copy is the export in even parts no longer than watch_part_s, small, with its sound", async () => {
  expect(watchSpans(0, 750, 240)).toEqual([
    [0, 187.5],
    [187.5, 375],
    [375, 562.5],
    [562.5, 750],
  ]);
  expect(watchSpans(0, 240, 240)).toEqual([[0, 240]]);
  const bundle = await buildQaBundle(root, { clips: false, watch_part_s: 1.2 });
  const parts = bundle.watch!.parts;
  expect(parts.map((part) => [part.film_start_s, part.film_end_s])).toEqual([
    [0, 1],
    [1, 2],
    [2, 3],
  ]);
  for (const part of parts) {
    const probe = await probeVideoAsync(join(root, part.path));
    expect(probe.has_audio).toBe(true);
    expect(probe.duration_s).toBeCloseTo(1, 0);
    expect(probe.height).toBeLessThanOrEqual(540);
  }
  expect(bundle.missing_paths).toEqual([]);
  expect(await readFile(join(root, bundle.index_path), "utf8")).toContain("watch/part-01.mp4");
  expect((await buildQaBundle(root, { clips: false, watch: false })).watch).toBeNull();
}, 60_000);

test("a bundle from the same export links the earlier watch parts and clips instead of encoding them again", async () => {
  const first = await buildQaBundle(root, { watch_part_s: 1.5 });
  const second = await buildQaBundle(root, { watch_part_s: 1.5 });
  const clipOf = (bundle: typeof first) => (bundle.items[0] as Record<string, any>).export_clip_path as string;
  // A hard link is the same file twice: one inode, two names.
  for (const [a, b] of [
    ...first.watch!.parts.map((part, index) => [part.path, second.watch!.parts[index].path]),
    [clipOf(first), clipOf(second)],
  ]) {
    const [infoA, infoB] = await Promise.all([stat(join(root, a)), stat(join(root, b))]);
    expect(a).not.toBe(b);
    expect(infoB.ino).toBe(infoA.ino);
    expect(infoB.nlink).toBeGreaterThan(1);
  }
  // A changed export is encoded afresh.
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=320x180:r=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "3",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    join(root, "exports", "qa-film.mp4"),
  ]);
  const third = await buildQaBundle(root, { watch_part_s: 1.5 });
  expect((await stat(join(root, third.watch!.parts[0].path))).ino).not.toBe((await stat(join(root, second.watch!.parts[0].path))).ino);
  expect((await stat(join(root, clipOf(third)))).nlink).toBe(1);
}, 60_000);

test("a new bundle removes the ones it supersedes, keeping the newest and any made in the last hour", async () => {
  const qa = join(root, ".valryn", "qa");
  const old = ["20260101-000000-000", "20260102-000000-000", "20260103-000000-000"];
  const recent = "20260104-000000-000";
  const hourAgo = (Date.now() - QA_KEEP_RECENT_MS - 60_000) / 1000;
  for (const name of [...old, recent]) {
    await mkdir(join(qa, name, "watch"), { recursive: true });
    await writeFile(join(qa, name, "watch", "part-01.mp4"), "x");
    if (name !== recent) await utimes(join(qa, name), hourAgo, hourAgo);
  }
  await mkdir(join(qa, "notes"));
  const bundle = await buildQaBundle(root, { clips: false, watch: false });
  const kept = (await readdir(qa)).sort();
  // The new bundle and the newest before it make QA_KEEP_BUNDLES; the one made within the hour stays though it is older than that.
  expect(QA_KEEP_BUNDLES).toBe(2);
  expect(kept).toEqual([recent, bundle.bundle_path.split("/").pop(), "notes"].sort());
  expect(bundle.removed_bundles.sort()).toEqual(old.map((name) => `.valryn/qa/${name}`));
  // Once the recent one is over an hour old and two newer bundles exist, it goes too.
  await utimes(join(qa, recent), hourAgo, hourAgo);
  const next = await buildQaBundle(root, { clips: false, watch: false });
  expect(next.removed_bundles).toEqual([`.valryn/qa/${recent}`]);
  expect(await readdir(join(root, bundle.bundle_path))).toContain("manifest.json");
}, 60_000);

test("a motion render is stale when what it read changed, not when a file was only saved again after it", async () => {
  const folder = "cut/motion/title";
  await mkdir(join(root, folder), { recursive: true });
  await writeFile(join(root, folder, "index.html"), '<html data-width="64" data-height="36"><body>Title</body></html>');
  await mkdir(join(root, "cut", "overlays"), { recursive: true });
  await writeFile(join(root, "cut", "overlays", "title-01.mp4"), "render");
  const { files } = await scanComposition(root, folder);
  await writeFile(
    join(root, "cut", "overlays", "title-01.json"),
    JSON.stringify({ model: "hyperframes", role: "motion", settings: { source: folder }, references: files }),
  );
  // Saved again, unchanged, an hour after the render.
  const later = new Date(Date.now() + 3_600_000);
  await utimes(join(root, folder, "index.html"), later, later);
  const entry = async () =>
    ((await buildQaBundle(root, { clips: false, watch: false })).motion as Array<{ composition_path: string; stale: boolean }>).find(
      (item) => item.composition_path === folder,
    )!;
  expect((await entry()).stale).toBe(false);
  await writeFile(join(root, folder, "index.html"), '<html data-width="64" data-height="36"><body>New title</body></html>');
  expect((await entry()).stale).toBe(true);
}, 60_000);

test("a layer clip over a main-track motion render is listed with where they meet", async () => {
  // Shot B's take is a HyperFrames render; a graphics clip from 2 s lies over it.
  await writeFile(
    join(shot("02-b"), "takes", "take-01.json"),
    JSON.stringify({ model: "hyperframes", role: "motion", settings: { source: "scenes/01-intro/shots/02-b/motion/chart" } }),
  );
  await mkdir(join(root, "cut", "overlays"), { recursive: true });
  await sharp({ create: { width: 64, height: 36, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0.5 } } })
    .png()
    .toFile(join(root, "cut", "overlays", "name.png"));
  const cut = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
  const clip = crypto.randomUUID();
  cut.layers = { overlay: [], graphics: [{ id: clip, path: "cut/overlays/name.png", start_s: 2, duration_s: 0.5 }] };
  await writeFile(join(root, "cut.json"), JSON.stringify(cut));
  const bundle = await buildQaBundle(root, { clips: false, watch: false });
  expect(bundle.layers_over_motion).toEqual([
    expect.objectContaining({ clip_id: clip, item_path: "scenes/01-intro/shots/02-b/takes/take-01.mp4", from_s: 2, to_s: 2.5 }),
  ]);
  expect(bundle.flags.layers_over_motion).toEqual([clip]);
  // The take grid shows shot B's grey take alone; under the layer, the export's own frames (green here) show what the film shows.
  const [first, second] = bundle.items as Array<{ layers_over?: unknown; export_grid_path?: string; grid_path: string }>;
  expect(first.export_grid_path).toBeUndefined();
  expect(second.layers_over).toEqual([{ clip_id: clip, track: "graphics", path: "cut/overlays/name.png" }]);
  expect((await meanColour(join(root, second.grid_path))).r).toBeGreaterThan(90);
  expect((await meanColour(join(root, second.export_grid_path!))).r).toBeLessThan(60);
  expect(bundle.missing_paths).toEqual([]);
}, 30_000);
