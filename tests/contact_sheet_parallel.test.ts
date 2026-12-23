import { afterAll, expect, test, vi } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
  A contact sheet reads its frames side by side, not one FFmpeg seek after
  another: every frame extraction is watched for how many run at once.
*/
let running = 0;
let most = 0;
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const custom = (actual.execFile as unknown as Record<symbol, (...args: unknown[]) => Promise<unknown>>)[promisify.custom];
  const execFile = Object.assign((...args: Parameters<typeof actual.execFile>) => actual.execFile(...args), {
    [promisify.custom]: async (file: string, args: string[], ...rest: unknown[]) => {
      const frame = args.includes("-frames:v");
      if (frame) {
        running++;
        most = Math.max(most, running);
      }
      try {
        return await custom(file, args, ...rest);
      } finally {
        if (frame) running--;
      }
    },
  });
  return { ...actual, execFile };
});
const { generateContactSheet } = await import("../src/server/project-fs/media-helpers");
const run = promisify((await import("node:child_process")).execFile);

const root = await mkdtemp(join(tmpdir(), "valryn-sheet-parallel-"));
afterAll(() => rm(root, { recursive: true, force: true }));

test("a contact sheet extracts its frames several at a time, in order", async () => {
  await mkdir(join(root, "unassigned"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc=s=160x90:r=24",
    "-t",
    "4",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(root, "unassigned", "clip.mp4"),
  ]);
  most = 0;
  const sheet = await generateContactSheet(root, { video_path: "unassigned/clip.mp4", frame_count: 6 });
  expect(sheet.timestamps_s).toHaveLength(6);
  expect(most).toBeGreaterThan(1);
}, 30_000);
