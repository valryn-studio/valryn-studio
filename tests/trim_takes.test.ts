import { afterAll, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { trimToSeconds } from "../src/server/media/trim";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-trim-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const duration = (file: string) =>
  Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).toString());

/** A take as H3 delivers it: 124 frames at 24 fps (5.17 s) with sound. */
function take(name: string, seconds: number): string {
  const file = path.join(dir, name);
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc=size=64x64:rate=24:duration=${seconds}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:duration=${seconds}`,
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    "-shortest",
    file,
  ]);
  return file;
}

it("cuts a take on the model's frame grid back to the whole seconds its shot asked for, keeping its sound", async () => {
  const file = take("grid.mp4", 124 / 24);
  expect(await trimToSeconds(file, 5)).toBe(5);
  expect(duration(file)).toBeCloseTo(5, 1);
  const streams = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", file]).toString();
  expect(streams).toContain("audio");
});

it("leaves a take already the asked length, a shorter one, and a non-MP4 alone", async () => {
  const exact = take("exact.mp4", 3);
  const before = fs.statSync(exact).mtimeMs;
  expect(await trimToSeconds(exact, 3)).toBeCloseTo(3, 1);
  expect(await trimToSeconds(exact, 4)).toBeCloseTo(3, 1);
  expect(fs.statSync(exact).mtimeMs).toBe(before);
  // Unreadable bytes are not a take to cut.
  fs.writeFileSync(path.join(dir, "fake.mp4"), "not a video");
  expect(await trimToSeconds(path.join(dir, "fake.mp4"), 5)).toBeNull();
});
