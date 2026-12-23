import { afterEach, beforeEach, expect, test } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { laneSounds } from "../src/server/project-fs/assembly/mix";
import { type SoundCue } from "../src/server/project-fs/assembly/types";

/*
  A cut's cues are placed on as few full-length lanes as they fit: cues of one
  kind and ducking that do not overlap share one, each padded only to where
  the next starts. A 12-minute film of 184 cues, each padded to the film's
  length, took its mix 163 s. Sharing a lane must not move or change a cue.
*/
const run = promisify(execFile);
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "valryn-lanes-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Cue = SoundCue & { duck: boolean };
const narration = (start_s: number, play_s: number, extra: Partial<Cue> = {}): Cue => ({
  kind: "narration",
  path: "tone.wav",
  start_s,
  play_s,
  duck: false,
  ...extra,
});

test("cues that do not overlap share a lane; an overlapping cue, or another kind or ducking, has its own", () => {
  const { lanes } = laneSounds(
    [
      narration(0, 1),
      narration(1.5, 1),
      narration(2, 1),
      { kind: "music", path: "bed.wav", start_s: 0, play_s: 3, duck: true },
      { kind: "music", path: "sting.wav", start_s: 0.5, play_s: 0.5, duck: false },
    ],
    1,
    4,
  );
  expect(lanes.map((lane) => `${lane.kind}${lane.duck ? "/ducked" : ""}`).sort()).toEqual([
    "music",
    "music/ducked",
    "narration",
    "narration",
  ]);
});

/** The sum of the lanes `laneSounds` builds for these cues, as 32-bit float samples. */
async function mix(tone: string, groups: Cue[][], total: number): Promise<Float32Array> {
  const inputs: string[] = [];
  const filters: string[] = [];
  const labels: string[] = [];
  for (const [at, group] of groups.entries()) {
    const first = inputs.length / 2;
    for (const _cue of group) inputs.push("-i", tone);
    const built = laneSounds(group, first, total);
    // Each group's labels made distinct, so several groups share one graph.
    filters.push(...built.filters.map((filter) => filter.replace(/\[(c\d+_\d+|s\d+)\]/g, `[g${at}$1]`)));
    labels.push(...built.lanes.map((lane) => `g${at}${lane.label}`));
  }
  filters.push(`${labels.map((label) => `[${label}]`).join("")}amix=inputs=${labels.length}:normalize=0:duration=first[out]`);
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", ...inputs, "-filter_complex", filters.join(";"), "-map", "[out]", "-ac", "1", "-f", "f32le", "-"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  const bytes = stdout as unknown as Buffer;
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
}

test("cues sharing a lane sound exactly as each placed on its own", async () => {
  const tone = join(dir, "tone.wav");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "3", "-ac", "1", tone]);
  const cues = [
    narration(0.25, 0.5, { gain_db: -3 }),
    narration(0.7505, 0.6, { trim_in_s: 0.3, fade_in_s: 0.1 }),
    narration(1.4, 0.4, { fade_out_s: 0.2 }),
    narration(1.6, 0.8, { gain_db: 2 }),
  ];
  const total = 3;
  const shared = await mix(tone, [cues], total);
  const alone = await mix(
    tone,
    cues.map((cue) => [cue]),
    total,
  );
  expect(laneSounds(cues, 0, total).lanes).toHaveLength(2);
  expect(shared.length).toBe(total * 48000);
  expect(alone.length).toBe(shared.length);
  let worst = 0;
  for (let index = 0; index < shared.length; index++) worst = Math.max(worst, Math.abs(shared[index] - alone[index]));
  expect(worst).toBeLessThan(1e-6);
  // Each cue starts on its own millisecond: silence in the millisecond between the first and the second, sound right after.
  const start = Math.round(0.7505 * 1000) * 48;
  expect(Math.max(...shared.subarray(start - 40, start).map(Math.abs))).toBe(0);
  expect(Math.max(...shared.subarray(start, start + 4800).map(Math.abs))).toBeGreaterThan(0.01);
}, 60_000);

test("a cue with no samples left at its place, before another on its lane, is silence and the next still sounds", async () => {
  const tone = join(dir, "tone.wav");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "1", "-ac", "1", tone]);
  // Cut to past the last sample, as the tail of an MP3 that gives its length 50 ms too long.
  const heard = await mix(tone, [[narration(0, 0.006, { trim_in_s: 1.02 }), narration(0.5, 0.5)]], 2);
  expect(heard.length).toBe(2 * 48000);
  expect(Math.max(...heard.subarray(0, 24000).map(Math.abs))).toBe(0);
  expect(Math.max(...heard.subarray(24000, 48000).map(Math.abs))).toBeGreaterThan(0.01);
}, 60_000);
