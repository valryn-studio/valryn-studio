import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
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
const { ClickFinder, findClicks } = await import("../src/server/media/clicks");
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
