import { afterEach, expect, test } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleEdit } from "../src/server/project-fs/edit-assembly";

/*
  Sound that starts or stops mid-waveform clicks. Each take and the cue here
  are a loud, slow tone, so a hard edge shows as one sample-to-sample step far
  larger than the tone ever makes on its own, wherever it falls.
*/
const run = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const ids = { a: crypto.randomUUID(), b: crypto.randomUUID() };
const RATE = 48000;
const TONE = "aevalsrc='0.5*sin(2*PI*50*t)':s=48000:c=stereo";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "valryn-edges-"));
  roots.push(root);
  const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Edges",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "scenes", "01-intro"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  for (const [folder, id] of [
    ["01-a", ids.a],
    ["02-b", ids.b],
  ] as const) {
    await mkdir(join(shot(folder), "takes"), { recursive: true });
    await writeFile(join(shot(folder), "shot.json"), JSON.stringify({ id, duration_s: 2 }));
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
      TONE,
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      join(shot(folder), "takes", "take-01.mp4"),
    ]);
  }
  await mkdir(join(root, "cut", "audio"), { recursive: true });
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", TONE, "-t", "2", join(root, "cut", "audio", "speech-01.wav")]);
  return root;
}

async function samples(file: string) {
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", String(RATE), "-f", "f32le", "-"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  const bytes = stdout as unknown as Buffer;
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
}

/** The largest step between neighbouring samples from `from` to `to` seconds. */
function largestStep(sound: Float32Array, from: number, to: number) {
  let largest = 0;
  for (let i = Math.round(from * RATE) + 1; i < Math.min(sound.length, Math.round(to * RATE)); i++)
    largest = Math.max(largest, Math.abs(sound[i] - sound[i - 1]));
  return largest;
}

/** The quietest 5 ms window's peak from `from` to `to` seconds: near zero where the sound dips. */
function quietestPeak(sound: Float32Array, from: number, to: number) {
  let quietest = Infinity;
  for (let start = Math.round(from * RATE); start + 240 <= Math.round(to * RATE); start += 48) {
    let peak = 0;
    for (let i = start; i < start + 240; i++) peak = Math.max(peak, Math.abs(sound[i]));
    quietest = Math.min(quietest, peak);
  }
  return quietest;
}

test("takes and cues rise and fall at every hard edge, and a split take plays on unbroken", async () => {
  const root = await fixture();
  // A 50 Hz tone at 0.5 steps at most about 0.003 between samples; every edge here falls on a crest, where a hard one steps 0.5.
  const result = await assembleEdit(root, {
    edit: [
      { shot: ids.a, in_s: 0.305, out_s: 1.305 }, // Ends mid-waveform, cut hard to a take that starts mid-waveform.
      { shot: ids.b, in_s: 0.265, out_s: 1.265, freeze_s: 0.5 }, // Its sound stops before the freeze.
      { shot: ids.a, in_s: 0.25, out_s: 1 }, // Split: the next item plays on from the same sample.
      { shot: ids.a, in_s: 1, out_s: 1.5 },
      { title: "End", duration_s: 1 }, // Silent, under a cue trimmed into the middle of its file.
    ],
    cues: [{ kind: "narration", path: "cut/audio/speech-01.wav", start_s: 3.95, trim_in_s: 0.375, play_s: 0.5 }],
  });
  expect(result.assembled).toBe(true);
  const sound = await samples(join(root, result.path!));
  expect(sound.length / RATE).toBeCloseTo(4.75, 1);
  expect(largestStep(sound, 0, sound.length / RATE)).toBeLessThan(0.03);
  // The split at 3.25 s does not dip; the cut at 1 s does, briefly.
  expect(quietestPeak(sound, 3.2, 3.3)).toBeGreaterThan(0.3);
  expect(quietestPeak(sound, 0.95, 1.05)).toBeLessThan(0.2);
}, 90_000);
