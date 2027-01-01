import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Clicks are found in real files, across stream chunks and through the AAC of
  an export, and nothing else is called one: loud tones, noise bursts with
  hard onsets and hits are sound, not clicks.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { ClickFinder, findClicks, repeatedClicks } = await import("../src/server/media/clicks");
const { checkSpeechJoins, joinsInLine } = await import("../src/server/media/speech-joins");
const { projectOp } = await import("./helpers/api");
const run = promisify(execFile);
const RATE = 48_000;

const sound = (seconds: number, at: (time: number, index: number) => number) => {
  const out = new Float32Array(Math.round(seconds * RATE) * 2);
  for (let index = 0; index < out.length / 2; index++) out[index * 2] = out[index * 2 + 1] = at(index / RATE, index);
  return out;
};
const clicksIn = (samples: Float32Array, chunk = samples.length) => {
  const finder = new ClickFinder();
  for (let from = 0; from < samples.length; from += chunk) finder.push(samples.subarray(from, from + chunk));
  return finder.finish().map((click) => Math.round(click.at_s * 1000) / 1000);
};
const tone = (time: number, hz = 220) => 0.5 * Math.sin(2 * Math.PI * hz * time);
let seed = 1;
const noise = () => {
  seed = (seed * 16807) % 2147483647;
  return (seed / 2147483647) * 2 - 1;
};

test("a jump mid-wave is a click, wherever the stream is cut into chunks", () => {
  const spliced = sound(3, (time) => tone(time < 1.5 ? time : time + 0.0011));
  expect(clicksIn(spliced)).toEqual([1.5]);
  for (const chunk of [2048, 7000, 96_000]) expect(clicksIn(spliced, chunk)).toEqual([1.5]);
  // A file that starts and one that stops off zero.
  expect(clicksIn(sound(2, (time) => (time >= 0.5 && time < 1 ? 0.3 : 0)))).toEqual([0.5, 1]);
}, 60_000);

test("loud sound is not a click: tones, hard-edged noise bursts and decaying hits", () => {
  seed = 7;
  expect(clicksIn(sound(2, (time) => tone(time) + 0.3 * Math.sin(2 * Math.PI * 3000 * time)))).toEqual([]);
  expect(clicksIn(sound(2, (time) => (time > 0.5 && time < 0.9 ? 0.6 * noise() : 0)))).toEqual([]);
  expect(clicksIn(sound(2, (time) => (time > 0.5 ? 0.8 * noise() * Math.exp(-(time - 0.5) * 25) : 0)))).toEqual([]);
}, 60_000);

test("a place many files click at is told from clicks that fall anywhere", () => {
  seed = 11;
  const at = (at_s: number, stands_out = 3) => ({ at_s, jump: 0.05, stands_out });
  // Forty voices of 10 s with a click a second each, anywhere.
  const voices = Array.from({ length: 40 }, (_, index) => ({
    path: `vo-${index}.flac`,
    duration_s: 10,
    clicks: Array.from({ length: 10 }, () => at(((noise() + 1) / 2) * 10)),
  }));
  expect(repeatedClicks(voices)).toEqual([]);
  // Eight of them also joined badly within 6 ms of 4.65 s, one so faintly it stands out no more than a voice does.
  const joined = voices.map((file, index) =>
    index < 8 ? { ...file, clicks: [...file.clicks, at(4.648 + index * 0.0008, index === 7 ? 1.2 : 3)] } : file,
  );
  const [place, ...others] = repeatedClicks(joined);
  expect(others).toEqual([]);
  expect(place.at_in_file_s).toBeCloseTo(4.65, 2);
  expect(place.files.map((file) => file.path)).toEqual(expect.arrayContaining(Array.from({ length: 8 }, (_, index) => `vo-${index}.flac`)));
  expect(place.expected_files).toBeLessThan(1);
});

test("a finished line is tested where its decoder joined chunks, found from the voice sample's length", () => {
  // 300 codes of 80 ms less the sample's own, rounded up: the sample is decoded before the line.
  expect(joinsInLine(19.36 * 24_000, 10 * 24_000).joins).toEqual([4.64]);
  expect(joinsInLine(19.3 * 24_000, 10 * 24_000).joins).toEqual([4.64]);
  expect(joinsInLine(19.36 * 24_000, 30 * 24_000).joins).toEqual([4.64, 28.64]);
  expect(joinsInLine(19.36 * 24_000, 4.6 * 24_000).joins).toEqual([]);
  expect(joinsInLine(28.6 * 24_000, 20 * 24_000).joins).toEqual([19.36]);
  expect(joinsInLine(0, 19 * 24_000).joins).toEqual([]);
  // A line of 360 codes with the sample, one of them read as padding: 225931 samples, its join 54 ms on.
  expect(joinsInLine(19.36 * 24_000, 225_931).joins[0]).toBeCloseTo(4.694, 3);
  // As RunningHub's unpatched node leaves a line: 555 samples lost in each of two chunks, the sample cut off at its own length.
  expect(joinsInLine(19.36 * 24_000, 227_370).joins[0]).toBeCloseTo(4.617, 3);
  // And as Local's did, cutting in proportion: a real line's own length.
  expect(joinsInLine(19.36 * 24_000, 176_335).joins[0]).toBeCloseTo(4.65, 3);
});

let root: string;
let projectId: string;
beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-sound-"));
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
  const takes = join(root, "scenes", "01-intro", "shots", "01-a", "takes");
  await mkdir(takes, { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(
    join(root, "scenes", "01-intro", "shots", "01-a", "shot.json"),
    JSON.stringify({ id: crypto.randomUUID(), duration_s: 4, description: "a" }),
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
    "anullsrc=r=48000:cl=stereo",
    "-t",
    "4",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    join(takes, "take-01.mp4"),
  ]);
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await mkdir(join(root, "exports"), { recursive: true });
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
}, 60_000);
afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
}, 60_000);

async function wav(file: string, samples: Float32Array) {
  const raw = join(root, "raw.f32");
  await writeFile(raw, Buffer.from(samples.buffer));
  await run("ffmpeg", ["-v", "error", "-y", "-f", "f32le", "-ar", String(RATE), "-ac", "2", "-i", raw, file]);
}

test("check_sound names the cue a click in an export falls on, unmuted sound under narration, and freezes", async () => {
  const voice = join(root, "cut", "audio", "vo.wav");
  await wav(
    voice,
    sound(2, (time) => tone(time < 1 ? time : time + 0.0011)),
  );
  expect((await findClicks(voice)).map((click) => Math.round(click.at_s * 100) / 100)).toEqual([0, 1, 2].filter((at) => at === 1));
  const refused = await projectOp(projectId, "check_sound", {});
  expect(refused.status).toBe(404);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({ cues: [{ id: crypto.randomUUID(), kind: "narration", path: "cut/audio/vo.wav", start_s: 1.5 }] }),
  );
  const item = (await projectOp(projectId, "get_cut", {})).result.timeline.items[0].item_id;
  await projectOp(projectId, "update_item", { item_id: item, freeze_s: 0.5 });
  // The film's mix as an export carries it, AAC in an MP4, the voice at 1.5 s.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=24",
    "-i",
    voice,
    "-t",
    "4.5",
    "-filter_complex",
    "[1:a]adelay=1500:all=1,apad[a]",
    "-map",
    "0:v",
    "-map",
    "[a]",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "256k",
    join(root, "exports", "film.mp4"),
  ]);
  const checked = (await projectOp(projectId, "check_sound", {})).result;
  expect(checked).toMatchObject({
    export: "exports/film.mp4",
    stale: false,
    sound_under: [{ item_id: item, under: ["narration"] }],
    freezes: [{ item_id: item, at_s: 4, freeze_s: 0.5 }],
    voice_overlaps: [],
    without_music: [],
  });
  // The 4.5 s film (its take and a 0.5 s hold) has no music: one stretch without it, once the shortest listed is shorter.
  expect((await projectOp(projectId, "check_sound", { music_gap_s: 3 })).result.without_music).toEqual([
    { from_s: 0, to_s: 4.5, length_s: 4.5 },
  ]);
  const click = checked.clicks.find((entry: { at_s: number }) => Math.abs(entry.at_s - 2.5) < 0.03);
  expect(click).toMatchObject({ items: [{ item_id: item }], cues: [{ kind: "narration", path: "cut/audio/vo.wav" }] });
  expect(click.cues[0].at_in_file_s).toBeCloseTo(1, 1);
  expect(click.cues[0].edge).toBeUndefined();
}, 60_000);

test("check_sound finds what music hides in a voice's own file, pages through every click and checks one file alone", async () => {
  const audio = join(root, "cut", "audio");
  // A quiet join at 1 s in each voice, mono as speech is made, and nothing in the film's own mix.
  const cues = [];
  for (let index = 0; index < 4; index++) {
    const stereo = join(audio, `stereo-${index}.wav`);
    await wav(
      stereo,
      sound(1.5 + index / 10, (time) => 0.12 * Math.sin(2 * Math.PI * (200 + index * 7) * time) + (time >= 1 ? 0.026 : 0)),
    );
    await run("ffmpeg", ["-v", "error", "-i", stereo, "-af", "pan=mono|c0=c0", join(audio, `vo-${index}.wav`)]);
    cues.push({ id: crypto.randomUUID(), kind: "narration", path: `cut/audio/vo-${index}.wav`, start_s: index * 0.5 });
  }
  await writeFile(join(root, "cut.json"), JSON.stringify({ cues }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-i",
    join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-01.mp4"),
    "-c",
    "copy",
    join(root, "exports", "film.mp4"),
  ]);
  const { result } = await projectOp(projectId, "check_sound", {});
  const joins = result.clicks.filter((click: { cues: Array<{ at_in_file_s: number }> }) =>
    click.cues.some((cue) => Math.abs(cue.at_in_file_s - 1) < 0.002),
  );
  expect(joins.map((click: { at_s: number }) => click.at_s).sort()).toEqual([1, 1.5, 2, 2.5]);
  expect(joins.every((click: { in_mix: boolean }) => click.in_mix === false)).toBe(true);
  expect(result.repeated_in_files).toMatchObject([{ at_in_file_s: 1, files_that_long: 4 }]);
  expect(result.repeated_in_files[0].files).toHaveLength(4);
  expect(result.unread_files).toEqual([]);

  // Page by page is the whole list, once each and in the same order.
  const paged = [];
  for (let offset: number | null = 0; offset !== null;) {
    const page: { clicks: unknown[]; next_offset: number | null } = (await projectOp(projectId, "check_sound", { offset, limit: 3 }))
      .result;
    paged.push(...page.clicks);
    offset = page.next_offset;
  }
  expect(paged).toEqual(result.clicks);
  expect(paged).toHaveLength(result.clicks_found);
  expect((await projectOp(projectId, "check_sound", { min_jump: 0.5 })).result).toMatchObject({
    clicks_found: 0,
    clicks: [],
    next_offset: null,
  });

  const alone = (await projectOp(projectId, "check_sound", { path: "cut/audio/vo-0.wav" })).result;
  expect(alone.clicks[0].at_s).toBe(1);
  expect(alone.clicks[0].jump).toBeGreaterThan(0.02);
  expect((await projectOp(projectId, "check_sound", { path: "cut/audio/none.wav" })).status).toBe(404);
  expect((await projectOp(projectId, "check_sound", { path: "cut/audio/vo-0.wav", export: "exports/film.mp4" })).status).toBe(400);
}, 60_000);

test("check_sound checks the cleaned file a cue plays, not the one it leaves unused", async () => {
  const audio = join(root, "cut", "audio");
  const tone = (time: number) => 0.12 * Math.sin(2 * Math.PI * 200 * time);
  await wav(
    join(audio, "vo-1.wav"),
    sound(2, (time) => tone(time) + (time >= 0.5 ? 0.1 : 0)),
  );
  await wav(
    join(audio, "clean-01.wav"),
    sound(2, (time) => tone(time) + (time >= 1 ? 0.1 : 0)),
  );
  const about = { id: crypto.randomUUID(), kind: "audio", role: "clean", created_at: "2026-10-24T05:57:52.997Z", origin: "valryn" };
  await writeFile(join(audio, "clean-01.json"), JSON.stringify({ ...about, parent: "cut/audio/vo-1.wav" }));
  const cue = { id: crypto.randomUUID(), kind: "narration", path: "cut/audio/vo-1.wav", start_s: 0, voice: "clean" };
  await writeFile(join(root, "cut.json"), JSON.stringify({ cues: [cue] }));
  const film = join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-01.mp4");
  await copyFile(film, join(root, "exports", "film.mp4"));
  const { clicks } = (await projectOp(projectId, "check_sound", {})).result;
  const voice = clicks.filter((click: { in_mix: boolean }) => !click.in_mix);
  expect(voice.map((click: { at_s: number }) => click.at_s)).toEqual([1]);
  expect(voice[0].cues).toMatchObject([{ path: "cut/audio/vo-1.wav", plays: "cut/audio/clean-01.wav" }]);
}, 60_000);

test("a join's break is found beside a voice pulse that stands out more", async () => {
  // No voice sample, so the first join is at 24 s; a sharper jump follows 30 ms later.
  const file = join(root, "line.wav");
  await wav(
    file,
    sound(25, (time) => 0.1 * Math.sin(2 * Math.PI * 200 * time) + (time >= 24 ? 0.05 : 0) + (time >= 24.03 ? 0.2 : 0)),
  );
  expect(await checkSpeechJoins(file, null)).toMatchObject([{ at_s: 24, broken: true }]);
}, 60_000);
