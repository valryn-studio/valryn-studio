import { afterEach, expect, test } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { registerProjectRoot } from "../src/server/project-fs/registry";
import { LookConflictError, readProjectLook, writeProjectLook } from "../src/server/project-fs/look";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function folderProject() {
  const root = await mkdtemp(join(tmpdir(), "valryn-look-"));
  roots.push(root);
  const id = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id,
      name: "Look Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  return { root, id, db };
}

test("look.md reads empty until written, and a write never overwrites a version it did not load", async () => {
  const { root, id, db } = await folderProject();
  expect(await readProjectLook(id, db)).toBe("");
  expect(await writeProjectLook(id, "Oil lamp only.\n", "", db)).toBe("Oil lamp only.\n");
  expect(await readFile(join(root, "look.md"), "utf8")).toBe("Oil lamp only.\n");

  await writeFile(join(root, "look.md"), "The agent rewrote this.");
  await expect(writeProjectLook(id, "Mine.", "Oil lamp only.\n", db)).rejects.toBeInstanceOf(LookConflictError);
  expect(await readProjectLook(id, db)).toBe("The agent rewrote this.");
  // No temporary file is left beside it.
  expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
});

test("a project without a folder has no look", async () => {
  const db = new Database(":memory:");
  db.exec(getSchemaSql());
  expect(await readProjectLook(crypto.randomUUID(), db)).toBeNull();
  expect(await writeProjectLook(crypto.randomUUID(), "x", "", db)).toBeNull();
});
