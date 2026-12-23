import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  excerpt_audio against real FFmpeg: a stretch of a song cut into a shot's
  audio/ at the in-point asked for (snapped to the frame), or the stretch of a
  cut cue under the shot's item, landing as the shot's speech. Every file is
  disposable.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { scanProject, currentSpeech, findScannedShot } = await import("../src/server/project-fs/scan");
const { findScannedMedia } = await import("../src/server/project-fs/transcripts");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;
const ids = { first: crypto.randomUUID(), window: crypto.randomUUID(), cue: crypto.randomUUID() };
const shotDir = (folder: string) => join(root, "scenes", "02-lisbon", "shots", folder);

async function ui(op: string, input: object) {
  const reply = await projectOp(projectId, op, input);
  return { status: reply.status, body: reply.ok ? reply.result : { error: reply.error?.message } };
}

/** The loudest level, in dB, over a stretch of a file. */
async function peak(file: string, from: number, seconds: number) {
  const { stderr } = await run("ffmpeg", [
    "-v",
    "info",
    "-ss",
    String(from),
    "-t",
    String(seconds),
    "-i",
    file,
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  return Number(/max_volume: (-?[\d.]+) dB/.exec(stderr)![1]);
}

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-excerpt-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Last Tram",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "scenes", "02-lisbon"), { recursive: true });
  await writeFile(join(root, "scenes", "02-lisbon", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Lisbon" }));
  for (const [folder, id] of [
    ["03-street", ids.first],
    ["04-the-window", ids.window],
  ] as const) {
    await mkdir(join(shotDir(folder), "takes"), { recursive: true });
    await writeFile(join(shotDir(folder), "shot.json"), JSON.stringify({ id, duration_s: 2 }));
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
      "anullsrc=r=48000:cl=stereo",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      join(shotDir(folder), "takes", "take-01.mp4"),
    ]);
  }
  // A "vocal": silence for 3 s, then a tone for 3 s, at 44.1 kHz so the excerpt's 48 kHz is its own.
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=44100:cl=mono",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=44100",
    "-filter_complex",
    "[0]atrim=0:3[a];[1]atrim=0:3[b];[a][b]concat=n=2:v=0:a=1",
    join(root, "cut", "audio", "clean-01.wav"),
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

test("a stretch of a song lands in the shot's audio/ at the in-point, snapped to the frame, as its current speech", async () => {
  const { status, body } = await ui("excerpt_audio", {
    shot: "04-the-window",
    source: "cut/audio/clean-01.wav",
    in_s: 2.51,
    duration_s: 1.5,
  });
  expect(status).toBe(200);
  expect(body).toMatchObject({
    path: "scenes/02-lisbon/shots/04-the-window/audio/speech-01.wav",
    source: "cut/audio/clean-01.wav",
    in_s: 2.5,
    out_s: 4,
    current_speech: true,
    estimate_usd: 0,
  });
  expect(body.duration_s).toBeCloseTo(1.5, 2);
  const file = join(root, ...body.path.split("/"));
  // The silence before the tone starts the clip, and the tone fills the rest: the in-point is the one asked for.
  expect(await peak(file, 0, 0.45)).toBeLessThan(-60);
  expect(await peak(file, 0.55, 0.9)).toBeGreaterThan(-25);
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "stream=sample_rate,codec_name", "-of", "csv=p=0", file]);
  expect(stdout.trim()).toBe("pcm_s16le,48000");

  const sidecar = JSON.parse(await readFile(file.replace(/\.wav$/, ".json"), "utf8"));
  expect(sidecar).toMatchObject({
    role: "speech",
    prompt_mode: "excerpt",
    parent: "cut/audio/clean-01.wav",
    provider: "local",
    settings: { in_s: 2.5, out_s: 4, sample_rate: 48000 },
    cost: { usd: 0, basis: "measured" },
  });
  const scan = await scanProject(root);
  expect(currentSpeech(findScannedShot(scan, ids.window)!.shot)?.path).toBe(body.path);
  // transcribe finds it by the id the op returns, as it does a generated line.
  expect(findScannedMedia(scan, body.media_id)?.path).toBe(body.path);
  expect(await readFile(join(root, "cut", "audio", "clean-01.wav"))).toBeTruthy();
});

test("with a cue, the stretch is the cue's file under the shot's item on the film", async () => {
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({ cues: [{ id: ids.cue, kind: "music", path: "cut/audio/clean-01.wav", start_s: 0, in_s: 1 }] }),
  );
  // The window is the second item, on the film from 2 s to 4 s, so it plays the cue's file from 3 s to 5 s.
  const { body } = await ui("excerpt_audio", { shot: ids.window, cue: ids.cue });
  expect(body).toMatchObject({ in_s: 3, out_s: 5, source: "cut/audio/clean-01.wav", from_cut: { cue: ids.cue, film_s: 2 } });
  expect(await peak(join(root, ...body.path.split("/")), 0.05, 1.9)).toBeGreaterThan(-25);
});

test("a favorite speech keeps the shot, and the result says to name the excerpt as guide_speech", async () => {
  await mkdir(join(shotDir("04-the-window"), "audio"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=200",
    "-t",
    "1",
    join(shotDir("04-the-window"), "audio", "speech-01.wav"),
  ]);
  await writeFile(
    join(shotDir("04-the-window"), "audio", "speech-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: new Date(Date.now() + 60_000).toISOString(),
      favorite: true,
    }),
  );
  const { body } = await ui("excerpt_audio", { shot: ids.window, source: "cut/audio/clean-01.wav", in_s: 3, out_s: 4 });
  expect(body).toMatchObject({ path: "scenes/02-lisbon/shots/04-the-window/audio/speech-02.wav", current_speech: false });
  expect(body.note).toContain(`guide_speech: "${body.media_id}"`);
});

test("refuses a stretch past the source's end, an item outside its cue, and mixed inputs, making nothing", async () => {
  expect((await ui("excerpt_audio", { shot: ids.window, source: "cut/audio/clean-01.wav", in_s: 5, out_s: 7 })).body.error).toContain(
    "ends at 7 s",
  );
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({ cues: [{ id: ids.cue, kind: "music", path: "cut/audio/clean-01.wav", start_s: 2.5 }] }),
  );
  expect((await ui("excerpt_audio", { shot: ids.window, cue: ids.cue, in_s: 1 })).body.error).toContain("not source, in_s");
  expect((await ui("excerpt_audio", { shot: ids.first, cue: ids.cue })).body.error).toContain("outside the cue");
  expect((await ui("excerpt_audio", { shot: ids.window, source: "cut/audio/clean-01.wav", in_s: 1 })).body.error).toContain(
    "one of out_s or duration_s",
  );
  expect((await scanProject(root)).scenes[0].shots.flatMap((shot) => shot.media).filter((item) => item.kind === "audio")).toEqual([]);
});
