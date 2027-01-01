import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { exportCutSrt } = await import("../src/server/project-fs/cut");
const { separateAudio } = await import("../src/server/project-fs/cut-picture");
const { parseSrt } = await import("../src/server/project-fs/media-helpers");

const run = promisify(execFile);
let root: string;
let projectId: string;
const shotId = crypto.randomUUID();

async function makeVideo(rel: string, durationS: number) {
  const full = join(root, ...rel.split("/"));
  await mkdir(join(full, ".."), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=black:s=160x90:r=24:d=${durationS}`,
    "-f",
    "lavfi",
    "-i",
    `anullsrc=r=48000:cl=stereo:d=${durationS}`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    full,
  ]);
}

async function makeAudio(rel: string, durationS: number) {
  const full = join(root, ...rel.split("/"));
  await mkdir(join(full, ".."), { recursive: true });
  await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `anullsrc=r=48000:cl=stereo:d=${durationS}`, "-c:a", "pcm_s16le", full]);
}

async function writeSidecar(rel: string, extra: Record<string, unknown>) {
  await writeFile(
    join(root, ...rel.replace(/\.[^.]+$/, ".json").split("/")),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: rel.endsWith(".mp4") ? "video" : "audio",
      role: rel.endsWith(".mp4") ? "take" : "speech",
      origin: "valryn",
      created_at: "2026-01-01T00:00:00.000Z",
      ...extra,
    }),
  );
}

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-srt-a4-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Srt Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  const shotDir = join(root, "scenes", "01-intro", "shots", "01-a");
  await mkdir(join(shotDir, "takes"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(
    join(shotDir, "shot.json"),
    JSON.stringify({
      id: shotId,
      duration_s: 6,
      dialogue: [{ speaker: "Alice", language: "English", text: "One two three four five six" }],
    }),
  );
  await makeVideo("scenes/01-intro/shots/01-a/takes/take-01.mp4", 6);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

test("split take with word times puts only the words heard in each item range (English, retimed)", async () => {
  await writeSidecar("scenes/01-intro/shots/01-a/takes/take-01.mp4", {
    transcript: {
      language: "en",
      has_speech: true,
      text: "One two three four five six",
      words_on_file_clock: true,
      provider: "local",
      model: "whisper",
      created_at: "2026-01-01T00:00:00.000Z",
      segments: [
        {
          start_s: 0.2,
          end_s: 5.8,
          text: "One two three four five six",
          words: [
            { start_s: 0.2, end_s: 0.8, word: "One" },
            { start_s: 1.0, end_s: 1.8, word: "two" },
            { start_s: 2.1, end_s: 2.8, word: "three" },
            { start_s: 3.1, end_s: 3.8, word: "four" },
            { start_s: 4.1, end_s: 4.8, word: "five" },
            { start_s: 5.1, end_s: 5.8, word: "six" },
          ],
        },
      ],
    },
  });
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: crypto.randomUUID(), shot: shotId, in_s: 0, out_s: 2 },
        { id: crypto.randomUUID(), shot: shotId, in_s: 2, out_s: 4, speed: 2 },
        { id: crypto.randomUUID(), shot: shotId, in_s: 4, out_s: 6 },
      ],
    }),
  );
  const made = await exportCutSrt(root);
  const lines = parseSrt(await readFile(join(root, made.path), "utf8"));
  expect(lines.map((l) => l.text)).toEqual(["One two", "three four", "five six"]);
  // Middle item is 2x speed (duration 1s, film 2s..3s): "three four" falls inside [2, 3].
  expect(lines[1].start).toBeGreaterThanOrEqual(2);
  expect(lines[1].end).toBeLessThanOrEqual(3);
}, 30_000);

test("split take without word times never repeats the full line on every part (English & Chinese)", async () => {
  await writeFile(
    join(root, "scenes", "01-intro", "shots", "01-a", "shot.json"),
    JSON.stringify({
      id: shotId,
      duration_s: 6,
      dialogue: [{ speaker: "Alice", language: "Chinese", text: "今天天气真好我们去散步吧" }],
    }),
  );
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: crypto.randomUUID(), shot: shotId, in_s: 0, out_s: 3 },
        { id: crypto.randomUUID(), shot: shotId, in_s: 3, out_s: 6 },
      ],
    }),
  );
  const made = await exportCutSrt(root);
  const lines = parseSrt(await readFile(join(root, made.path), "utf8"));
  expect(lines.length).toBe(2);
  // Neither half repeats the full 12-character line, and together they reconstruct it without duplication.
  expect(lines[0].text).not.toBe("今天天气真好我们去散步吧");
  expect(lines[1].text).not.toBe("今天天气真好我们去散步吧");
  expect(lines.map((l) => l.text).join("")).toBe("今天天气真好我们去散步吧");
}, 30_000);

test("dialogue cues without language are exported from cue.text or transcript, trimmed cleanly, and unknown ones are listed", async () => {
  // Shot has no written dialogue; audio comes from dialogue cues.
  await writeFile(join(root, "scenes", "01-intro", "shots", "01-a", "shot.json"), JSON.stringify({ id: shotId, duration_s: 6 }));
  await makeAudio("cut/audio/clip-transcript.wav", 6);
  await writeSidecar("cut/audio/clip-transcript.wav", {
    origin: "imported",
    transcript: {
      language: "en",
      has_speech: true,
      text: "Alpha beta gamma delta",
      words_on_file_clock: true,
      provider: "local",
      model: "whisper",
      created_at: "2026-01-01T00:00:00.000Z",
      segments: [
        {
          start_s: 0.5,
          end_s: 5.5,
          text: "Alpha beta gamma delta",
          words: [
            { start_s: 0.5, end_s: 1.5, word: "Alpha" },
            { start_s: 1.8, end_s: 2.8, word: "beta" },
            { start_s: 3.2, end_s: 4.2, word: "gamma" },
            { start_s: 4.5, end_s: 5.5, word: "delta" },
          ],
        },
      ],
    },
  });
  await makeAudio("cut/audio/clip-text.wav", 2);
  await makeAudio("cut/audio/clip-unknown.wav", 2);

  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ id: crypto.randomUUID(), shot: shotId, in_s: 0, out_s: 6 }],
      cues: [
        // Trimmed imported dialogue cue (plays 3.0..6.0 of clip-transcript -> only "gamma delta")
        { id: crypto.randomUUID(), kind: "dialogue", path: "cut/audio/clip-transcript.wav", start_s: 0, in_s: 3, duration_s: 3 },
        // Dialogue cue with explicit text, no language
        {
          id: crypto.randomUUID(),
          kind: "dialogue",
          path: "cut/audio/clip-text.wav",
          start_s: 3.2,
          duration_s: 1.5,
          text: "Direct cue text",
        },
        // Dialogue cue with no text and no transcript
        { id: crypto.randomUUID(), kind: "dialogue", path: "cut/audio/clip-unknown.wav", start_s: 5, duration_s: 1 },
      ],
    }),
  );
  const made = await exportCutSrt(root);
  const lines = parseSrt(await readFile(join(root, made.path), "utf8"));
  expect(lines.map((l) => l.text)).toEqual(["gamma delta", "Direct cue text"]);
  expect(made.dialogue_without_text).toEqual(["cut/audio/clip-unknown.wav"]);
}, 30_000);

test("separate_audio muted take plus dialogue cue without language emits the line once, not twice", async () => {
  await makeAudio("cut/audio/separated.wav", 6);
  await writeSidecar("cut/audio/separated.wav", {
    prompt: "One two three four five six",
  });
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ id: crypto.randomUUID(), shot: shotId, in_s: 0, out_s: 6, mute: true }],
      cues: [{ id: crypto.randomUUID(), kind: "dialogue", path: "cut/audio/separated.wav", start_s: 0, duration_s: 6 }],
    }),
  );
  const made = await exportCutSrt(root);
  const lines = parseSrt(await readFile(join(root, made.path), "utf8"));
  expect(lines.map((l) => l.text)).toEqual(["One two three four five six"]);
}, 30_000);

test("multiple languages still export each language version independently", async () => {
  await makeAudio("cut/audio/en.wav", 3);
  await makeAudio("cut/audio/zh.wav", 3);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      language: "en",
      versions: [{ language: "zh" }],
      edit: [{ id: crypto.randomUUID(), shot: shotId, in_s: 0, out_s: 3, mute: true }],
      cues: [
        {
          id: crypto.randomUUID(),
          kind: "dialogue",
          language: "en",
          path: "cut/audio/en.wav",
          start_s: 0,
          duration_s: 3,
          text: "Hello world",
        },
        {
          id: crypto.randomUUID(),
          kind: "dialogue",
          language: "zh",
          path: "cut/audio/zh.wav",
          start_s: 0,
          duration_s: 3,
          text: "你好世界",
        },
      ],
    }),
  );
  const en = await exportCutSrt(root, { language: "en" });
  const zh = await exportCutSrt(root, { language: "zh" });
  expect(parseSrt(await readFile(join(root, en.path), "utf8")).map((l) => l.text)).toEqual(["Hello world"]);
  expect(parseSrt(await readFile(join(root, zh.path), "utf8")).map((l) => l.text)).toEqual(["你好世界"]);
}, 30_000);

test("real separateAudio exports shot dialogue once without a transcript, with a transcript, and after a split", async () => {
  const item1 = crypto.randomUUID();
  const item2 = crypto.randomUUID();
  // Case 1: single item, NO transcript on the take.
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: item1, shot: shotId, in_s: 0, out_s: 6 }] }));
  await separateAudio(root, projectId, { item_ids: [item1] });
  const noTranscript = await exportCutSrt(root);
  expect(parseSrt(await readFile(join(root, noTranscript.path), "utf8")).map((l) => l.text)).toEqual(["One two three four five six"]);
  expect(noTranscript.dialogue_without_text).toEqual([]);

  // Case 2: split take (two items) + real separateAudio, WITH word-timed transcript on the take.
  await writeSidecar("scenes/01-intro/shots/01-a/takes/take-01.mp4", {
    transcript: {
      language: "en",
      has_speech: true,
      text: "One two three four five six",
      words_on_file_clock: true,
      provider: "local",
      model: "whisper",
      created_at: "2026-01-01T00:00:00.000Z",
      segments: [
        {
          start_s: 0.2,
          end_s: 5.8,
          text: "One two three four five six",
          words: [
            { start_s: 0.2, end_s: 0.8, word: "One" },
            { start_s: 1.0, end_s: 1.8, word: "two" },
            { start_s: 2.1, end_s: 2.8, word: "three" },
            { start_s: 3.1, end_s: 3.8, word: "four" },
            { start_s: 4.1, end_s: 4.8, word: "five" },
            { start_s: 5.1, end_s: 5.8, word: "six" },
          ],
        },
      ],
    },
  });
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: item1, shot: shotId, in_s: 0, out_s: 3 },
        { id: item2, shot: shotId, in_s: 3, out_s: 6 },
      ],
    }),
  );
  await separateAudio(root, projectId, { item_ids: [item1, item2] });
  const splitSeparated = await exportCutSrt(root);
  expect(parseSrt(await readFile(join(root, splitSeparated.path), "utf8")).map((l) => l.text)).toEqual(["One two three", "four five six"]);
}, 30_000);

test("single trimmed take with a segment-only transcript (no word times) slices to the part in range", async () => {
  await writeSidecar("scenes/01-intro/shots/01-a/takes/take-01.mp4", {
    transcript: {
      language: "en",
      has_speech: true,
      text: "One two three four five six",
      provider: "local",
      model: "whisper",
      created_at: "2026-01-01T00:00:00.000Z",
      segments: [{ start_s: 0.0, end_s: 6.0, text: "One two three four five six" }],
    },
  });
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: crypto.randomUUID(), shot: shotId, in_s: 4, out_s: 6 }] }));
  const made = await exportCutSrt(root);
  const lines = parseSrt(await readFile(join(root, made.path), "utf8"));
  expect(lines.map((l) => l.text)).toEqual(["five six"]);
}, 30_000);

test("without a transcript, separate_audio keeps a trimmed take's line whole, as the picture item had it, and divides a split take's", async () => {
  const items = [crypto.randomUUID(), crypto.randomUUID()];
  const cut = (parts: number[][]) =>
    writeFile(
      join(root, "cut.json"),
      JSON.stringify({ edit: parts.map(([in_s, out_s], index) => ({ id: items[index], shot: shotId, in_s, out_s })) }),
    );
  const texts = async () => parseSrt(await readFile(join(root, (await exportCutSrt(root)).path), "utf8")).map((line) => line.text);

  await cut([[1, 6]]);
  const before = await texts();
  expect(before).toEqual(["One two three four five six"]);
  await separateAudio(root, projectId, { item_ids: [items[0]] });
  expect(await texts()).toEqual(before);

  // One part separated and the other not: the take is still split.
  await cut([
    [0, 3],
    [3, 6],
  ]);
  await separateAudio(root, projectId, { item_ids: [items[1]] });
  expect(await texts()).toEqual(["One two three", "four five six"]);
}, 30_000);
