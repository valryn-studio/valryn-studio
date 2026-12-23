import { afterEach, expect, test, vi } from "vitest";
import { copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
  A cut the size of a 15-minute film: 150 picture items and 140 cues in a deep
  project folder. Its sound mix once went on one FFmpeg command line of every
  cue path and the whole graph, past Windows' 32,767 characters, and failed
  with spawn ENAMETOOLONG before FFmpeg started. Every command is recorded, so
  the length is checked on any platform, and the render must still finish.
*/
const commands: string[][] = [];
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const custom = (actual.execFile as unknown as Record<symbol, (...args: unknown[]) => unknown>)[promisify.custom];
  const execFile = Object.assign(
    (...args: Parameters<typeof actual.execFile>) => {
      commands.push([args[0] as string, ...(args[1] as string[])]);
      return actual.execFile(...args);
    },
    {
      [promisify.custom]: (file: string, args: string[], ...rest: unknown[]) => {
        commands.push([file, ...args]);
        return custom(file, args, ...rest);
      },
    },
  );
  return { ...actual, execFile };
});
const { assembleEdit } = await import("../src/server/project-fs/edit-assembly");
const run = promisify((await import("node:child_process")).execFile);

/** What CreateProcess is given: the program and its arguments, each quoted, joined by spaces. */
const commandLength = (command: string[]) => command.reduce((sum, arg) => sum + arg.length + 3, 0);

let root: string;
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("a cut of 150 items and 140 cues renders with every FFmpeg command line under the Windows limit", async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-long-cut-"));
  const shotId = crypto.randomUUID();
  const shot = join(
    root,
    "scenes",
    "01-a-scene-with-a-long-descriptive-folder-name",
    "shots",
    "01-a-shot-with-a-long-descriptive-folder-name",
  );
  await mkdir(join(shot, "takes"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Long Film",
      aspect_ratio: "16:9",
      video_quality: "480p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(
    join(root, "scenes", "01-a-scene-with-a-long-descriptive-folder-name", "scene.json"),
    JSON.stringify({ id: crypto.randomUUID(), name: "Scene" }),
  );
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id: shotId, duration_s: 2 }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=160x90:r=24",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=330:sample_rate=32000",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    join(shot, "takes", "take-01.mp4"),
  ]);
  // One short line copied to 137 narration files and 3 dialogue files, each with its own long path, as a narrated film has them.
  const audio = join(root, "cut", "audio", "narration-for-the-whole-film-read-line-by-line");
  await mkdir(audio, { recursive: true });
  const line = join(audio, "line.wav");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.4", line]);
  const cues: Array<{ kind: "narration" | "dialogue" | "music"; path: string; start_s: number; play_s: number }> = [];
  for (let index = 0; index < 140; index++) {
    const name = `narration-line-${String(index).padStart(3, "0")}-spoken-by-the-narrator.wav`;
    await copyFile(line, join(audio, name));
    cues.push({
      kind: index < 137 ? "narration" : "dialogue",
      path: `cut/audio/narration-for-the-whole-film-read-line-by-line/${name}`,
      start_s: index * 0.25,
      play_s: 0.4,
    });
  }
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=220", "-t", "10", join(root, "cut", "audio", "score.wav")]);
  for (const start of [0, 12, 24]) cues.push({ kind: "music", path: "cut/audio/score.wav", start_s: start, play_s: 10 });

  // 150 quarter-second items, some retimed or frozen and some muted, as the reported cut has.
  const edit = Array.from({ length: 150 }, (_, index) => ({
    shot: shotId,
    in_s: (index % 7) * 0.25,
    out_s: (index % 7) * 0.25 + 0.25,
    ...(index % 3 === 0 ? { speed: 0.5 } : {}),
    ...(index % 5 === 0 ? { freeze_s: 0.25 } : {}),
    ...(index % 4 === 0 ? { mute: true } : {}),
  }));
  commands.length = 0;
  const result = await assembleEdit(root, { edit, cues, duck: true, loudness_lufs: -14 });

  expect(result.assembled).toBe(true);
  // The mix reads all 143 cues; its command is the one that outgrew the limit.
  const mix = commands.find((command) => command.includes("-/filter_complex") && command.filter((arg) => arg === "-i").length === 144);
  expect(mix).toBeDefined();
  expect(Math.max(...commands.map(commandLength))).toBeLessThan(32_767);
}, 600_000);
