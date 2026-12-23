import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yauzl from "yauzl";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  cut.json against real FFmpeg output: where the timeline places shots and
  cues, that the form's edits stay inside the schema, and that a rendered cue
  is heard at its film time and nowhere else. Every file is disposable.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { readCut, resolveCut, assembleCut, exportCutStems, planCut, listSubtitleFiles, exportCutSrt, CUE_RULES } =
  await import("../src/server/project-fs/cut");
const { updateCue, setSceneSkipped, addCue, removeCue, setSubtitles, addSubtitleFile } = await import("../src/server/project-fs/cut-edit");
const { parseSrt } = await import("../src/server/project-fs/media-helpers");
const { validateProject } = await import("../src/server/project-fs/validate");

const run = promisify(execFile);
let root: string;
let projectId: string;
const ids = {
  a: crypto.randomUUID(),
  b: crypto.randomUUID(),
  music: crypto.randomUUID(),
  voice: crypto.randomUUID(),
  stray: crypto.randomUUID(),
};

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-cut-"));
  projectId = crypto.randomUUID();
  const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
  for (const folder of ["01-a", "02-b"]) await mkdir(join(shot(folder), "takes"), { recursive: true });
  await mkdir(join(root, "unassigned", "audio"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Cut Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(join(shot("01-a"), "shot.json"), JSON.stringify({ id: ids.a, duration_s: 2, description: "Dawn" }));
  await writeFile(join(shot("02-b"), "shot.json"), JSON.stringify({ id: ids.b, duration_s: 2, description: "Dusk" }));
  // Silent takes, so any sound in the render came from a cue.
  for (const folder of ["01-a", "02-b"]) {
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=320x180:r=24",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=32000:cl=stereo",
      "-t",
      "2",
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
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=660",
    "-t",
    "0.8",
    join(root, "unassigned", "audio", "speech-01.wav"),
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

const cut = (cues: unknown[]) => writeFile(join(root, "cut.json"), JSON.stringify({ cues }));

async function loudness(file: string, start: number, duration: number) {
  const { stderr } = await run("ffmpeg", [
    "-v",
    "info",
    "-ss",
    String(start),
    "-t",
    String(duration),
    "-i",
    file,
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  return Number(/mean_volume: (-?[\d.]+|-inf) dB/.exec(stderr)?.[1] ?? -Infinity);
}

test("without cut.json the cut is every current take in story order, with no cues", async () => {
  expect((await readCut(root)).exists).toBe(false);
  const timeline = await resolveCut(root);
  expect(timeline.items.map((item) => [item.shot_id, item.start_s, Math.round(item.duration_s)])).toEqual([
    [ids.a, 0, 2],
    [ids.b, 2, 2],
  ]);
  expect(timeline.items[1].label).toBe("1-02 Dusk");
  expect(timeline).toMatchObject({ has_cut_file: false, cues: [] });
});

test("a shot without a take is reported as missing, never silently cut short", async () => {
  await rm(join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-01.mp4"));
  const timeline = await resolveCut(root);
  expect(timeline.items.map((item) => item.shot_id)).toEqual([ids.b]);
  expect(timeline.missing_shots).toEqual([{ shot_id: ids.a, label: "1-01 Dawn" }]);
});

test("a cue starts at its time, music gives way to the next music cue, and a cue past the end is reported, not placed", async () => {
  await cut([
    { id: ids.music, kind: "music", path: "unassigned/audio/music-01.wav", start_s: 0.5 },
    { id: ids.voice, kind: "music", path: "unassigned/audio/music-01.wav", start_s: 2.5 },
    { id: ids.stray, kind: "narration", path: "unassigned/audio/music-01.wav", start_s: 9 },
  ]);
  const timeline = await resolveCut(root);
  expect(timeline.cues.map((cue) => cue.start_s)).toEqual([0.5, 2.5]);
  // The first plays until the second starts, plus the second's fade-in, so they cross.
  expect(timeline.cues[0].play_s).toBeCloseTo(2 + CUE_RULES.music.fade_in_s, 1);
  // A 10 s file starting at 2.5 s of a 4 s film plays to the end: 1.5 s.
  expect(timeline.cues[1].play_s).toBeCloseTo(1.5, 1);
  expect(timeline.issues).toEqual([{ cue_id: ids.stray, message: expect.stringContaining("after the film ends") }]);
  // validate_project reports the cue it cannot place (as a warning), and a cut.json that breaks the schema.
  expect(await validateProject(root)).toEqual([
    { path: "cut.json", pointer: "/cues/2", message: expect.stringContaining("after the film ends"), severity: "warning" },
  ]);
  await writeFile(join(root, "cut.json"), JSON.stringify({ cues: [{ id: ids.music, kind: "bell", path: "x.wav", start_s: 0 }] }));
  expect((await validateProject(root))[0]).toMatchObject({ path: "cut.json", message: expect.stringContaining("cues.0.kind") });
  await cut([{ id: ids.music, kind: "music", path: "unassigned/audio/music-01.wav", start_s: 0.5 }]);
  // The agent's plan has the same times, without the edit objects that repeat cut.json.
  const plan = await planCut(root);
  expect(plan.cues[0].start_s).toBe(0.5);
  expect(plan.items[0]).not.toHaveProperty("edit");
  expect(plan.items[1]).toMatchObject({ shot_id: ids.b, start_s: timeline.items[1].start_s });
});

test("the view moves a cue by its start time only, and keeps cut.json valid", async () => {
  await cut([{ id: ids.music, kind: "music", path: "unassigned/audio/music-01.wav", start_s: 0, note: "from the agent" }]);
  await updateCue(root, projectId, ids.music, { start_s: 1.26 });
  const saved = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
  expect(saved.cues[0]).toEqual({
    id: ids.music,
    kind: "music",
    path: "unassigned/audio/music-01.wav",
    start_s: 1.3,
    note: "from the agent",
  });
  await expect(updateCue(root, projectId, ids.music, { start_s: -1 })).rejects.toThrow("0 s or later");
  await expect(updateCue(root, projectId, crypto.randomUUID(), { start_s: 1 })).rejects.toThrow("not found");
  await removeCue(root, projectId, ids.music);
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).cues).toEqual([]);
});

test("a rendered cue is heard at its film time and not before it", async () => {
  await cut([
    { id: ids.music, kind: "music", path: "unassigned/audio/music-01.wav", start_s: 2 },
    { id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 3 },
  ]);
  const result = await assembleCut(root);
  expect(result).toMatchObject({ assembled: true, cue_issues: [] });
  const file = join(root, result.path);
  expect(await loudness(file, 0.2, 1.5)).toBeLessThan(-60);
  expect(await loudness(file, 2.2, 0.6)).toBeGreaterThan(-40);
  const sidecar = JSON.parse(await readFile(join(root, result.sidecar_path), "utf8"));
  expect(sidecar.settings).toMatchObject({ duck: true, loudness_lufs: -14 });
  // Each cue mixed at the gain that levels it to its bus, as the timeline shows it.
  const { cues } = await resolveCut(root);
  expect(sidecar.settings.cues.map((cue: { kind: string; gain_db: number }) => [cue.kind, cue.gain_db])).toEqual(
    cues.map((cue) => [cue.kind, cue.sound.level_db]),
  );
  expect(cues.map((cue) => cue.sound.bus)).toEqual([CUE_RULES.music.bus, CUE_RULES.narration.bus]);
}, 60_000);

/** Every entry of a zip, extracted into a folder beside it. */
async function unzip(file: string, into: string): Promise<string[]> {
  const zip = await promisify<string, yauzl.Options, yauzl.ZipFile>(yauzl.open)(file, { lazyEntries: true });
  const names: string[] = [];
  await new Promise<void>((resolve, reject) => {
    zip.on("entry", (entry: yauzl.Entry) => {
      names.push(entry.fileName);
      zip.openReadStream(entry, async (error, stream) => {
        if (error || !stream) return reject(error);
        const target = join(into, entry.fileName);
        await mkdir(join(target, ".."), { recursive: true });
        stream.pipe(createWriteStream(target)).on("close", () => zip.readEntry());
      });
    });
    zip.on("end", resolve).on("error", reject);
    zip.readEntry();
  });
  return names;
}

test("the zip export holds the silent picture and one full-length stem per kind of sound, each heard only where it plays", async () => {
  await cut([
    { id: ids.music, kind: "music", path: "unassigned/audio/music-01.wav", start_s: 2 },
    { id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 3 },
  ]);
  const result = await exportCutStems(root);
  expect(result.path).toMatch(/^exports\/Cut-Film-\d{8}-\d{6}\.zip$/);
  const folder = result.path.slice("exports/".length, -".zip".length);
  const out = join(root, "unzipped");
  const names = (await unzip(join(root, result.path), out)).map((name) => name.replace(folder, "assembly"));
  expect(names.sort()).toEqual(
    [
      "assembly/1-take-sound.wav",
      "assembly/2-narration.wav",
      "assembly/3-music.wav",
      "assembly/README.txt",
      "assembly/picture.mp4",
      "assembly/subtitles.srt",
    ]
      .sort()
      .filter((name) => name !== "assembly/subtitles.srt"),
  );
  const stem = (name: string) => join(out, folder, name);
  const streams = async (file: string) =>
    (await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,sample_rate", "-of", "csv=p=0", file])).stdout.trim();
  expect(await streams(stem("picture.mp4"))).toBe("video");
  expect(await streams(stem("3-music.wav"))).toBe("audio,48000");
  // Each stem runs the whole film from 0:00, so they line up laid at the start of a timeline.
  for (const name of ["1-take-sound.wav", "2-narration.wav", "3-music.wav"]) {
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", stem(name)]);
    expect(Number(stdout), name).toBeCloseTo(4, 1);
  }
  expect(await loudness(stem("3-music.wav"), 0.2, 1.5)).toBeLessThan(-60);
  // Stems are not levelled like the preview, and music sits under the film, so it is quieter than there.
  expect(await loudness(stem("3-music.wav"), 2.2, 0.6)).toBeGreaterThan(-55);
  expect(await loudness(stem("2-narration.wav"), 0.2, 2.5)).toBeLessThan(-60);
  expect(await loudness(stem("2-narration.wav"), 3.1, 0.5)).toBeGreaterThan(-40);
  expect(await loudness(stem("1-take-sound.wav"), 0, 4)).toBeLessThan(-60);
  // A second export never overwrites the first.
  expect((await exportCutStems(root)).path).not.toBe(result.path);
}, 90_000);

test("the take-sound stem stays on the picture at every cut, not a frame behind per join", async () => {
  // Each take opens with a short beep, so the second beep must land exactly on the cut.
  for (const folder of ["01-a", "02-b"]) {
    await run("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=320x180:r=24",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc='if(lt(t,0.05),sin(2*PI*1000*t),0)':s=32000",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      join(root, "scenes", "01-intro", "shots", folder, "takes", "take-01.mp4"),
    ]);
  }
  await cut([]);
  const result = await exportCutStems(root);
  const out = join(root, "unzipped");
  await unzip(join(root, result.path), out);
  const folder = result.path.slice("exports/".length, -".zip".length);
  const { stderr } = await run("ffmpeg", [
    "-v",
    "info",
    "-i",
    join(out, folder, "1-take-sound.wav"),
    "-af",
    "silencedetect=n=-30dB:d=0.5",
    "-f",
    "null",
    "-",
  ]);
  const beeps = [...stderr.matchAll(/silence_end: ([\d.]+)/g)].map((match) => Number(match[1]));
  expect(beeps[0]).toBeCloseTo(2, 2);
}, 90_000);

test("a skipped scene leaves the cut, keeps its files, and comes back where it was", async () => {
  const sceneTwo = crypto.randomUUID();
  const shotC = crypto.randomUUID();
  const folder = join(root, "scenes", "02-end", "shots", "01-c");
  await mkdir(join(folder, "takes"), { recursive: true });
  await writeFile(join(root, "scenes", "02-end", "scene.json"), JSON.stringify({ id: sceneTwo, name: "End" }));
  await writeFile(join(folder, "shot.json"), JSON.stringify({ id: shotC, duration_s: 3, description: "Night" }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=320x180:r=24",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=32000:cl=stereo",
    "-t",
    "3",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    join(folder, "takes", "take-01.mp4"),
  ]);
  const sceneOne = JSON.parse(await readFile(join(root, "scenes", "01-intro", "scene.json"), "utf8")).id;

  let timeline = await resolveCut(root);
  expect(timeline.scenes.map((scene) => [scene.name, scene.start_s, Math.round(scene.duration_s), scene.skipped])).toEqual([
    ["Intro", 0, 4, false],
    ["End", 4, 3, false],
  ]);

  await setSceneSkipped(root, projectId, sceneOne, true);
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).skip_scenes).toEqual([sceneOne]);
  timeline = await resolveCut(root);
  expect(timeline.items.map((item) => item.shot_id)).toEqual([shotC]);
  expect(timeline.total_s).toBeCloseTo(3, 1);
  expect(timeline.scenes.map((scene) => [scene.name, scene.start_s, scene.duration_s > 0, scene.skipped, scene.shots])).toEqual([
    ["Intro", 0, false, true, 2],
    ["End", 0, true, false, 1],
  ]);
  // Nothing but cut.json changed: the skipped scene's takes are still there.
  await readFile(join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-01.mp4"));

  await setSceneSkipped(root, projectId, sceneOne, false);
  expect((await resolveCut(root)).items).toHaveLength(3);
});

test("a cue added from the view is a project audio file at a film time, and anything else is refused", async () => {
  await cut([]);
  const cue = await addCue(root, projectId, { kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 1.26 });
  expect(cue).toMatchObject({ kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 1.3 });
  const timeline = await resolveCut(root);
  expect(timeline.cues.map((entry) => [entry.id, entry.start_s])).toEqual([[cue.id, 1.3]]);
  await expect(addCue(root, projectId, { kind: "music", path: "unassigned/audio/missing.wav", start_s: 0 })).rejects.toThrow(
    "not an audio file",
  );
  await expect(addCue(root, projectId, { kind: "music", path: "../outside.wav", start_s: 0 })).rejects.toThrow();
  await expect(addCue(root, projectId, { kind: "music", path: "unassigned/audio/music-01.wav", start_s: -1 })).rejects.toThrow(
    "0 s or later",
  );
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).cues).toHaveLength(1);
});

test("an SRT reads as editors write it: BOM, CRLF, dot milliseconds, no index, several lines", () => {
  const text =
    "\uFEFF1\r\n00:00:00,500 --> 00:00:01,250\r\nFirst line\r\nsecond line\r\n\r\n00:00:02.000 --> 00:00:03.5 X1:0\r\nNo index\r\n\r\n\r\n";
  expect(parseSrt(text)).toEqual([
    { start: 0.5, end: 1.25, text: "First line\nsecond line" },
    { start: 2, end: 3.5, text: "No index" },
  ]);
  expect(() => parseSrt("1\n00:00:01,000 -> 00:00:02,000\nBroken arrow\n")).toThrow("start --> end");
  expect(() => parseSrt("1\n00:00:02,000 --> 00:00:01,000\nBackwards\n")).toThrow("ends before it starts");
});

const SRT =
  "1\n00:00:00,500 --> 00:00:01,500\nHello\n\n2\n00:00:03,500 --> 00:00:09,000\nRuns past the end\n\n3\n00:00:20,000 --> 00:00:21,000\nAfter the film\n";

test("the cut names an .srt as its subtitles, shown on the film clock and cut at its end; a bad file is refused or reported", async () => {
  await mkdir(join(root, "exports"), { recursive: true });
  await writeFile(join(root, "exports", "subtitles.srt"), SRT);
  await writeFile(join(root, "exports", "broken.srt"), "not subtitles at all");
  await setSubtitles(root, projectId, "exports/subtitles.srt");
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).subtitles).toBe("exports/subtitles.srt");
  const timeline = await resolveCut(root);
  expect(timeline.subtitle_issue).toBeNull();
  expect(timeline.subtitles?.lines.map((line) => [line.start, Math.round(line.end * 10) / 10, line.text])).toEqual([
    [0.5, 1.5, "Hello"],
    [3.5, 4, "Runs past the end"],
  ]);
  expect(timeline.subtitles?.past_end).toBe(1);
  expect((await planCut(root)).subtitles).toMatchObject({ path: "exports/subtitles.srt", lines: 2, first_s: 0.5, past_end: 1 });

  await expect(setSubtitles(root, projectId, "exports/broken.srt")).rejects.toThrow("start --> end");
  await expect(setSubtitles(root, projectId, "unassigned/audio/music-01.wav")).rejects.toThrow(".srt");
  await expect(setSubtitles(root, projectId, "../outside.srt")).rejects.toThrow();
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).subtitles).toBe("exports/subtitles.srt");

  // A file named by hand that is gone is reported, by the view and by validate_project, and nothing is burned.
  await writeFile(join(root, "cut.json"), JSON.stringify({ subtitles: "exports/gone.srt" }));
  expect((await resolveCut(root)).subtitle_issue).toContain("exports/gone.srt");
  expect((await validateProject(root)).some((issue) => issue.path === "cut.json" && issue.pointer === "/subtitles")).toBe(true);

  await setSubtitles(root, projectId, null);
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8"))).not.toHaveProperty("subtitles");
  expect((await resolveCut(root)).subtitles).toBeNull();
});

test("an uploaded .srt lands in subtitles/ under the next free name, never over a file, and becomes the layer", async () => {
  expect((await addSubtitleFile(root, projectId, "Film.srt", SRT)).subtitles).toBe("subtitles/Film.srt");
  expect((await addSubtitleFile(root, projectId, "C:\\fakepath\\Film.srt", SRT)).subtitles).toBe("subtitles/Film-02.srt");
  expect(await readFile(join(root, "subtitles", "Film.srt"), "utf8")).toBe(SRT);
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).subtitles).toBe("subtitles/Film-02.srt");
  await expect(addSubtitleFile(root, projectId, "bad.srt", "nothing here")).rejects.toThrow("bad.srt");
  expect(await listSubtitleFiles(root)).toEqual(expect.arrayContaining(["subtitles/Film.srt", "subtitles/Film-02.srt"]));
});

/** The brightest luma in the lower third of one frame: grey takes stay near 128, burned white text lifts it. */
async function lowerThirdPeak(file: string, at: number) {
  const { stderr } = await run("ffmpeg", [
    "-v",
    "info",
    "-ss",
    String(at),
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    "crop=iw:ih/3:0:ih*2/3,signalstats,metadata=print:key=lavfi.signalstats.YMAX",
    "-f",
    "null",
    "-",
  ]);
  return Number(/lavfi\.signalstats\.YMAX=(\d+)/.exec(stderr)?.[1]);
}

test("Render burns the cut's subtitles in where they fall, and Export carries the file as subtitles.srt", async () => {
  await mkdir(join(root, "exports"), { recursive: true });
  await writeFile(join(root, "exports", "subtitles.srt"), SRT);
  await setSubtitles(root, projectId, "exports/subtitles.srt");
  const result = await assembleCut(root);
  const film = join(root, result.path);
  expect(await lowerThirdPeak(film, 1)).toBeGreaterThan(200);
  expect(await lowerThirdPeak(film, 2.5)).toBeLessThan(180);
  expect(JSON.parse(await readFile(join(root, result.sidecar_path), "utf8")).settings.subtitles).toBe("exports/subtitles.srt");

  const zip = await exportCutStems(root);
  const folder = zip.path.slice("exports/".length, -".zip".length);
  const out = join(root, "unzipped");
  expect(await unzip(join(root, zip.path), out)).toContain(`${folder}/subtitles.srt`);
  expect(parseSrt(await readFile(join(out, folder, "subtitles.srt"), "utf8")).map((line) => line.text)).toEqual([
    "Hello",
    "Runs past the end",
  ]);
  expect(await readFile(join(out, folder, "README.txt"), "utf8")).toContain("from exports/subtitles.srt");
}, 90_000);

test("an edit item names a take by its id, its project path or its path in the shot, with or without the shot", async () => {
  const { scanProject } = await import("../src/server/project-fs/scan");
  const { mediaId } = await import("../src/server/project-fs/model");
  const scan = await scanProject(root);
  const take = scan.scenes[0].shots[1].media.find((media) => media.kind === "video")!;
  const full = "scenes/01-intro/shots/02-b/takes/take-01.mp4";
  for (const item of [
    { take: full },
    { take: mediaId(projectId, take) },
    { shot: ids.b, take: "takes/take-01.mp4" },
    { shot: ids.b, take: mediaId(projectId, take) },
  ]) {
    await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ shot: ids.a }, { ...item, out_s: 1 }] }));
    const timeline = await resolveCut(root);
    expect(timeline.items[1]).toMatchObject({ shot_id: ids.b, path: full, duration_s: 1 });
  }
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ shot: ids.a, take: "takes/take-09.mp4" }] }));
  await expect(resolveCut(root)).rejects.toThrow("path in the shot");
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ in_s: 1 }] }));
  await expect(resolveCut(root)).rejects.toThrow();
});

test("subtitles from the cut carry shot dialogue cut with its trim and narration text a sentence a line, on the film clock", async () => {
  const shotA = join(root, "scenes", "01-intro", "shots", "01-a", "shot.json");
  await writeFile(
    shotA,
    JSON.stringify({
      id: ids.a,
      duration_s: 2,
      description: "Dawn",
      dialogue: [{ speaker: "Mother", language: "Chinese", text: "回家吃饭" }],
    }),
  );
  await writeFile(
    join(root, "unassigned", "audio", "speech-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date().toISOString(),
      prompt: "天亮了。他走了。",
    }),
  );
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=500",
    "-t",
    "0.6",
    join(root, "unassigned", "audio", "music-02.wav"),
  ]);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ shot: ids.b }, { shot: ids.a, in_s: 0.5 }],
      cues: [
        { id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 0.2 },
        // Narration with no known text is listed, not guessed.
        { id: ids.stray, kind: "narration", path: "unassigned/audio/music-02.wav", start_s: 1 },
      ],
    }),
  );
  const made = await exportCutSrt(root);
  expect(made).toMatchObject({
    path: "exports/Cut-Film-subtitles-cut.srt",
    dialogue_lines: 1,
    narration_lines: 2,
    narration_without_text: ["unassigned/audio/music-02.wav"],
  });
  const lines = parseSrt(await readFile(join(root, made.path), "utf8"));
  expect(lines.map((line) => line.text)).toEqual(["天亮了。", "他走了。", "回家吃饭"]);
  // Narration splits its 0.8 s by sentence length from its start; the dialogue starts where shot a starts, less its trim.
  expect(lines[0].start).toBeCloseTo(0.2, 2);
  expect(lines[1].end).toBeCloseTo(1, 2);
  expect(lines[2].start).toBeCloseTo(2, 1);
  expect(lines[2].end).toBeCloseTo(3.5, 1);
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8"))).not.toHaveProperty("subtitles");
  expect((await exportCutSrt(root)).path).toBe("exports/Cut-Film-subtitles-cut-02.srt");

  // A cue's own text wins over its file's, and a cue without known file text is subtitled by it.
  const cut = JSON.parse(await readFile(join(root, "cut.json"), "utf8"));
  cut.cues[1].text = "风停了。";
  await writeFile(join(root, "cut.json"), JSON.stringify(cut));
  const withText = await exportCutSrt(root);
  expect(withText.narration_without_text).toEqual([]);
  expect(parseSrt(await readFile(join(root, withText.path), "utf8")).map((line) => line.text)).toContain("风停了。");
});

test("subtitles from the cut never overlap: narration running into a spoken shot ends where the line begins", async () => {
  const shotA = join(root, "scenes", "01-intro", "shots", "01-a", "shot.json");
  await writeFile(
    shotA,
    JSON.stringify({
      id: ids.a,
      duration_s: 2,
      description: "Dawn",
      dialogue: [{ speaker: "Mother", language: "Chinese", text: "回家吃饭" }],
    }),
  );
  await writeFile(
    join(root, "unassigned", "audio", "speech-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date().toISOString(),
      prompt: "天亮了。",
    }),
  );
  // Shot b plays first; the narration starts late in it and runs into shot a, whose line starts at its start.
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ shot: ids.b }, { shot: ids.a }],
      cues: [{ id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 1.5 }],
    }),
  );
  const lines = parseSrt(await readFile(join(root, (await exportCutSrt(root)).path), "utf8"));
  expect(lines.map((line) => line.text)).toEqual(["天亮了。", "回家吃饭"]);
  expect(lines[0].end).toBeCloseTo(lines[1].start, 3);
});

test("a take path inside a shot needs its shot: alone it is refused, never matched to the first shot with that file", async () => {
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ take: "takes/take-01.mp4" }] }));
  await expect(resolveCut(root)).rejects.toThrow("name its shot");
});

test("an oversized subtitle upload is refused from its declared length, before its body is read", async () => {
  const { POST } = await import("../app/api/projects/[id]/cut/subtitles/route");
  const request = new Request(`http://127.0.0.1:3000/api/projects/${projectId}/cut/subtitles`, {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(50 * 1024 * 1024) },
    body: "",
  });
  const response = await POST(request, { params: Promise.resolve({ id: projectId }) });
  expect(response.status).toBe(413);
  await expect(readdir(join(root, "subtitles"))).rejects.toThrow();
});

test("a muted take is silent in the render and a lowered one quieter, while its file is unchanged", async () => {
  const take = join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-01.mp4");
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=320x180:r=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=32000",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ac",
    "2",
    "-shortest",
    take,
  ]);
  const before = await readFile(take);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({ edit: [{ shot: ids.a, mute: true }, { shot: ids.a }, { shot: ids.a, gain_db: -20 }] }),
  );
  const file = join(root, (await assembleCut(root)).path);
  expect(await loudness(file, 0.3, 1.4)).toBeLessThan(-60);
  const full = await loudness(file, 2.3, 1.4);
  expect(full).toBeGreaterThan(-40);
  expect(await loudness(file, 4.3, 1.4)).toBeLessThan(full - 10);
  expect(await readFile(take)).toEqual(before);
}, 90_000);

test("a cue starts into its file at in_s, moves from its kind's level by gain_db, and replaces its fades", async () => {
  await cut([
    {
      id: ids.music,
      kind: "music",
      path: "unassigned/audio/music-01.wav",
      start_s: 0,
      in_s: 8,
      gain_db: -6,
      fade_in_s: 0,
      fade_out_s: 0.5,
    },
    { id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 1, in_s: 2 },
  ]);
  const timeline = await resolveCut(root);
  // 2 s are left of the 10 s file from 8 s in.
  expect(timeline.cues[0].play_s).toBeCloseTo(2, 1);
  // A cue that starts past the end of its file plays for no time and says why.
  expect(timeline.issues).toEqual([{ cue_id: ids.voice, message: expect.stringContaining("past the end of its 0.8 s file") }]);
  const result = await assembleCut(root);
  const sidecar = JSON.parse(await readFile(join(root, result.sidecar_path), "utf8"));
  expect(sidecar.settings.cues[0]).toMatchObject({
    trim_in_s: 8,
    gain_db: timeline.cues[0].sound.level_db - 6,
    fade_in_s: 0,
    fade_out_s: 0.5,
  });
  // Heard from the first frame, with no fade-in, and gone after its 2 s.
  expect(await loudness(join(root, result.path), 0, 0.3)).toBeGreaterThan(-40);
  expect(await loudness(join(root, result.path), 2.2, 1.5)).toBeLessThan(-60);
}, 60_000);

test("a cue that starts into its file still waits for its start_s in the film", async () => {
  await cut([{ id: ids.music, kind: "music", path: "unassigned/audio/music-01.wav", start_s: 1.5, in_s: 8, fade_in_s: 0, fade_out_s: 0 }]);
  const file = join(root, (await assembleCut(root)).path);
  expect(await loudness(file, 0, 1.2)).toBeLessThan(-60);
  expect(await loudness(file, 1.7, 1)).toBeGreaterThan(-40);
}, 60_000);

test("the plan names narration over narration or over a spoken shot, and narration closer than the clearance", async () => {
  const shotB = join(root, "scenes", "01-intro", "shots", "02-b", "shot.json");
  await writeFile(
    shotB,
    JSON.stringify({
      id: ids.b,
      duration_s: 2,
      description: "Dusk",
      dialogue: [{ speaker: "Mother", language: "English", text: "Come home." }],
    }),
  );
  const third = crypto.randomUUID();
  await cut([
    { id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 0 },
    { id: ids.stray, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 0.5 },
    { id: third, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 1.5 },
  ]);
  const plan = await planCut(root);
  expect(plan.narration_overlaps.map((entry) => [entry.cue_id, entry.with, Number(entry.overlap_s.toFixed(1))])).toEqual([
    [ids.voice, { cue_id: ids.stray }, 0.3],
    // The second ends at 1.3 s, 0.2 s before the third: inside the clearance.
    [ids.stray, { cue_id: third }, -0.2],
    // The third runs from 1.5 s to 2.3 s, 0.3 s into the spoken shot at 2 s.
    [third, { shot_id: ids.b, label: "1-02 Dusk" }, 0.3],
  ]);
  await cut([{ id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 0 }]);
  expect((await planCut(root)).narration_overlaps).toEqual([]);
});

test("a long cut subtitle becomes cards of up to two lines, broken between words, at a clause where one fits", async () => {
  await writeFile(
    join(root, "unassigned", "audio", "speech-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date().toISOString(),
      prompt: "The river froze that winter, and the boats stayed in until spring came back.",
    }),
  );
  // max_chars is a width in Chinese characters: 15 holds about 30 Latin letters and spaces.
  await cut([{ id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 0 }]);
  const made = await exportCutSrt(root, { max_chars: 15 });
  expect(made.max_chars).toBe(15);
  const lines = parseSrt(await readFile(join(root, made.path), "utf8"));
  expect(lines.map((line) => line.text)).toEqual(["The river froze that winter,", "and the boats stayed in\nuntil spring came back."]);
  expect(lines[0].start).toBeCloseTo(0, 2);
  expect(lines[1].end).toBeCloseTo(0.8, 2);
});

test("a Chinese subtitle breaks only between words, never before a closing mark, and never strands a word or two", async () => {
  const split = async (prompt: string, max_chars: number) => {
    await writeFile(
      join(root, "unassigned", "audio", "speech-01.json"),
      JSON.stringify({
        id: crypto.randomUUID(),
        kind: "audio",
        role: "speech",
        origin: "valryn",
        created_at: new Date().toISOString(),
        prompt,
      }),
    );
    await cut([{ id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 0 }]);
    return parseSrt(await readFile(join(root, (await exportCutSrt(root, { max_chars })).path), "utf8")).map((line) => line.text);
  };
  // No comma to break at: the cards still break between words, never inside 烤红薯 or 上课.
  const cards = await split("放学以后我们去吃烤红薯然后回家上课", 6);
  expect(cards).toEqual(["放学以后我们", "去吃烤红薯\n然后回家上课"]);
  // The break comes at the clause mark, which stays with the words before it, rather than evening out the lines.
  expect(await split("风起兮，龙举而景云属，虎啸而谷风至。", 12)).toEqual(["风起兮，龙举而景云属，\n虎啸而谷风至。"]);
  // Lines from a real episode at 9:16 (twelve to a line). A sentence that fills one card exactly but cannot be cut into two
  // lines of twelve takes two cards, broken at its comma, never leaving 哭了。 alone.
  expect(await split("当看到啸谷的名字出现在榜单之中，他蹲在墙角哭了。", 12)).toEqual([
    "当看到啸谷的名字\n出现在榜单之中，",
    "他蹲在墙角哭了。",
  ]);
  // A particle stays with its verb (跑了), and a line does not end on 的 when another break balances nearly as well.
  expect(await split("发榜那天，他光着脚跑了三里多路去看成绩。", 12)).toEqual(["发榜那天，他光着脚跑了\n三里多路去看成绩。"]);
  expect(await split("要拿走母亲祭祀才用的香炉和蜡烛台。", 12)).toEqual(["要拿走母亲祭祀\n才用的香炉和蜡烛台。"]);
  // A card ends at the first clause rather than holding a line that splits 极旧的 from 煤油灯.
  expect(await split("每当夜幕降临，一盏极旧的煤油灯晕开一圈昏黄的光，便成了他全部的世界。", 12)).toEqual([
    "每当夜幕降临，",
    "一盏极旧的煤油灯晕开\n一圈昏黄的光，",
    "便成了他全部的世界。",
  ]);
  // Two lines of twelve would split 啸谷, so the sentence takes two cards at its comma.
  expect(await split("当蝉鸣再次唤醒夏天时，啸谷的高中生活已落下帷幕。", 12)).toEqual([
    "当蝉鸣再次唤醒夏天时，",
    "啸谷的高中生活\n已落下帷幕。",
  ]);
  for (const line of [...cards, ...(await split("课，一二三四五六七八九十甲乙丙丁戊。", 6))].flatMap((card) => card.split("\n"))) {
    expect([...line].length).toBeGreaterThanOrEqual(3);
    expect([...line].length).toBeLessThanOrEqual(6);
    expect(line).not.toMatch(/^[，。！？、；：”」]/);
  }
});

test("without max_chars, cut subtitles fit a burned-in line at the film frame, and get_cut reports a line the renderer would wrap", async () => {
  const project = join(root, "valryn.json");
  await writeFile(project, JSON.stringify({ ...JSON.parse(await readFile(project, "utf8")), aspect_ratio: "9:16" }));
  await writeFile(
    join(root, "unassigned", "audio", "speech-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date().toISOString(),
      prompt: "那年冬天河面结了厚厚的冰我们沿着老磨坊往外走谁也没说话。",
    }),
  );
  await cut([{ id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 0 }]);
  // At 9:16 and size 16, twelve Chinese characters fit on a burned line (measured: the thirteenth wraps).
  const made = await exportCutSrt(root);
  expect(made.max_chars).toBe(12);
  const lines = parseSrt(await readFile(join(root, made.path), "utf8")).flatMap((line) => line.text.split("\n"));
  expect(lines.every((line) => [...line].length <= 12)).toBe(true);

  await mkdir(join(root, "subtitles"), { recursive: true });
  await writeFile(
    join(root, "subtitles", "hand.srt"),
    "1\n00:00:00,000 --> 00:00:01,000\n一二三四五六七八九十甲乙丙\n\n2\n00:00:01,000 --> 00:00:02,000\n一二三四五六\n七八九十甲乙\n",
  );
  await writeFile(join(root, "cut.json"), JSON.stringify({ cues: [], subtitles: "subtitles/hand.srt" }));
  const subtitles = (await resolveCut(root)).subtitles!;
  expect(subtitles.line_fits).toBe(12);
  // These lines are also too fast to read, which is not what is under test.
  const wide = (entry: typeof subtitles) => entry.issues.filter((issue) => !issue.message.includes("a second"));
  expect(wide(subtitles)).toEqual([{ index: 0, message: expect.stringContaining("wider than the picture") }]);
  // A larger size fits fewer; soft subtitles are drawn by the player, so nothing is reported.
  await writeFile(join(root, "cut.json"), JSON.stringify({ cues: [], subtitles: { path: "subtitles/hand.srt", style: { size: 40 } } }));
  expect(wide((await resolveCut(root)).subtitles!)).toHaveLength(2);
  await writeFile(join(root, "cut.json"), JSON.stringify({ cues: [], subtitles: { path: "subtitles/hand.srt", burn: false, soft: true } }));
  expect(wide((await resolveCut(root)).subtitles!)).toEqual([]);
});

test("a matched grade or a mute decided on one take is reported once its shot plays another", async () => {
  const { updateItem } = await import("../src/server/project-fs/cut-picture");
  const first = "scenes/01-intro/shots/01-a/takes/take-01.mp4";
  const itemA = crypto.randomUUID(),
    itemB = crypto.randomUUID();
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: itemA, shot: ids.a, grade: { exposure: 0.1, match: true, matched_on: first } },
        { id: itemB, shot: ids.b },
      ],
      cues: [],
    }),
  );
  // Both items take the mute in one edit, each kept with the take it was set on.
  await updateItem(root, projectId, { item_ids: [itemA, itemB], mute: true });
  const edit = JSON.parse(await readFile(join(root, "cut.json"), "utf8")).edit;
  expect(edit.map((item: { mute?: boolean; muted_on?: string }) => [item.mute, item.muted_on])).toEqual([
    [true, first],
    [true, "scenes/01-intro/shots/02-b/takes/take-01.mp4"],
  ]);
  expect((await resolveCut(root)).issues).toEqual([]);
  // One id that is not in the cut refuses the whole edit.
  await expect(updateItem(root, projectId, { item_ids: [itemA, "nope"], gain_db: -3 })).rejects.toThrow();
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).edit[0]).not.toHaveProperty("gain_db");

  // A retake becomes shot a's current take: the mute and the matched grade were decided on the old one.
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
    join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-02.mp4"),
  ]);
  const issues = (await resolveCut(root)).issues;
  expect(issues).toEqual([
    { item_id: itemA, message: expect.stringContaining(`measured on ${first}`) },
    { item_id: itemA, message: expect.stringContaining(`muted while it played ${first}`) },
  ]);
  // Clearing the mute clears the take it was set on.
  await updateItem(root, projectId, { item_ids: [itemA], mute: false });
  expect(JSON.parse(await readFile(join(root, "cut.json"), "utf8")).edit[0]).not.toHaveProperty("muted_on");
});

test("an item whose take is gone still takes a gain or backdrop, and refuses a mute with 400", async () => {
  const { updateItem } = await import("../src/server/project-fs/cut-picture");
  const itemA = crypto.randomUUID(),
    gone = crypto.randomUUID();
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: itemA, shot: ids.a },
        { id: gone, shot: ids.b },
      ],
      cues: [],
    }),
  );
  // Shot b's only take is deleted: the item stays in the edit list, reported missing.
  await rm(join(root, "scenes", "01-intro", "shots", "02-b", "takes", "take-01.mp4"));
  await updateItem(root, projectId, { item_ids: [gone], gain_db: -3 });
  await updateItem(root, projectId, { item_ids: [gone], backdrop: { color: "#102030" } });
  const edit = JSON.parse(await readFile(join(root, "cut.json"), "utf8")).edit;
  expect(edit[1]).toMatchObject({ gain_db: -3, backdrop: { color: "#102030" } });
  // A mute is kept with its take, so it needs one, and says what is missing as a refusal.
  await expect(updateItem(root, projectId, { item_ids: [gone], mute: true })).rejects.toMatchObject({
    status: 400,
    message: expect.stringContaining("has no take"),
  });
});

test("the plan reports narration that plays on past the end of its scene", async () => {
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ shot: ids.a }, { shot: ids.b }, { title: "The End", duration_s: 2 }],
      cues: [
        { id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 0 },
        // The 0.8 s line starts 0.4 s before the scene ends at 4 s, so half of it plays over the closing card.
        { id: ids.stray, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 3.6 },
      ],
    }),
  );
  const plan = await planCut(root);
  expect(plan.narration_past_scene).toEqual([
    { cue_id: ids.stray, scene_id: expect.any(String), overrun_s: 0.4, message: expect.stringContaining("over The End") },
  ]);
});

test("narration that starts in a dissolve between scenes belongs to the scene coming in", async () => {
  // Shot b opens a second scene, dissolving in over the last 0.5 s of shot a: scene 2 starts at 1.5 s.
  await mkdir(join(root, "scenes", "02-next", "shots"), { recursive: true });
  await writeFile(join(root, "scenes", "02-next", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Next" }));
  await rename(join(root, "scenes", "01-intro", "shots", "02-b"), join(root, "scenes", "02-next", "shots", "01-b"));
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ shot: ids.a }, { shot: ids.b, dissolve_s: 0.5 }],
      // Starts at 1.7 s, inside the dissolve, and ends at 2.5 s: past shot a, well inside scene 2.
      cues: [{ id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 1.7 }],
    }),
  );
  expect((await planCut(root)).narration_past_scene).toEqual([]);
});

test("narration that starts into its file is captioned only with the words that play, when they play", async () => {
  await writeFile(
    join(root, "unassigned", "audio", "speech-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date().toISOString(),
      prompt: "天亮了。他走了。",
    }),
  );
  // The 0.8 s recording holds two sentences of equal length; starting 0.4 s in skips the first.
  await cut([{ id: ids.voice, kind: "narration", path: "unassigned/audio/speech-01.wav", start_s: 1, in_s: 0.4 }]);
  const lines = parseSrt(await readFile(join(root, (await exportCutSrt(root)).path), "utf8"));
  expect(lines.map((line) => line.text)).toEqual(["他走了。"]);
  expect(lines[0].start).toBeCloseTo(1, 2);
  expect(lines[0].end).toBeCloseTo(1.4, 2);
});
