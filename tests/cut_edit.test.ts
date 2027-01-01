import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  The editor's edits of cut.json in film time: split, trim, ripple delete,
  insert, move, layers, undo and redo, and the base check that keeps the app
  and the agent from writing over each other. Renders run real FFmpeg on
  disposable takes whose frames differ, so a frame in the wrong place shows.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
// Passed through, so a test can count how often a layer file is probed.
vi.mock("../src/server/media/probe", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/server/media/probe")>();
  return { ...real, probeVideoAsync: vi.fn(real.probeVideoAsync) };
});
const { probeVideoAsync } = await import("../src/server/media/probe");
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut, assembleCut, readCut, planCut, NARRATION_CLEARANCE_S } = await import("../src/server/project-fs/cut");
const { cutBase, stepCut, addCue, cutHistory, placeNarration } = await import("../src/server/project-fs/cut-edit");
const picture = await import("../src/server/project-fs/cut-picture");

const run = promisify(execFile);
let root: string;
let projectId: string;
const shots = { a: crypto.randomUUID(), b: crypto.randomUUID() };

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-cut-edit-"));
  projectId = crypto.randomUUID();
  const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Edit Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "scenes", "01-intro"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  for (const [folder, id, color] of [
    ["01-a", shots.a, "blue"],
    ["02-b", shots.b, "green"],
  ] as const) {
    await mkdir(join(shot(folder), "takes"), { recursive: true });
    await writeFile(join(shot(folder), "shot.json"), JSON.stringify({ id, duration_s: 4, description: folder }));
    // A frame counter over a plain colour, so every frame of a take is different and each take looks different.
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
      "anullsrc=r=32000:cl=stereo",
      "-t",
      "4",
      "-vf",
      "drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':text='%{frame_num}':fontsize=72:fontcolor=white:x=20:y=40",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      join(shot(folder), "takes", "take-01.mp4"),
    ]);
  }
  await mkdir(join(root, "unassigned", "audio"), { recursive: true });
  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220",
    "-t",
    "10",
    join(root, "unassigned", "audio", "music-01.wav"),
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
}, 60_000);

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

const cutFile = async () => JSON.parse(await readFile(join(root, "cut.json"), "utf8"));

/** Every decoded frame of the film's picture, small and grey, for comparing frame by frame. */
async function frameList(file: string): Promise<Uint8Array[]> {
  const { stdout } = (await run(
    "ffmpeg",
    ["-v", "error", "-i", file, "-map", "0:v:0", "-vf", "scale=160:90,format=gray", "-f", "rawvideo", "-"],
    { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 },
  )) as unknown as { stdout: Buffer };
  const size = 160 * 90;
  return Array.from({ length: stdout.length / size }, (_, index) => stdout.subarray(index * size, (index + 1) * size));
}
const distance = (x: Uint8Array, y: Uint8Array) => x.reduce((sum, value, index) => sum + Math.abs(value - y[index]), 0) / x.length;

/** The colour at one pixel of the film at a time, as [r, g, b]. */
async function pixel(file: string, at: number, x: number, y: number): Promise<number[]> {
  const { stdout } = (await run(
    "ffmpeg",
    [
      "-v",
      "error",
      "-ss",
      String(at),
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      `format=rgb24,crop=1:1:${x}:${y}`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ],
    { encoding: "buffer" },
  )) as unknown as { stdout: Buffer };
  return [...stdout.subarray(0, 3)];
}

test("a trim of the default cut by the id the timeline shows finds its item", async () => {
  const [first] = (await resolveCut(root)).items;
  await picture.trimItem(root, projectId, { item_id: first.item_id, out_s: 3 });
  expect((await resolveCut(root)).items.map((item) => item.duration_s)).toEqual([3, 4]);
});

test("the first edit writes the default cut out as an explicit list with ids, and its timeline is unchanged", async () => {
  const before = await resolveCut(root);
  // Before cut.json exists, each item already has the id its first write will store.
  const shown = before.items.map((item) => item.item_id);
  for (const id of shown) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  await picture.splitItem(root, projectId, 6);
  const cut = await cutFile();
  expect(cut.edit).toHaveLength(3);
  expect(cut.edit[0].id).toBe(shown[0]);
  expect(cut.edit[1].id).toBe(shown[1]);
  const after = await resolveCut(root);
  expect(after.total_s).toBeCloseTo(before.total_s, 5);
  expect(after.items.map((item) => [item.shot_id, item.start_s, item.duration_s])).toEqual([
    [shots.a, 0, 4],
    [shots.b, 4, 2],
    [shots.b, 6, 2],
  ]);
  expect(cut.edit[1]).toMatchObject({ shot: shots.b, out_s: 2 });
  expect(cut.edit[2]).toMatchObject({ shot: shots.b, in_s: 2 });
});

test("a split renders the same frames as the item it split", async () => {
  const whole = await frameList(join(root, (await assembleCut(root)).path));
  await picture.splitItem(root, projectId, 1.5);
  await picture.splitItem(root, projectId, 5.25);
  const split = await frameList(join(root, (await assembleCut(root)).path));
  expect(split).toHaveLength(8 * 24);
  /*
    Each item is encoded on its own, so pixels differ by compression noise; a
    frame in the wrong place differs by its counter. Every frame must match the
    unsplit film's frame at the same index more closely than either neighbour.
  */
  for (const [index, frame] of split.entries()) {
    const same = distance(frame, whole[index]);
    for (const other of [index - 1, index + 1].filter((n) => n >= 0 && n < whole.length)) {
      if (distance(whole[other], whole[index]) > 0.5) expect(same, `frame ${index}`).toBeLessThan(distance(frame, whole[other]));
    }
  }
}, 120_000);

test("a split inside a dissolve or on a cut is refused and nothing is written", async () => {
  await picture.splitItem(root, projectId, 2);
  const [, second] = (await readCut(root)).cut.edit!.map((item) => item.id!);
  await picture.updateItem(root, projectId, { item_ids: [second], dissolve_s: 0.5 });
  const base = await cutBase(root);
  await expect(picture.splitItem(root, projectId, 1.75)).rejects.toThrow("inside a dissolve");
  // The dissolve moved the cuts: the second item now starts at 1.5 s and the third at 3.5 s.
  await expect(picture.splitItem(root, projectId, 3.5)).rejects.toThrow("already a cut");
  expect(await cutBase(root)).toBe(base);
});

test("narration is placed clear of spoken shots and other narration, follows a dissolve, and settles again after it", async () => {
  // The first shot has a spoken line, so narration that belongs to it goes after it.
  await writeFile(
    join(root, "scenes", "01-intro", "shots", "01-a", "shot.json"),
    JSON.stringify({
      id: shots.a,
      duration_s: 4,
      description: "01-a",
      dialogue: [{ speaker: "Mother", language: "English", text: "Come home." }],
    }),
  );
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "0.5",
    join(root, "unassigned", "audio", "speech-01.wav"),
  ]);
  const path = "unassigned/audio/speech-01.wav";
  const before = await resolveCut(root);
  const up = (seconds: number) => Math.round(Math.ceil(seconds * 10 - 1e-6)) / 10;
  const frame = (seconds: number) => Math.round(seconds * 24) / 24;
  const clear = up(before.items[0].duration_s + NARRATION_CLEARANCE_S);
  const next = up(clear + 0.5 + NARRATION_CLEARANCE_S);

  const { result } = await placeNarration(root, projectId, {
    cues: [
      { path, shot_id: shots.a, note: "One" },
      { path, shot_id: shots.a },
    ],
  });
  expect(result.unplaced).toEqual([]);
  expect(result.placed.map((cue) => cue.start_s)).toEqual([clear, next]);
  expect(result.placed[0]).toMatchObject({ wanted_s: 0, moved_s: clear, over: [before.items[1].label] });
  expect((await planCut(root)).narration_overlaps).toEqual([]);
  const [one, two] = result.placed.map((cue) => cue.cue_id);
  // A cue the film has no room for is reported and nothing is laid for it.
  const late = await placeNarration(root, projectId, { cues: [{ path, from_s: before.total_s - 0.2 }] });
  expect(late.result).toMatchObject({ placed: [], unplaced: [{ path, reason: expect.stringContaining("past the film's end") }] });
  expect((await readCut(root)).cut.cues.map((cue) => cue.id)).toEqual([one, two]);

  // A dissolve shortens the film, and the cues after it move with the picture, into the spoken shot's clearance.
  const second = before.items[1].item_id;
  await picture.updateItem(root, projectId, { item_ids: [second], dissolve_s: 0.5 });
  expect((await readCut(root)).cut.cues.map((cue) => cue.start_s)).toEqual([frame(clear - 0.5), frame(next - 0.5)]);
  expect((await planCut(root)).narration_overlaps.length).toBeGreaterThan(0);
  // Settling every cue again from where it is clears them without naming one.
  const settled = await placeNarration(root, projectId, {});
  expect(settled.result.placed.map((cue) => [cue.cue_id, cue.start_s])).toEqual([
    [one, clear],
    [two, next],
  ]);
  expect((await planCut(root)).narration_overlaps).toEqual([]);

  // A dissolve of 0 removes it, and the film after it moves back.
  await picture.updateItem(root, projectId, { item_ids: [second], dissolve_s: 0 });
  expect((await readCut(root)).cut.edit![1]).not.toHaveProperty("dissolve_s");
  expect((await readCut(root)).cut.cues.map((cue) => cue.start_s)).toEqual([frame(clear + 0.5), frame(next + 0.5)]);
  expect((await resolveCut(root)).total_s).toBeCloseTo(before.total_s, 3);
}, 60_000);

test("ripple delete removes a stretch of film, closes the gap, and moves what came after with it", async () => {
  const early = await addCue(root, projectId, { kind: "music", path: "unassigned/audio/music-01.wav", start_s: 0.5 });
  const inside = await addCue(root, projectId, { kind: "music", path: "unassigned/audio/music-01.wav", start_s: 3 });
  const late = await addCue(root, projectId, { kind: "music", path: "unassigned/audio/music-01.wav", start_s: 6 });
  await picture.rippleDelete(root, projectId, { from_s: 2.5, to_s: 5 });
  const timeline = await resolveCut(root);
  expect(timeline.total_s).toBeCloseTo(5.5, 5);
  expect(timeline.items.map((item) => [item.shot_id, item.duration_s])).toEqual([
    [shots.a, 2.5],
    [shots.b, 3],
  ]);
  const cues = Object.fromEntries((await cutFile()).cues.map((cue: { id: string; start_s: number }) => [cue.id, cue.start_s]));
  expect(cues).toEqual({ [early.id]: 0.5, [inside.id]: 2.5, [late.id]: 3.5 });
  // The film itself: the second shot now plays from 1 s into its take, right after 2.5 s of the first.
  const film = join(root, (await assembleCut(root)).path);
  expect((await frameList(film)).length).toBe(5.5 * 24);
}, 120_000);

test("items sit on the frames the export cuts them to, so a layer clip over one stays on it through retimes", async () => {
  // At 1.3x the 4 s take lasts 73.85 frames, so the next item starts off the 24 fps grid; at 1.308x, 73.39 frames.
  const [first, next] = (await resolveCut(root)).items.map((item) => item.item_id);
  await picture.updateItem(root, projectId, { item_ids: [first], speed: 1.3 });
  let timeline = await resolveCut(root);
  for (const item of timeline.items)
    for (const time of [item.start_s, item.duration_s]) expect(Math.abs(time * 24 - Math.round(time * 24))).toBeLessThan(1e-6);
  expect(Math.abs(timeline.total_s * 24 - Math.round(timeline.total_s * 24))).toBeLessThan(1e-6);
  // The render's own frame for it: round(73.85).
  const over = timeline.items.find((item) => item.item_id === next)!;
  expect(over.start_s * 24).toBeCloseTo(74, 6);
  const { result } = await picture.addLayerClip(root, projectId, {
    path: "scenes/01-intro/shots/02-b/takes/take-01.mp4",
    start_s: over.start_s,
    duration_s: 2,
  });
  // The ripple moves the clip by the item's whole frames (74 to 73), never by the raw 0.0188 s, which leaves it on frame 74,
  // a frame after its item starts.
  await picture.updateItem(root, projectId, { item_ids: [first], speed: 1.308 });
  timeline = await resolveCut(root);
  const moved = timeline.items.find((item) => item.item_id === next)!;
  expect(moved.start_s * 24).toBeCloseTo(73, 6);
  const clip = timeline.layers.flatMap((layer) => layer.clips).find((entry) => entry.id === result.clip.id)!;
  expect(clip.start_s * 24).toBeCloseTo(73, 6);
}, 60_000);

test("a trim moves the film after it, and refuses a trim past the end of the take", async () => {
  const cue = await addCue(root, projectId, { kind: "music", path: "unassigned/audio/music-01.wav", start_s: 5 });
  await picture.splitItem(root, projectId, 2);
  const [first] = (await readCut(root)).cut.edit!.map((item) => item.id!);
  await picture.trimItem(root, projectId, { item_id: first, in_s: 0.5 });
  expect((await resolveCut(root)).total_s).toBeCloseTo(7.5, 5);
  expect((await cutFile()).cues.find((entry: { id: string }) => entry.id === cue.id).start_s).toBeCloseTo(4.5, 5);
  await expect(picture.trimItem(root, projectId, { item_id: first, out_s: 9 })).rejects.toThrow("past the end");
  await expect(picture.trimItem(root, projectId, { item_id: first, in_s: 1.99 })).rejects.toThrow("at least one frame");
});

test("subtitle lines move with the picture as cues do, in the same undo step", async () => {
  await mkdir(join(root, "subtitles"), { recursive: true });
  const srt = join(root, "subtitles", "cut.srt");
  await writeFile(
    srt,
    ["1", "00:00:01,000 --> 00:00:02,000", "In the first shot", "", "2", "00:00:05,000 --> 00:00:06,000", "In the second shot", ""].join(
      "\n",
    ),
  );
  const { setSubtitles } = await import("../src/server/project-fs/cut-edit");
  await setSubtitles(root, projectId, "subtitles/cut.srt");
  const [first] = (await resolveCut(root)).items;
  await picture.trimItem(root, projectId, { item_id: first.item_id, out_s: 3 });
  // The line over the first shot stays; the one after it moves up with the second shot.
  expect((await resolveCut(root)).subtitles!.lines.map((line) => [line.start, line.end])).toEqual([
    [1, 2],
    [4, 5],
  ]);
  await stepCut(root, projectId, "undo");
  expect(await readFile(srt, "utf8")).toContain("00:00:05,000 --> 00:00:06,000");
});

test("a retake under subtitles timed on another take is reported", async () => {
  const [first] = (await resolveCut(root)).items;
  await mkdir(join(root, "subtitles"), { recursive: true });
  await writeFile(join(root, "subtitles", "cut.srt"), ["1", "00:00:01,000 --> 00:00:02,000", "A line", ""].join("\n"));
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      subtitles: { path: "subtitles/cut.srt", timed_on: { [first.item_id!]: "scenes/01-intro/shots/01-a/takes/take-00.mp4" } },
    }),
  );
  expect(
    (await resolveCut(root)).issues.some((issue) => issue.message.includes("timed on scenes/01-intro/shots/01-a/takes/take-00.mp4")),
  ).toBe(true);
  // A muted item's take is not heard, so no line can be timed on it: its retake is not reported.
  const cut = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
  const placed = (await resolveCut(root)).items;
  const withMute = async (mute: boolean) => {
    await writeFile(
      join(root, "cut.json"),
      JSON.stringify({
        ...cut,
        edit: placed.map((item, index) => ({ ...(item.edit as object), id: item.item_id, ...(index === 0 && mute ? { mute } : {}) })),
      }),
    );
    return (await resolveCut(root)).issues.some((issue) => issue.message.includes("timed on"));
  };
  expect(await withMute(false)).toBe(true);
  expect(await withMute(true)).toBe(false);
});

test("speed and freeze_s retime a shot item: half the length at 2x, then its last frame held, and the film after it moves", async () => {
  const cue = await addCue(root, projectId, { kind: "music", path: "unassigned/audio/music-01.wav", start_s: 5 });
  const [first] = (await resolveCut(root)).items;
  await picture.updateItem(root, projectId, { item_ids: [first.item_id!], speed: 2, freeze_s: 1 });
  const timeline = await resolveCut(root);
  expect(timeline.items.map((item) => item.duration_s)).toEqual([3, 4]);
  // The cue was 1 s into the second shot and stays there.
  expect((await cutFile()).cues.find((entry: { id: string }) => entry.id === cue.id).start_s).toBeCloseTo(4, 5);
  const film = await frameList(join(root, (await assembleCut(root)).path));
  expect(film.length).toBe(7 * 24);
  // At 2x the counter runs two frames a frame; the freeze repeats the last moving frame.
  expect(distance(film[10], film[11])).toBeGreaterThan(0.5);
  expect(distance(film[2 * 24 + 2], film[3 * 24 - 2])).toBeLessThan(0.01);
  // A split inside the freeze is refused; speed 1 and freeze 0 put it back as shot.
  await expect(picture.splitItem(root, projectId, 2.5)).rejects.toThrow("freeze");
  await picture.updateItem(root, projectId, { item_ids: [first.item_id!], speed: 1, freeze_s: 0 });
  expect((await readCut(root)).cut.edit![0]).not.toHaveProperty("speed");
  expect((await resolveCut(root)).total_s).toBeCloseTo(8, 5);
}, 120_000);

test("insert and move place items in order, and the first item never keeps a dissolve", async () => {
  await picture.insertItems(root, projectId, { items: [{ title: "第一集", duration_s: 2 }], at_index: 0 });
  let edit = (await readCut(root)).cut.edit!;
  expect(edit.map((item) => ("title" in item ? "title" : (item as { shot: string }).shot))).toEqual(["title", shots.a, shots.b]);
  await picture.updateItem(root, projectId, { item_ids: [edit[1].id!], dissolve_s: 0.5 });
  const [title, first, second] = edit.map((item) => item.id!);
  await picture.moveItems(root, projectId, { item_ids: [first], to_index: 0 });
  edit = (await readCut(root)).cut.edit!;
  expect(edit.map((item) => item.id)).toEqual([first, title, second]);
  expect((edit[0] as { dissolve_s?: number }).dissolve_s).toBeUndefined();
  // Inserting at a film time splits what plays there.
  await picture.insertItems(root, projectId, { items: [{ title: "Interlude", duration_s: 1 }], at_s: 1 });
  const timeline = await resolveCut(root);
  expect(timeline.items.map((item) => [item.kind, item.start_s, item.duration_s])).toEqual([
    ["shot", 0, 1],
    ["title", 1, 1],
    ["shot", 2, 3],
    ["title", 5, 2],
    ["shot", 7, 4],
  ]);
});

test("narration that has to move names the latest clear start before it, and max_move_s refuses a long jump", async () => {
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "0.5",
    join(root, "unassigned", "audio", "speech-01.wav"),
  ]);
  const path = "unassigned/audio/speech-01.wav";
  const up = (seconds: number) => Math.round(Math.ceil(seconds * 10 - 1e-6)) / 10;
  const down = (seconds: number) => Math.round(Math.floor(seconds * 10 + 1e-6)) / 10;
  const { total_s } = await resolveCut(root);
  const at = up(total_s / 2);
  const first = await placeNarration(root, projectId, { cues: [{ path, from_s: at }] });
  expect(first.result.placed[0]).toMatchObject({ start_s: at, moved_s: 0 });
  expect(first.result.placed[0]).not.toHaveProperty("clear_before_s");
  // Wanted just after the first cue starts: it goes after that cue, and names where it would fit before it.
  const after = up(at + 0.5 + NARRATION_CLEARANCE_S);
  const before = down(at - NARRATION_CLEARANCE_S - 0.5);
  const nudged = await placeNarration(root, projectId, { cues: [{ path, from_s: at + 0.2 }] });
  expect(nudged.result.placed[0]).toMatchObject({ start_s: after, clear_before_s: before });
  await stepCut(root, projectId, "undo");
  // With max_move_s below the jump, it is not laid, and both clear places are named.
  const refused = await placeNarration(root, projectId, { cues: [{ path, from_s: at + 0.2 }], max_move_s: 0.1 });
  expect(refused.result).toMatchObject({
    placed: [],
    unplaced: [{ path, clear_after_s: after, clear_before_s: before, reason: expect.stringContaining("past max_move_s 0.1") }],
  });
  expect((await readCut(root)).cut.cues).toHaveLength(1);
});

test("insert_items and place_narration name a shot by its folder, as generate calls do, and cut.json keeps its id", async () => {
  const { projectOp } = await import("./helpers/api");
  const inserted = await projectOp(projectId, "insert_items", { items: [{ shot: "scenes/01-intro/shots/02-b", out_s: 1 }], at_index: 0 });
  expect(inserted.ok).toBe(true);
  expect((await cutFile()).edit[0]).toMatchObject({ shot: shots.b, out_s: 1 });
  const unknown = await projectOp(projectId, "insert_items", { items: [{ shot: "09-none" }] });
  expect(unknown).toMatchObject({ status: 404, error: { message: expect.stringContaining("No shot with that id or folder") } });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "0.5",
    join(root, "unassigned", "audio", "speech-01.wav"),
  ]);
  const placed = await projectOp(projectId, "place_narration", {
    cues: [{ path: "unassigned/audio/speech-01.wav", shot_id: "01-intro/01-a" }],
  });
  expect(placed.ok).toBe(true);
  const timeline = await resolveCut(root);
  const start = timeline.items.find((item) => item.shot_id === shots.a)!.start_s;
  expect(timeline.cues.find((cue) => cue.kind === "narration")!.start_s).toBeGreaterThanOrEqual(start);
}, 60_000);

test("two edits sent at once with the same base: one is written, the other refused", async () => {
  const base = await cutBase(root);
  const results = await Promise.allSettled([picture.splitItem(root, projectId, 2, base), picture.splitItem(root, projectId, 6, base)]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
  expect((await readCut(root)).cut.edit).toHaveLength(3);
  expect(await cutHistory(root)).toEqual({ undo: 1, redo: 0 });
});

test("an edit sent with a stale base is refused, and undo and redo step through the edits", async () => {
  const base = await cutBase(root);
  await picture.splitItem(root, projectId, 2, base);
  await expect(picture.splitItem(root, projectId, 6, base)).rejects.toMatchObject({ status: 409 });
  const afterSplit = await cutBase(root);
  await picture.splitItem(root, projectId, 6, afterSplit);
  expect((await readCut(root)).cut.edit).toHaveLength(4);
  expect(await cutHistory(root)).toEqual({ undo: 2, redo: 0 });
  await stepCut(root, projectId, "undo");
  expect((await readCut(root)).cut.edit).toHaveLength(3);
  await stepCut(root, projectId, "undo");
  // Before the first edit there was no cut.json: it comes back as the default cut.
  expect((await resolveCut(root)).items.map((item) => item.duration_s)).toEqual([4, 4]);
  await expect(stepCut(root, projectId, "undo")).rejects.toThrow("Nothing to undo");
  await stepCut(root, projectId, "redo");
  expect((await readCut(root)).cut.edit).toHaveLength(3);
  // A new edit clears what redo could make.
  await picture.splitItem(root, projectId, 1);
  await expect(stepCut(root, projectId, "redo")).rejects.toThrow("Nothing to redo");
  // History lives in the project's disposable folder.
  expect((await readdir(join(root, ".valryn", "history", "cut", "undo"))).length).toBe(2);
});

test("undo to a cut that plays a deleted take is refused, keeps the cut and its history, and works once the take is back", async () => {
  const take = join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-01.mp4");
  const second = join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-02.mp4");
  await writeFile(second, await readFile(take));
  const item = { id: crypto.randomUUID(), shot: shots.a, take: "take-01" };
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [item, { id: crypto.randomUUID(), shot: shots.b }] }));
  await picture.rippleDelete(root, projectId, { item_ids: [item.id] });
  const kept = await readFile(take);
  await rm(take);
  const before = await readFile(join(root, "cut.json"), "utf8");
  await expect(stepCut(root, projectId, "undo")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("take-01") });
  expect(await readFile(join(root, "cut.json"), "utf8")).toBe(before);
  expect(await cutHistory(root)).toEqual({ undo: 1, redo: 0 });
  await writeFile(take, kept);
  await stepCut(root, projectId, "undo");
  expect((await readCut(root)).cut.edit).toHaveLength(2);
  expect(await cutHistory(root)).toEqual({ undo: 0, redo: 1 });
});

test("a layer clip lays a transparent picture over the film for its time only, at its place and opacity", async () => {
  // A red square on a transparent canvas.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red@1:s=100x100,format=rgba",
    "-vf",
    "pad=200:200:50:50:color=black@0",
    "-frames:v",
    "1",
    join(root, "unassigned", "images", "logo.png"),
  ]);
  const { result } = await picture.addLayerClip(root, projectId, {
    path: "unassigned/images/logo.png",
    start_s: 1,
    duration_s: 2,
    x: 0.25,
    y: 0.5,
    scale: 0.5,
  });
  expect(result.clip).toMatchObject({ path: "unassigned/images/logo.png", start_s: 1 });
  const timeline = await resolveCut(root);
  expect(timeline.layers[0].clips[0]).toMatchObject({ kind: "image", play_s: 2, has_alpha: true });
  const film = join(root, (await assembleCut(root)).path);
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", film]);
  const [width, height] = stdout.trim().split("\n")[0].split(",").map(Number);
  const centre = [Math.round(width * 0.25), Math.round(height * 0.5)];
  const red = await pixel(film, 2, centre[0], centre[1]);
  expect(red[0]).toBeGreaterThan(200);
  expect(red[2]).toBeLessThan(60);
  // Outside its time, and beside it where the canvas is transparent, the take shows: blue.
  const before = await pixel(film, 0.5, centre[0], centre[1]);
  expect(before[2]).toBeGreaterThan(150);
  const edge = await pixel(film, 2, Math.round(width * 0.25 - height * 0.5 * 0.45), centre[1]);
  expect(edge[2]).toBeGreaterThan(150);
  // Half opacity mixes red over blue.
  await picture.updateLayerClip(root, projectId, { clip_id: result.clip.id, opacity: 0.5 });
  const half = await pixel(join(root, (await assembleCut(root)).path), 2, centre[0], centre[1]);
  expect(half[0]).toBeGreaterThan(90);
  expect(half[2]).toBeGreaterThan(90);
}, 180_000);

test("a video layer covers every frame of its time in the export, its last frame included, and none after", async () => {
  // A white clip of exactly 48 frames over the blue and green takes.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=white:s=320x180:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(root, "unassigned", "images", "card.mp4"),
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
    join(root, "unassigned", "images", "grey.mp4"),
  ]);
  // One from frame 24 for its whole file; one from frame 108 cut short to end a hair past frame 139 (5.79167 s), as a
  // rounded time does; and a grey one meeting it there, which shares no frame with it and leaves none between.
  await picture.addLayerClip(root, projectId, { path: "unassigned/images/card.mp4", start_s: 1, fit: "cover" });
  await picture.addLayerClip(root, projectId, { path: "unassigned/images/card.mp4", start_s: 4.5, duration_s: 1.29167, fit: "cover" });
  await picture.addLayerClip(root, projectId, { path: "unassigned/images/grey.mp4", start_s: 5.79167, duration_s: 0.5, fit: "cover" });
  // As agents lay abutting clips: the first ending 1e-4 s before the frame the next starts on (7.5 s, frame 180), so the
  // two never overlap. It lost two frames in Ep 1's exports; it covers every frame up to the next clip.
  await picture.addLayerClip(root, projectId, { path: "unassigned/images/card.mp4", start_s: 6.5, duration_s: 0.9999, fit: "cover" });
  await picture.addLayerClip(root, projectId, { path: "unassigned/images/grey.mp4", start_s: 7.5, duration_s: 0.25, fit: "cover" });
  const frames = await frameList(join(root, (await assembleCut(root)).path));
  // A corner the frame counter never reaches.
  const shown = (low: number, high: number) =>
    frames
      .map((frame, index) => [index, frame[80 * 160 + 140]] as const)
      .filter(([, luma]) => luma >= low && luma <= high)
      .map(([index]) => index);
  // Covered: frames whose time is in [start, end), on the 24 fps grid.
  const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
  expect(shown(200, 255)).toEqual([...span(24, 71), ...span(108, 138), ...span(156, 179)]);
  expect(shown(110, 150)).toEqual([...span(139, 150), ...span(180, 185)]);
}, 180_000);

test("layer edits probe a layer file once per version, however many clips the track holds", async () => {
  const card = join(root, "unassigned", "images", "card.mp4");
  const make = (seconds: number) =>
    run("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=white:s=64x64:r=24",
      "-t",
      String(seconds),
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      card,
    ]);
  await make(1);
  const clips = [];
  for (const start_s of [0, 1, 2, 3])
    clips.push((await picture.addLayerClip(root, projectId, { path: "unassigned/images/card.mp4", start_s })).result.clip);
  const probed = () => vi.mocked(probeVideoAsync).mock.calls.filter(([file]) => file.endsWith("card.mp4")).length;
  vi.mocked(probeVideoAsync).mockClear();
  // Each edit checks the whole track for overlaps; none probes the file again.
  for (const clip of clips) await picture.updateLayerClip(root, projectId, { clip_id: clip.id, opacity: 0.8 });
  await resolveCut(root);
  expect(probed()).toBe(0);
  // A new version of the file is probed again, and its new length is what the cut plays.
  await make(0.5);
  expect((await resolveCut(root)).layers[0].clips[0]).toMatchObject({ play_s: 0.5 });
  expect(probed()).toBe(1);
}, 60_000);

test("a layer clip of another shape fills the frame with fit cover, where contain leaves the film showing at its edges", async () => {
  // A 2:1 red picture over a 16:9 film: fitted inside, it leaves strips above and below.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=400x200",
    "-frames:v",
    "1",
    join(root, "unassigned", "images", "wide.png"),
  ]);
  const { result } = await picture.addLayerClip(root, projectId, { path: "unassigned/images/wide.png", start_s: 0, duration_s: 2 });
  const corner = async () => {
    const film = join(root, (await assembleCut(root)).path);
    // Near the top, mid-frame: inside the take, above where a fitted 2:1 picture starts.
    return pixel(film, 1, 672, 20);
  };
  expect((await corner())[2]).toBeGreaterThan(150);
  await picture.updateLayerClip(root, projectId, { clip_id: result.clip.id, fit: "cover" });
  expect((await resolveCut(root)).layers[0].clips[0]).toMatchObject({ fit: "cover" });
  const red = await corner();
  expect(red[0]).toBeGreaterThan(200);
  expect(red[2]).toBeLessThan(60);
}, 180_000);

test("a transparent WebM layer keeps its transparency, as a background-removed cutout needs", async () => {
  // A red square on a transparent canvas, as VP9 with alpha.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red@1:s=100x100:r=24,format=rgba",
    "-t",
    "2",
    "-vf",
    "pad=200:200:50:50:color=black@0",
    "-c:v",
    "libvpx-vp9",
    "-pix_fmt",
    "yuva420p",
    "-auto-alt-ref",
    "0",
    join(root, "unassigned", "images", "cutout.webm"),
  ]);
  await picture.addLayerClip(root, projectId, { path: "unassigned/images/cutout.webm", start_s: 1, scale: 0.5 });
  expect((await resolveCut(root)).layers[0].clips[0]).toMatchObject({ kind: "video", has_alpha: true });
  const film = join(root, (await assembleCut(root)).path);
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", film]);
  const [width, height] = stdout.trim().split("\n")[0].split(",").map(Number);
  const centre = await pixel(film, 2, Math.round(width / 2), Math.round(height / 2));
  expect(centre[0]).toBeGreaterThan(200);
  // Where the cutout is transparent, the take shows through instead of black.
  const corner = await pixel(film, 2, Math.round(width / 2 - height * 0.5 * 0.45), Math.round(height / 2));
  expect(corner[2]).toBeGreaterThan(150);
}, 120_000);

test("the layer pass reads its clips inside the filter graph, never as inputs of their own", async () => {
  // A source assertion: FFmpeg 7's input scheduler stalls only now and then when
  // two clip inputs wait far apart on the film, so no render reliably shows it.
  const source = await readFile(join(process.cwd(), "src", "server", "project-fs", "assembly", "layers.ts"), "utf8");
  const layers = source.slice(source.indexOf("async function overlayLayers"));
  expect(layers).toContain("movie=");
  expect(layers.match(/['"]-i['"]/g)).toHaveLength(2); // the clip's own cut to FFV1, and the film
}, 10_000);

test("a layer clip that is not a picture in the project is refused, and one past the film is reported, not rendered", async () => {
  await expect(picture.addLayerClip(root, projectId, { path: "unassigned/audio/music-01.wav", start_s: 0 })).rejects.toThrow(
    "not a video or image",
  );
  await expect(picture.addLayerClip(root, projectId, { path: "../outside.png", start_s: 0 })).rejects.toThrow();
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=64x64",
    "-frames:v",
    "1",
    join(root, "unassigned", "images", "dot.png"),
  ]);
  const { result } = await picture.addLayerClip(root, projectId, { path: "unassigned/images/dot.png", start_s: 20, duration_s: 1 });
  const timeline = await resolveCut(root);
  expect(timeline.layers[0].clips).toEqual([]);
  expect(timeline.issues).toEqual([{ clip_id: result.clip.id, message: expect.stringContaining("after the film ends") }]);
});

test("a hand-written cut.json without ids resolves exactly as before and keeps working with edits", async () => {
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { shot: shots.b, in_s: 1 },
        { shot: shots.a, out_s: 3, dissolve_s: 0.5 },
      ],
      cues: [],
    }),
  );
  const before = await resolveCut(root);
  expect(before.items.map((item) => [item.start_s, item.duration_s])).toEqual([
    [0, 3],
    [2.5, 3],
  ]);
  // An item can be edited by the id the timeline shows before the file has any: the app trims it straight away.
  await picture.updateItem(root, projectId, { item_ids: [before.items[1].item_id], gain_db: -3 });
  expect((await readCut(root)).cut.edit![1]).toMatchObject({ id: before.items[1].item_id, gain_db: -3 });
  // The first op that writes gives every item an id and leaves the times alone.
  await picture.splitItem(root, projectId, 1);
  const after = await resolveCut(root);
  expect(after.total_s).toBeCloseTo(before.total_s, 5);
  expect(after.items.every((item) => item.item_id)).toBe(true);
  expect(
    createHash("sha256")
      .update(JSON.stringify(after.items.map((item) => item.path)))
      .digest("hex"),
  ).toBe(
    createHash("sha256")
      .update(JSON.stringify([before.items[0].path, before.items[0].path, before.items[1].path]))
      .digest("hex"),
  );
});

test("the picture has two tracks over it, graphics drawn on top, and one track shows one clip at a time", async () => {
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=64x64",
    "-frames:v",
    "1",
    join(root, "unassigned", "images", "badge.png"),
  ]);
  const empty = await resolveCut(root);
  expect(empty.layers.map((layer) => [layer.id, layer.name, layer.clips.length])).toEqual([
    ["overlay", "Overlay", 0],
    ["graphics", "Graphics", 0],
  ]);

  const first = await picture.addLayerClip(root, projectId, { path: "unassigned/images/badge.png", start_s: 1, duration_s: 2 });
  expect(first.result.track).toBe("overlay");
  // Overlapping on its own track is refused and names what is there; the other track takes it.
  await expect(picture.addLayerClip(root, projectId, { path: "unassigned/images/badge.png", start_s: 2, duration_s: 2 })).rejects.toThrow(
    "one track shows one picture at a time",
  );
  await picture.addLayerClip(root, projectId, { path: "unassigned/images/badge.png", start_s: 2, duration_s: 2, track: "graphics" });
  // Back to back is not an overlap.
  await picture.addLayerClip(root, projectId, { path: "unassigned/images/badge.png", start_s: 3, duration_s: 1 });
  // Moving a clip onto a track where it would overlap is refused too.
  await expect(picture.updateLayerClip(root, projectId, { clip_id: first.result.clip.id, track: "graphics" })).rejects.toThrow(
    "Graphics track already has",
  );
  const timeline = await resolveCut(root);
  expect(timeline.layers.map((layer) => layer.clips.map((clip) => clip.start_s))).toEqual([[1, 3], [2]]);
  expect(picture.defaultTrack("cut/overlays/motion-01.webm")).toBe("graphics");
});

test("split cuts sound clips and layer clips at the playhead into two that play on seamlessly", async () => {
  const added = await addCue(root, projectId, { kind: "music", path: "unassigned/audio/music-01.wav", start_s: 0.5 });
  const cueId = added.id;
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=64x64",
    "-frames:v",
    "1",
    join(root, "unassigned", "images", "badge.png"),
  ]);
  const laid = await picture.addLayerClip(root, projectId, { path: "unassigned/images/badge.png", start_s: 1, duration_s: 2 });
  const before = (await resolveCut(root)).cues.find((cue) => cue.id === cueId)!;

  const { result } = await picture.splitClips(root, projectId, { at_s: 2, cue_ids: [cueId], clip_ids: [laid.result.clip.id] });
  expect(result.made).toHaveLength(2);
  const timeline = await resolveCut(root);
  const [first, second] = timeline.cues.filter((cue) => cue.path === "unassigned/audio/music-01.wav").sort((a, b) => a.start_s - b.start_s);
  // The second plays on from where the first stopped in the file, and together they last as long as before.
  expect(first).toMatchObject({ start_s: 0.5, duration_s: 1.5, fade_out_s: 0 });
  expect(second).toMatchObject({ start_s: 2, in_s: 1.5, fade_in_s: 0 });
  expect(first.play_s + second.play_s).toBeCloseTo(before.play_s, 2);
  // A still has no place in a file to play on from; its two halves just meet.
  expect(timeline.layers[0].clips.map((clip) => [clip.start_s, clip.play_s, clip.in_s])).toEqual([
    [1, 1, undefined],
    [2, 1, undefined],
  ]);
  await expect(picture.splitClips(root, projectId, { at_s: 9, clip_ids: [laid.result.clip.id] })).rejects.toThrow(
    "is not playing at 9.00 s",
  );
});

test("a speed outside atempo's 0.5 to 2 chains steps that multiply to it", async () => {
  const { atempo } = await import("../src/server/project-fs/assembly/items");
  expect(atempo(1)).toBe("");
  expect(atempo(4)).toBe(",atempo=2,atempo=2");
  expect(atempo(0.25)).toBe(",atempo=0.5,atempo=0.5");
  expect(atempo(3)).toBe(",atempo=2,atempo=1.5");
});

test("a dissolve and a speed given together move the film after the item once each", async () => {
  const [, second] = (await resolveCut(root)).items.map((item) => item.item_id!);
  await picture.splitItem(root, projectId, 6);
  // At the start of the last item, which the edit below moves with the picture.
  const cue = await addCue(root, projectId, { kind: "music", path: "unassigned/audio/music-01.wav", start_s: 6 });
  await picture.updateItem(root, projectId, { item_ids: [second], dissolve_s: 0.5, speed: 2 });
  const last = (await resolveCut(root)).items.at(-1)!;
  expect(last.start_s).toBeCloseTo(4.5, 5);
  expect((await cutFile()).cues.find((entry: { id: string }) => entry.id === cue.id).start_s).toBeCloseTo(last.start_s, 5);
}, 60_000);
