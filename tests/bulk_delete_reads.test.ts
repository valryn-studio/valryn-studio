import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { migrate } from "../src/server/db/migrate";
import { createProject, projectRoot, writeProjectMedia, writeScene, writeShot } from "./helpers/project";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const readCutFile = vi.hoisted(() => vi.fn());
vi.mock("../src/server/project-fs/atomic-write", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/server/project-fs/atomic-write")>();
  return {
    ...real,
    readTextSync: (file: string) => {
      if (file.endsWith("cut.json")) readCutFile();
      return real.readTextSync(file);
    },
  };
});
const { deleteMediaBatch } = await import("../src/server/ops/lib/selections");
const { scanProject } = await import("../src/server/project-fs/scan");
const { editProject } = await import("../src/server/project-fs/edit");
const { readOnce } = await import("../src/server/project-fs/read-once");

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  readCutFile.mockClear();
});
afterEach(() => db.close());

it("checks a whole selection against one reading of the project, refusing what the cut plays", async () => {
  const projectId = createProject({ name: "Film" }, db).id;
  const scene = writeScene(projectId, "One", {}, db);
  const shot = writeShot(projectId, scene.folder, {}, db);
  const takes = Array.from({ length: 6 }, (_, index) =>
    writeProjectMedia(projectId, `${shot.folder}/takes/take-0${index + 1}.mp4`, {}, { db }),
  );
  fs.writeFileSync(path.join(projectRoot(projectId, db), "cut.json"), JSON.stringify({ edit: [{ take: takes[0].path }] }));

  const one = await deleteMediaBatch(projectId, [takes[1].id], db, { dryRun: true });
  expect(one).toMatchObject({ would_delete: 1 });
  const reads = readCutFile.mock.calls.length;
  expect(reads).toBeGreaterThan(0);
  readCutFile.mockClear();
  const all = await deleteMediaBatch(
    projectId,
    takes.map((take) => take.id),
    db,
    { dryRun: true },
  );
  expect(all).toMatchObject({ would_delete: 5, refused: 1 });
  expect(readCutFile.mock.calls.length).toBe(reads);
});

it("reads the project again after a write, and always outside a shared reading", async () => {
  const projectId = createProject({ name: "Film" }, db).id;
  const root = projectRoot(projectId, db);
  await readOnce(async () => {
    const first = await scanProject(root);
    expect(await scanProject(root)).toBe(first);
    editProject(projectId, db).changed();
    expect(await scanProject(root)).not.toBe(first);
  });
  expect(await scanProject(root)).not.toBe(await scanProject(root));
});
