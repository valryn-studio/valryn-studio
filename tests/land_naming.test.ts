import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { landFolderMedia } from "../src/server/project-fs/land";

/*
  A landed file takes the number after the highest one in its folder, so a
  gap left by a deleted file is never filled and the newest file always has
  the highest number. Disposable folders only.
*/
let root: string;
let source: string;
const target = { target_id: null, target_kind: null, subfolder: "audio" as const, role: "music" as const };
const sidecar = { kind: "audio" as const, prompt: "Low strings" };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-land-"));
  await mkdir(join(root, "unassigned", "audio"), { recursive: true });
  source = join(root, "out.wav");
  await writeFile(source, "audio bytes");
});

afterEach(() => rm(root, { recursive: true, force: true }));

test("a new file lands after the highest number, never in a gap", async () => {
  const folder = join(root, "unassigned", "audio");
  await writeFile(join(folder, "music-01.wav"), "one");
  await writeFile(join(folder, "music-03.wav"), "three");
  // Other roles do not count.
  await writeFile(join(folder, "sfx-09.wav"), "nine");
  expect(landFolderMedia(root, target, source, sidecar as any).path).toBe("unassigned/audio/music-04.wav");
  // A sidecar left without its media still holds its number.
  await writeFile(join(folder, "music-07.json"), "{}");
  expect(landFolderMedia(root, target, source, sidecar as any).path).toBe("unassigned/audio/music-08.wav");
  expect((await readdir(folder)).sort()).toEqual([
    "music-01.wav",
    "music-03.wav",
    "music-04.json",
    "music-04.wav",
    "music-07.json",
    "music-08.json",
    "music-08.wav",
    "sfx-09.wav",
  ]);
});

test("an empty folder starts at 01", () => {
  expect(landFolderMedia(root, target, source, sidecar as any).path).toBe("unassigned/audio/music-01.wav");
});
