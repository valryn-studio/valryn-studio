import { it, expect } from "vitest";
import fs from "fs/promises";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import os from "os";
import { assembleVideo } from "../src/server/media/assemble-video";
const run = promisify(execFile);

it("retains both clips when codecs, sizes, rates and audio presence differ", async () => {
  // A disposable OS temp dir: assembly takes plain paths, so nothing touches data/.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "valryn-assembly-"));
  const a = path.join(dir, "a.mp4"),
    b = path.join(dir, "b.webm"),
    output = path.join(dir, "out.mp4");
  try {
    await run("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=160x120:r=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=32000",
      "-t",
      "0.5",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      a,
    ]);
    await run("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=120x160:r=30", "-t", "0.5", "-c:v", "libvpx-vp9", b]);
    await assembleVideo([a, b], output, { width: 160, height: 120 });
    const { stdout } = await run("ffprobe", ["-v", "error", "-count_frames", "-show_streams", "-of", "json", output]);
    const { streams } = JSON.parse(stdout);
    expect(streams.find((s: any) => s.codec_type === "video")).toMatchObject({ nb_read_frames: "24", width: 160, height: 120 });
    expect(streams.find((s: any) => s.codec_type === "audio")).toMatchObject({ sample_rate: "32000", channels: 2 });
    // Inspect the second shot's centre pixel too: duplicating the first shot
    // could satisfy a frame-count-only test while still losing the second one.
    const decoded = await run(
      "ffmpeg",
      [
        "-v",
        "error",
        "-ss",
        "0.75",
        "-i",
        output,
        "-frames:v",
        "1",
        "-vf",
        "crop=2:2:80:60",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "pipe:1",
      ],
      { encoding: "buffer" },
    );
    expect(decoded.stdout[2]).toBeGreaterThan(decoded.stdout[0] + 100);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 30_000);
