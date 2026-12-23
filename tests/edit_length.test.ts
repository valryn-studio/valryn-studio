import { expect, test } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
  A long edit with dissolves and title cards renders at the length its plan
  gives, picture and sound alike. One long crossfade graph once lost seconds
  over a film this long, so narration and subtitles drifted off the picture.
  Mixing the cues in the same FFmpeg run as the subtitle burn-in once dropped
  seconds of sound near the start while the stream's stated duration stayed
  whole, so the sound is counted frame by frame, not read from that duration.
*/
const run = promisify(execFile);
const { assembleEdit } = await import("../src/server/project-fs/edit-assembly");

/** Seconds of sound the file's AAC frames hold. */
async function heldSound(file: string) {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "a:0",
    "-show_entries",
    "stream=nb_frames,sample_rate",
    "-of",
    "csv=p=0",
    file,
  ]);
  const [rate, frames] = stdout.trim().split(",").map(Number);
  return (frames * 1024) / rate;
}

/** The largest step between one audio packet and the next, past its own length. */
async function widestGap(file: string) {
  const { stdout } = await run(
    "ffprobe",
    ["-v", "error", "-select_streams", "a:0", "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", file],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const packets = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(",").map(Number));
  return Math.max(...packets.slice(1).map(([pts], i) => pts - packets[i][0] - packets[i][1]));
}

async function length(file: string, stream: "v:0" | "a:0") {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    stream,
    "-show_entries",
    "stream=duration",
    "-of",
    "csv=p=0",
    file,
  ]);
  return Number(stdout);
}

test("a long edit with dissolves and titles keeps the planned length to the frame", async () => {
  const root = await mkdtemp(join(tmpdir(), "valryn-drift-"));
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Drift",
      aspect_ratio: "9:16",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "scenes", "01-a"), { recursive: true });
  await writeFile(join(root, "scenes", "01-a", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "A" }));
  const edit: any[] = [{ title: "Open", subtitle: "sub", duration_s: 4 }];
  let expected = 4;
  for (let i = 0; i < 52; i++) {
    const folder = join(root, "scenes", "01-a", "shots", `${String(i + 1).padStart(2, "0")}-s`);
    await mkdir(join(folder, "takes"), { recursive: true });
    const id = crypto.randomUUID();
    const seconds = 2 + (i % 5);
    await writeFile(join(folder, "shot.json"), JSON.stringify({ id, duration_s: seconds }));
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc=s=432x768:r=24`,
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=300:sample_rate=32000",
      "-t",
      String(seconds),
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-video_track_timescale",
      "12288",
      "-c:a",
      "aac",
      join(folder, "takes", "take-01.mp4"),
    ]);
    const item: any = { shot: id };
    if (i === 47 || i === 48) item.dissolve_s = 1;
    edit.push(item);
    expected += seconds - (item.dissolve_s ?? 0);
    if (i === 13) {
      edit.push({ title: "Day ten", duration_s: 2.5, dissolve_s: 0.5 });
      expected += 2;
    }
  }
  edit.push({ title: "End", duration_s: 9, dissolve_s: 1 });
  expected += 8;
  await mkdir(join(root, "unassigned", "audio"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=500:sample_rate=24000",
    "-t",
    "6",
    "-ac",
    "1",
    join(root, "unassigned", "audio", "speech-01.flac"),
  ]);
  const cues = [{ kind: "narration" as const, path: "unassigned/audio/speech-01.flac", start_s: 4.5, play_s: 6 }];
  const subtitles = Array.from({ length: 50 }, (_, i) => ({ start: 4 + i * 3, end: 6 + i * 3, text: `Line ${i + 1}` }));
  const result = (await assembleEdit(root, {
    edit,
    cues,
    loudness_lufs: -16,
    subtitle_file: { path: "subtitles/film.srt", cues: subtitles },
  } as any)) as any;
  const file = join(root, result.path);
  expect(Math.abs((await length(file, "v:0")) - expected)).toBeLessThan(1 / 24);
  expect(Math.abs((await length(file, "a:0")) - expected)).toBeLessThan(1 / 24);
  expect(Math.abs((await heldSound(file)) - expected)).toBeLessThan(0.1);
  expect(await widestGap(file)).toBeLessThan(0.001);
  expect(result.duration_s).toBeCloseTo(expected, 1);
  await rm(root, { recursive: true, force: true });
}, 900_000);
