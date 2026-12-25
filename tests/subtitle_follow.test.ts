import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Subtitle lines follow what they belong to through every edit of the cut, are
  timed from what is said, and are checked against it.

  The film: shot A (4 s, "Good evening to you all"), shot B (4 s, silent
  B-roll), shot C (4 s, "Never again"), with a narration cue over B.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { resolveCut } = await import("../src/server/project-fs/cut");
const { alignUnits, whenSaid, spokenUnits } = await import("../src/server/project-fs/subtitle-follow");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;
let items: string[];
let cueId: string;
const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
const readShot = async (folder: string) => JSON.parse(await readFile(join(shot(folder), "shot.json"), "utf8")) as { pinned_take?: string };
const srt = () => readFile(join(root, "subtitles", "cut.srt"), "utf8");

const LINES: Array<[number, number, string]> = [
  [0.5, 2, "Good evening"],
  [2, 3.5, "to you all"],
  [4.5, 6, "A long time ago"],
  [6, 7.5, "in a quiet town"],
  [9, 10.5, "Never again"],
];
const clock = (seconds: number) =>
  `00:00:${String(Math.floor(seconds)).padStart(2, "0")},${String(Math.round((seconds % 1) * 1000)).padStart(3, "0")}`;
const asSrt = (lines: typeof LINES) =>
  lines.map(([start, end, text], index) => `${index + 1}\n${clock(start)} --> ${clock(end)}\n${text}\n`).join("\n");

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-follow-"));
  projectId = crypto.randomUUID();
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
  await mkdir(join(root, "scenes", "01-intro"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  for (const [folder, text] of [
    ["01-a", "Good evening to you all."],
    ["02-b", ""],
    ["03-c", "Never again."],
  ] as const) {
    await mkdir(join(shot(folder), "takes"), { recursive: true });
    await writeFile(
      join(shot(folder), "shot.json"),
      JSON.stringify({
        id: crypto.randomUUID(),
        duration_s: 4,
        description: folder,
        ...(text ? { dialogue: [{ speaker: "Ann", language: "English", text }] } : {}),
      }),
    );
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x180:r=24",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=32000:cl=stereo",
      "-t",
      "4",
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
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=400:sample_rate=48000",
    "-t",
    "3",
    join(root, "cut", "audio", "vo.wav"),
  ]);
  await mkdir(join(root, "subtitles"), { recursive: true });
  await writeFile(join(root, "subtitles", "cut.srt"), asSrt(LINES));
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  cueId = (await op("add_cue", { kind: "narration", path: "cut/audio/vo.wav", start_s: 4.5 })).id;
  await op("update_cue", { cue_id: cueId, text: "A long time ago in a quiet town." });
  await op("set_subtitles", { path: "subtitles/cut.srt" });
  items = (await resolveCut(root)).items.map((item) => item.item_id!);
}, 60_000);

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

const op = async (name: string, input: object = {}) => {
  const answer = await projectOp(projectId, name, input);
  expect(answer.ok, `${name}: ${JSON.stringify(answer.error)}`).toBe(true);
  // add_cue answers with the cue, others with their own fields.
  return answer.result.cue ?? answer.result;
};
const lines = async () => (await resolveCut(root)).subtitles!.lines.map((line) => [line.text.replace(/\n/g, " "), line.start, line.end]);
const starts = async () => Object.fromEntries((await lines()).map(([text, start]) => [text, start]));
const issues = async () => (await resolveCut(root)).subtitles!.issues.map((issue) => `${issue.index}: ${issue.message}`);

test("moving a narration cue moves its lines and no others, in one undo step", async () => {
  await op("update_cue", { cue_id: cueId, start_s: 5 });
  expect(await starts()).toEqual({ "Good evening": 0.5, "to you all": 2, "A long time ago": 5, "in a quiet town": 6.5, "Never again": 9 });
  await op("place_narration", { cues: [{ cue_id: cueId, from_s: 4.4 }] });
  expect((await starts())["A long time ago"]).toBeCloseTo(4.4, 1);
  await op("undo");
  await op("undo");
  expect(await srt()).toBe(asSrt(LINES));
}, 60_000);

test("a deleted shot takes its lines with it and names them; narration keeps its own", async () => {
  const gone = await op("ripple_delete", { item_ids: [items[0]] });
  expect(gone.removed_subtitle_lines.map((line: { text: string }) => line.text)).toEqual(["Good evening", "to you all"]);
  expect(await starts()).toEqual({ "A long time ago": 0.5, "in a quiet town": 2, "Never again": 5 });
  await op("undo");
  expect(await srt()).toBe(asSrt(LINES));
  // The narration over the deleted shot moves to where it was, and its lines with it.
  const broll = await op("ripple_delete", { item_ids: [items[1]] });
  expect(broll.removed_subtitle_lines).toBeUndefined();
  expect((await resolveCut(root)).cues[0].start_s).toBe(4);
  expect(await starts()).toMatchObject({ "A long time ago": 4, "in a quiet town": 5.5, "Never again": 5 });
}, 60_000);

test("a stretch cut out of a shot takes only the lines in it, and the rest of the shot keeps its own", async () => {
  const gone = await op("ripple_delete", { from_s: 2, to_s: 3.5 });
  expect(gone.removed_subtitle_lines.map((line: { text: string }) => line.text)).toEqual(["to you all"]);
  expect(await starts()).toEqual({ "Good evening": 0.5, "A long time ago": 3, "in a quiet town": 4.5, "Never again": 7.5 });
}, 60_000);

test("reordered, trimmed, retimed and inserted picture carries its lines", async () => {
  await op("move_items", { item_ids: [items[2]], to_index: 0 });
  // Cues keep their film times, so the narration's lines stay; the spoken shots' go with them.
  expect(await starts()).toEqual({ "Never again": 1, "Good evening": 4.5, "to you all": 6, "A long time ago": 4.5, "in a quiet town": 6 });
  await op("undo");
  await op("trim", { item_id: items[0], in_s: 0.25 });
  expect(await starts()).toEqual({
    "Good evening": 0.25,
    "to you all": 1.75,
    "A long time ago": 4.25,
    "in a quiet town": 5.75,
    "Never again": 8.75,
  });
  await op("undo");
  await op("update_item", { item_id: items[0], speed: 0.5 });
  expect((await lines()).slice(0, 2)).toEqual([
    ["Good evening", 1, 4],
    ["to you all", 4, 7],
  ]);
  expect((await starts())["Never again"]).toBe(13);
  await op("undo");
  await op("insert_items", { items: [{ title: "Two", duration_s: 2 }], at_index: 1 });
  expect(await starts()).toEqual({ "Good evening": 0.5, "to you all": 2, "A long time ago": 6.5, "in a quiet town": 8, "Never again": 11 });
}, 60_000);

test("update_item swaps a take in place: its trim, mute and the cues stay, and a take too short is refused", async () => {
  const make = (name: string, seconds: number) =>
    run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=320x180:r=24",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=32000:cl=stereo",
      "-t",
      String(seconds),
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      join(shot("02-b"), "takes", name),
    ]);
  await make("take-02.mp4", 6);
  await make("take-03.mp4", 2);
  const cueAt = async () => (await resolveCut(root)).cues.find((cue) => cue.id === cueId)!.start_s;
  // The item follows the shot's current take, the newest (take-03, 2 s). Played to its end, the 6 s take lengthens it: the film after it moves by that, named in the result; the narration over it stays.
  const cStart = async () => (await resolveCut(root)).items[2].start_s;
  const cWas = await cStart();
  // A take is also named by its file name alone, beside its shot.
  const longer = await op("update_item", { item_id: items[1], take: "take-02" });
  expect(longer.swapped).toEqual([
    {
      item_id: items[1],
      shot_id: expect.any(String),
      take_was: "scenes/01-intro/shots/02-b/takes/take-03.mp4",
      take: "scenes/01-intro/shots/02-b/takes/take-02.mp4",
      current_take: false,
      film_after_moved_s: 4,
    },
  ]);
  expect(await cStart()).toBeCloseTo(cWas + 4, 3);
  expect(await cueAt()).toBe(4.5);
  await op("undo");
  // Trimmed and muted, the swap keeps in_s, out_s and the mute on the new take, and nothing on the film moves.
  await op("update_item", { item_id: items[1], take: "takes/take-01.mp4" });
  await op("trim", { item_id: items[1], in_s: 0.5, out_s: 3 });
  await op("update_item", { item_id: items[1], mute: true });
  const before = await lines();
  const kept = await op("update_item", { item_id: items[1], take: "scenes/01-intro/shots/02-b/takes/take-02.mp4" });
  expect(kept.item).toMatchObject({
    in_s: 0.5,
    out_s: 3,
    mute: true,
    muted_on: "scenes/01-intro/shots/02-b/takes/take-02.mp4",
    take: "scenes/01-intro/shots/02-b/takes/take-02.mp4",
  });
  expect(kept.swapped[0].film_after_moved_s).toBe(0);
  expect(await lines()).toEqual(before);
  expect(await cueAt()).toBe(4.5);
  // A take shorter than out_s, or one of another shot, is refused; null follows the shot's current take again.
  const short = await projectOp(projectId, "update_item", { item_id: items[1], take: "takes/take-03.mp4" });
  expect(short.error?.message).toMatch(/shorter than the item's out_s 3/);
  const other = await projectOp(projectId, "update_item", { item_id: items[1], take: "scenes/01-intro/shots/01-a/takes/take-01.mp4" });
  expect(other.error?.message).toMatch(/not a take of this shot/);
  expect((await projectOp(projectId, "update_item", { item_id: items[1], take: null })).error?.message).toMatch(
    /shorter than the item's out_s/,
  );
  // Where an item starts and ends is trim's: update_item refuses in_s and says so.
  expect((await projectOp(projectId, "update_item", { item_id: items[1], in_s: 1 })).error?.message).toMatch(
    /takes no in_s\. in_s: use trim\./,
  );
  // pin makes the swapped take its shot's current take, so the item plays the current take again; without it the pin is untouched.
  expect((await readShot("02-b")).pinned_take).toBeUndefined();
  const pinned = await op("update_item", { item_id: items[1], take: "take-01", pin: true });
  expect(pinned.swapped[0]).toMatchObject({ take: "scenes/01-intro/shots/02-b/takes/take-01.mp4", current_take: true });
  expect((await readShot("02-b")).pinned_take).toBe("takes/take-01.mp4");
  expect((await projectOp(projectId, "update_item", { item_id: items[1], mute: false, pin: true })).error?.message).toMatch(
    /pin pins the take named with take/,
  );
  // A mute sent with the swap is set on the take the item now plays, so get_cut has nothing to report about it.
  const swappedMuted = await op("update_item", { item_id: items[1], take: "take-02", pin: true, mute: true });
  expect(swappedMuted.item).toMatchObject({ mute: true, muted_on: "scenes/01-intro/shots/02-b/takes/take-02.mp4" });
  expect((await resolveCut(root)).issues.filter((issue) => issue.message.includes("muted while it played"))).toEqual([]);
}, 60_000);

test("a line over a track extract_audio took from a video is not checked against extract_audio's note; a fast English line is read in characters", async () => {
  // A dialogue cue plays sound taken from an archive video: its sidecar's prompt says where it came from, not what is said.
  await writeFile(
    join(root, "cut", "audio", "archive-01-audio.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date().toISOString(),
      prompt: "Audio extracted from unassigned/videos/archive-01.mp4",
      references: [],
    }),
  );
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=300:sample_rate=48000",
    "-t",
    "3",
    join(root, "cut", "audio", "archive-01-audio.wav"),
  ]);
  await op("add_cue", { kind: "dialogue", path: "cut/audio/archive-01-audio.wav", start_s: 10.6 });
  await writeFile(join(root, "subtitles", "cut.srt"), asSrt([...LINES, [10.6, 11.8, "Resilience matters in success."]]));
  const found = await issues();
  expect(found.filter((issue) => issue.includes("Nothing the cut is known to say"))).toEqual([]);
  // 30 characters in 1.2 s: 25 a second against 20, said in characters, not in Chinese ones.
  expect(found).toContain(
    "5: Line 6 is 25.0 characters a second; 20 is about as fast as subtitles read. Shorten it, or give it more time.",
  );
}, 60_000);

test("speech trimmed away takes its line; a narration cue cut in two keeps every line", async () => {
  const trimmed = await op("trim", { item_id: items[0], out_s: 2 });
  expect(trimmed.removed_subtitle_lines.map((line: { text: string }) => line.text)).toEqual(["to you all"]);
  await op("undo");
  await op("split", { at_s: 6, cue_ids: [cueId] });
  expect(await srt()).toBe(asSrt(LINES));
  const second = (await resolveCut(root)).cues.find((cue) => cue.id !== cueId)!;
  await op("update_cue", { cue_id: second.id, start_s: 6.5 });
  expect((await starts())["in a quiet town"]).toBe(6.5);
}, 60_000);

test("skipping a scene and bringing it back leaves every line where it was", async () => {
  const scene = (await resolveCut(root)).scenes[0].scene_id;
  await op("skip_scene", { scene_id: scene, skipped: true });
  await op("skip_scene", { scene_id: scene, skipped: false });
  expect(await srt()).toBe(asSrt(LINES));
}, 60_000);

async function hear(folder: string, take: string, segments: Array<[number, number, string]>) {
  await writeFile(
    join(shot(folder), "takes", `${take}.json`),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "take",
      origin: "valryn",
      created_at: new Date().toISOString(),
      references: [],
      transcript: {
        text: segments.map((segment) => segment[2]).join(" "),
        language: "en",
        has_speech: true,
        non_speech_notes: [],
        provider: "local",
        model: "whisper",
        created_at: new Date().toISOString(),
        segments: segments.map(([start_s, end_s, text]) => ({ start_s, end_s, text })),
      },
    }),
  );
}

test("lines are timed from what a take was heard to say, after a retake too, and a translation is refused", async () => {
  await hear("01-a", "take-01", [
    [1, 2, "Good evening"],
    [2.5, 3.5, "to you all."],
  ]);
  expect((await issues()).filter((issue) => issue.includes("are heard at"))).toEqual([]);
  // A new take says it later, and becomes the shot's current take.
  await run("ffmpeg", [
    "-v",
    "error",
    "-i",
    join(shot("01-a"), "takes", "take-01.mp4"),
    "-c",
    "copy",
    join(shot("01-a"), "takes", "take-02.mp4"),
  ]);
  await hear("01-a", "take-02", [
    [2, 2.75, "Good evening"],
    [3, 3.75, "to you all."],
  ]);
  expect((await issues()).filter((issue) => issue.includes("are heard at"))).toHaveLength(2);
  const timed = await op("retime_subtitles");
  expect(timed.retimed.map((line: { text: string; to_s: number }) => [line.text, line.to_s])).toEqual([
    ["Good evening", 2],
    ["to you all", 3],
  ]);
  // The narration was never transcribed, so its lines, which show while it plays, stay.
  expect(await lines()).toEqual([
    ["Good evening", 2, expect.closeTo(2.833, 2)],
    ["to you all", 3, expect.closeTo(3.833, 2)],
    ["A long time ago", 4.5, 6],
    ["in a quiet town", 6, 7.5],
    ["Never again", 9, 10.5],
  ]);
  expect(timed.not_said).toEqual([]);
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).subtitles.timed_on[items[0]]).toContain("take-02.mp4");
  await op("undo");
  expect(await srt()).toBe(asSrt(LINES));
  await writeFile(join(root, "subtitles", "cut.srt"), asSrt(LINES.map(([start, end], index) => [start, end, `第${index}句话说完了`])));
  expect((await projectOp(projectId, "retime_subtitles", {})).status).toBe(400);
}, 60_000);

test("narration whose voice file was transcribed is written from it", async () => {
  await writeFile(
    join(root, "cut", "audio", "vo.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date().toISOString(),
      references: [],
      prompt: "A long time ago! In a quiet town.",
      transcript: {
        text: "A long time ago in a quiet town",
        language: "en",
        has_speech: true,
        non_speech_notes: [],
        provider: "local",
        model: "whisper",
        created_at: new Date().toISOString(),
        segments: [
          { start_s: 0.25, end_s: 1, text: "A long time ago" },
          { start_s: 2, end_s: 2.75, text: "in a quiet town." },
        ],
      },
    }),
  );
  await op("update_cue", { cue_id: cueId, text: null });
  const made = await op("export_srt", { cut: true });
  expect(made.measured_narration_lines).toBe(2);
  // Without use_in_cut the cut keeps its own file, and the result says which, so a retime is not looked for in the new one.
  expect(made).toMatchObject({ cut_subtitles: "subtitles/cut.srt", in_cut: false, note: expect.stringContaining("subtitles/cut.srt") });
  const text = await readFile(join(root, made.path), "utf8");
  expect(text).toContain("00:00:04,750 --> 00:00:05,500\nA long time ago!");
  expect(text).toContain("00:00:06,500 --> 00:00:07,250\nIn a quiet town.");
}, 60_000);

test("the checks name lines too fast, too brief, too long, flashing over a cut, and said by nothing", async () => {
  expect(await issues()).toEqual([]);
  await writeFile(
    join(root, "subtitles", "cut.srt"),
    asSrt(
      [
        [0.5, 1, "Good evening"],
        [2, 4.2, "to you all"],
        [4.5, 12, "A long time ago"],
        [12, 12, ""],
      ].slice(0, 3) as typeof LINES,
    ),
  );
  const found = await issues();
  expect(found.some((issue) => issue.startsWith("0:") && issue.includes("a second"))).toBe(true);
  expect(found.some((issue) => issue.startsWith("0:") && issue.includes("under 0.83 s"))).toBe(true);
  expect(found.some((issue) => issue.startsWith("1:") && issue.includes("0.20 s past the cut at 4.00 s"))).toBe(true);
  expect(found.some((issue) => issue.startsWith("2:") && issue.includes("over 7 s"))).toBe(true);
  await writeFile(join(root, "subtitles", "cut.srt"), asSrt(LINES));
  await op("remove_cue", { cue_id: cueId });
  const unsaid = (await issues()).filter((issue) => issue.includes("known to say"));
  expect(unsaid.map((issue) => issue.slice(0, 1))).toEqual(["2", "3"]);
  // A cue whose words are not known may be saying them.
  await op("add_cue", { kind: "narration", path: "cut/audio/vo.wav", start_s: 4.5 });
  expect((await issues()).filter((issue) => issue.includes("known to say"))).toEqual([]);
}, 60_000);

test("units align in order, and texts that are not the same words do not", () => {
  expect(alignUnits(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"])).toEqual([
    [0, 0],
    [2, 2],
    [3, 3],
  ]);
  expect(alignUnits([], ["a"])).toEqual([]);
  expect(alignUnits(["a"], ["a"])).toEqual([[0, 0]]);
  const shuffled = Array.from({ length: 400 }, (_, index) => String((index * 37) % 101));
  const pairs = alignUnits(shuffled, [...shuffled.slice(3), "end"])!;
  expect(pairs).toHaveLength(397);
  expect(pairs.every(([a, b]) => a === b + 3)).toBe(true);
  // Chinese as a recognizer hears it, one homophone off: the line still falls where it was said.
  const units = spokenUnits("啸谷关下雪了", { start: 0, end: 9 }, [{ start: 1, end: 4, text: "笑谷关下雪了" }], "s");
  expect(units[0]).toMatchObject({ unit: "啸", from: 1, measured: true });
  expect(
    whenSaid(
      [
        { start: 0, end: 1, text: "啸谷关，" },
        { start: 1, end: 2, text: "下雪了。" },
      ],
      units,
    )!.map((line) => [line.from, line.to]),
  ).toEqual([
    [1, 2.5],
    [2.5, 4],
  ]);
}, 60_000);

/** Another take of shot A, newer than its first, `seconds` long. */
async function retake(seconds: number, name = "take-02.mp4") {
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=320x180:r=24",
    "-t",
    String(seconds),
    "-pix_fmt",
    "yuv420p",
    join(shot("01-a"), "takes", name),
  ]);
  const later = new Date(Date.now() + 60_000);
  await utimes(join(shot("01-a"), "takes", name), later, later);
}
const cueStart = async () => (await resolveCut(root)).cues.find((cue) => cue.id === cueId)!.start_s;
const cutFile = async () => JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
const LATER = { "Good evening": 0.5, "to you all": 2, "A long time ago": 7, "in a quiet town": 8.5, "Never again": 11.5 };

test("a longer current take moves later sound, layers and subtitles with the picture, and the next edit writes it", async () => {
  await op("add_layer_clip", { track: "overlay", path: "scenes/01-intro/shots/02-b/takes/take-01.mp4", start_s: 8, duration_s: 2 });
  const clip = async () => (await resolveCut(root)).layers.flatMap((layer) => layer.clips)[0].start_s;
  const written = await readFile(join(root, "cut.json"), "utf8");
  await retake(6.5);
  expect((await resolveCut(root)).items.map((item) => item.start_s)).toEqual([0, 6.5, 10.5]);
  expect([await cueStart(), await clip()]).toEqual([7, 10.5]);
  expect(await starts()).toEqual(LATER);
  // Reading changes no file of the film.
  expect(await readFile(join(root, "cut.json"), "utf8")).toBe(written);
  expect(await srt()).toBe(asSrt(LINES));

  await op("update_cue", { cue_id: cueId, gain_db: -2 });
  expect((await cutFile()).cues[0].start_s).toBe(7);
  expect([await cueStart(), await clip()]).toEqual([7, 10.5]);
  expect(await starts()).toEqual(LATER);
  expect(await srt()).toContain("00:00:07,000");

  // Undo takes the gain back and leaves the film in step; the longer take gone, everything is where it was.
  await op("undo");
  expect([await cueStart(), await clip()]).toEqual([7, 10.5]);
  await rm(join(shot("01-a"), "takes", "take-02.mp4"));
  expect([await cueStart(), await clip()]).toEqual([4.5, 8]);
  expect((await starts())["Never again"]).toBe(9);
}, 60_000);

test("undo back past a retake keeps the film in step with the take it plays now", async () => {
  await op("update_cue", { cue_id: cueId, start_s: 5 });
  await retake(6.5);
  await op("update_cue", { cue_id: cueId, gain_db: -2 });
  await op("undo");
  expect(await cueStart()).toBe(7.5);
  await op("undo");
  expect(await cueStart()).toBe(7);
  expect(await starts()).toEqual(LATER);
}, 60_000);

test("an item that names its take, and times changed by hand, stay as they are", async () => {
  await op("update_item", { item_id: items[0], take: "takes/take-01.mp4" });
  await retake(6.5);
  expect(await cueStart()).toBe(4.5);
  await op("update_item", { item_id: items[0], take: null });
  expect(await cueStart()).toBe(7);
  const cut = await cutFile();
  cut.cues[0].start_s = 6;
  await writeFile(join(root, "cut.json"), JSON.stringify(cut));
  expect(await cueStart()).toBe(6);
}, 60_000);

test("a take that cannot be read for a moment moves nothing", async () => {
  await retake(6.5);
  await op("update_cue", { cue_id: cueId, gain_db: -2 });
  const take = join(shot("01-a"), "takes", "take-02.mp4");
  const bytes = await readFile(take);
  const later = new Date(Date.now() + 120_000);
  await writeFile(take, "not a video");
  await utimes(take, later, later);
  await op("update_cue", { cue_id: cueId, gain_db: -3 });
  expect((await cutFile()).cues[0].start_s).toBe(7);
  await writeFile(take, bytes);
  await utimes(take, later, later);
  expect(await cueStart()).toBe(7);
}, 60_000);
