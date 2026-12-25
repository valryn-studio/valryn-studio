import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fitExportToSize, planShare, planShares, videoKbps } from "../src/server/project-fs/fit-size";
import { probeVideoAsync } from "../src/server/media/probe";

/* A delivery copy of an export: real FFmpeg on a disposable film, so the size limit is measured, not assumed. */
const run = promisify(execFile);
let root: string;
const EXPORT_ID = crypto.randomUUID();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-fit-"));
  await mkdir(join(root, "exports"));
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=1280x720:r=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=330",
    "-t",
    "6",
    "-c:v",
    "libx264",
    "-crf",
    "10",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    join(root, "exports", "film.mp4"),
  ]);
  await writeFile(join(root, "exports", "film.json"), JSON.stringify({ id: EXPORT_ID, kind: "video", role: "export" }));
}, 60_000);
afterEach(() => rm(root, { recursive: true, force: true }));

test("a delivery copy lands under its size, scaled to its height, beside an untouched export", async () => {
  const before = (await stat(join(root, "exports", "film.mp4"))).size;
  const made = await fitExportToSize(root, "exports/film.mp4", { target_mb: 1, max_height: 480 });
  expect(made.path).toBe("exports/film-1MB.mp4");
  expect(made.size_bytes).toBeLessThanOrEqual(1_000_000);
  expect((await probeVideoAsync(join(root, made.path))).height).toBe(480);
  expect((await stat(join(root, "exports", "film.mp4"))).size).toBe(before);
  expect(JSON.parse(await readFile(join(root, "exports", "film-1MB.json"), "utf8"))).toMatchObject({
    role: "export",
    delivery: { source: "exports/film.mp4", target_mb: 1 },
  });
  // Its own id: with the export's, the id would name neither file.
  const { id } = JSON.parse(await readFile(join(root, "exports", "film-1MB.json"), "utf8"));
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(id).not.toBe(EXPORT_ID);
  // The same target again never replaces the copy.
  await expect(fitExportToSize(root, "exports/film.mp4", { target_mb: 1 })).rejects.toThrow();
}, 120_000);

test("a size the film cannot fit is refused with the size it needs", async () => {
  expect(videoKbps(1, 6)).toBeGreaterThan(1000);
  await expect(fitExportToSize(root, "exports/film.mp4", { target_mb: 0.05 })).rejects.toThrow(
    /does not fit in 0.05 MB.*At most \d+ s fits in 0.05 MB/,
  );
});

test("the frame follows the bitrate the size leaves, in the project aspect, never larger than the film", () => {
  const landscape = { width: 1920, height: 1080 };
  // 100 MB over 2 minutes leaves about 6.3 Mb/s: 1080p kept.
  expect(planShare({ preset: "wechat" }, 120, landscape)).toMatchObject({ target_mb: 100, width: 1920, height: 1080, audio_kbps: 128 });
  // Over 4 minutes about 3.1 Mb/s: 720p.
  expect(planShare({ preset: "wechat" }, 240, landscape)).toMatchObject({ width: 1280, height: 720 });
  // 16 MB over 1 minute about 2 Mb/s: 540p, in a portrait film's aspect.
  expect(planShare({ preset: "whatsapp" }, 60, { width: 1080, height: 1920 })).toMatchObject({ width: 540, height: 960, audio_kbps: 128 });
  // 10 MB over 1 minute is tight: 480p, the audio down to 96 kbit/s.
  expect(planShare({ preset: "discord" }, 60, landscape)).toMatchObject({ width: 854, height: 480, audio_kbps: 96 });
  // Never upscaled: a 768p film stays 768p however much room there is.
  expect(planShare({ target_mb: 500 }, 10, { width: 1344, height: 768 })).toMatchObject({ width: 1344, height: 768 });
  // The rate is what the size leaves after headroom and audio.
  const plan = planShare({ preset: "wechat" }, 120, landscape);
  expect(((plan.video_kbps + plan.audio_kbps) * 1000 * 120) / 8).toBeLessThanOrEqual(100_000_000 * 0.97);
});

test("a short film is given no more rate than its frame can use, however much room the size leaves", () => {
  // Five seconds in 100 MB once planned 155 Mb/s; a 768p frame gets at most the 1080p ceiling.
  expect(planShare({ preset: "wechat" }, 5, { width: 1344, height: 768 })).toMatchObject({ width: 1344, height: 768, video_kbps: 8000 });
  expect(planShare({ preset: "wechat" }, 5, { width: 1920, height: 1080 }).video_kbps).toBe(8000);
  // A frame held to 480 lines gets 480p's ceiling.
  expect(planShare({ target_mb: 500, max_height: 480 }, 10, { width: 1920, height: 1080 })).toMatchObject({
    height: 480,
    video_kbps: 2000,
  });
  // Where the size is the limit, the rate is what the size leaves, as before.
  expect(planShare({ preset: "wechat" }, 240, { width: 1920, height: 1080 }).video_kbps).toBeLessThan(5000);
});

test("a film too long for even 480p is refused with the longest that fits, and the plan says so per preset", () => {
  // Discord's 10 MB at 480p and 96 kbit/s audio holds at most 156 s.
  expect(() => planShare({ preset: "discord" }, 600, { width: 1920, height: 1080 })).toThrow(/does not fit in 10 MB.*At most 156 s fits/);
  const plans = planShares(600, { width: 1920, height: 1080 });
  expect(plans.find((plan) => plan.preset === "discord")).toMatchObject({ issue: expect.stringMatching(/At most 156 s/) });
  expect(plans.find((plan) => plan.preset === "wechat")).toMatchObject({ width: 854, height: 480 });
});

test("the copy is measured: over the size it is encoded once more at 95% of the rate, and still over it is refused", async () => {
  const rates: number[] = [];
  const encode = (sizes: number[]) => async (_source: string, out: string, _plan: unknown, kbps: number) => {
    rates.push(kbps);
    await writeFile(out, Buffer.alloc(sizes[rates.length - 1]));
  };
  const made = await fitExportToSize(root, "exports/film.mp4", { preset: "discord" }, encode([10_500_000, 9_000_000]));
  expect(made.path).toBe("exports/film-discord.mp4");
  expect(made.size_bytes).toBe(9_000_000);
  expect(rates[1]).toBe(Math.floor(rates[0] * 0.95));
  expect(JSON.parse(await readFile(join(root, "exports", "film-discord.json"), "utf8"))).toMatchObject({
    delivery: { preset: "discord", target_mb: 10, video_kbps: rates[1] },
  });
  rates.length = 0;
  await expect(fitExportToSize(root, "exports/film.mp4", { target_mb: 10 }, encode([10_500_000, 10_200_000]))).rejects.toThrow(
    /over 10 MB, even at 95%/,
  );
  expect(rates).toHaveLength(2);
});

test("a real WeChat copy is H.264 High in yuv420p with AAC, under 100 MB", async () => {
  const made = await fitExportToSize(root, "exports/film.mp4", { preset: "wechat" });
  expect(made.size_bytes).toBeLessThanOrEqual(100_000_000);
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name,profile,pix_fmt",
    "-of",
    "csv=p=0",
    join(root, made.path),
  ]);
  expect(stdout).toMatch(/h264,High,yuv420p/);
  expect(stdout).toMatch(/aac/);
}, 120_000);
