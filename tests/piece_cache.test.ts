import { afterAll, expect, test, vi } from "vitest";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
  The same piece twice in one cut (a repeated title or take), encoded side by
  side, is encoded once: the second waits for the first instead of racing it
  to the same cache file. Every FFmpeg command is counted.
*/
const commands: string[][] = [];
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const custom = (actual.execFile as unknown as Record<symbol, (...args: unknown[]) => unknown>)[promisify.custom];
  const execFile = Object.assign((...args: Parameters<typeof actual.execFile>) => actual.execFile(...args), {
    [promisify.custom]: (file: string, args: string[], ...rest: unknown[]) => {
      commands.push([file, ...args]);
      return custom(file, args, ...rest);
    },
  });
  return { ...actual, execFile };
});

const scratch = await mkdtemp(join(tmpdir(), "valryn-piece-cache-"));
process.env.VALRYN_CACHE_DIR = join(scratch, "cache");
const { cachedPiece } = await import("../src/server/project-fs/piece-cache");
afterAll(() => rm(scratch, { recursive: true, force: true }));

test("two identical pieces encoded at once share one encode and leave no temporary file", async () => {
  const dirs = [join(scratch, "item-1"), join(scratch, "item-2")];
  await Promise.all(dirs.map((dir) => mkdir(dir)));
  const args = ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x36:r=24", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
  const outputs = (video: string, audio: string) => [
    "-map",
    "0:v",
    "-t",
    "0.5",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    video,
    "-map",
    "1:a",
    "-t",
    "0.5",
    audio,
  ];
  const pieces = await Promise.all(dirs.map((dir) => cachedPiece(dir, args, outputs, 60_000)));
  expect(commands.length).toBe(1);
  expect(pieces[0].video).toBe(pieces[1].video);
  expect((await readdir(join(scratch, "cache", "pieces"))).filter((name) => name.includes(".tmp."))).toEqual([]);
});
