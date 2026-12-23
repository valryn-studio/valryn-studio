import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextExportPath } from "../src/server/project-fs/export-name";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-export-name-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const at = new Date(2026, 9, 3, 7, 5, 9);

test("an export is named for the project and the local time it was made", async () => {
  expect(await nextExportPath(root, "my-film", "mp4", undefined, at)).toBe("exports/my-film-20261003-070509.mp4");
  expect(await nextExportPath(root, "my-film", "zip", "scenes/03-十块钱", at)).toBe("exports/my-film-03-十块钱-20261003-070509.zip");
});

test("characters no file system allows become dashes; letters in any script stay", async () => {
  expect(await nextExportPath(root, " 小谷: Part 1/2? ", "mp4", undefined, at)).toBe("exports/小谷-Part-1-2-20261003-070509.mp4");
});

test("two exports in the same second never overwrite each other", async () => {
  await mkdir(join(root, "exports"));
  await writeFile(join(root, "exports", "film-20261003-070509.mp4"), "");
  expect(await nextExportPath(root, "film", "mp4", undefined, at)).toBe("exports/film-20261003-070509-02.mp4");
});
