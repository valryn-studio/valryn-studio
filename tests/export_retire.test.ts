import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  A finished export retires older renders of the film it made: the newest
  EXPORTS_KEPT of that film (the whole film, a scene, a language version) stay,
  the rest go to the Trash with the .srt beside them, except a render a queued
  job still names. Other films' renders are left alone.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/media/system-trash", async () => {
  const fs = await import("node:fs");
  return {
    moveManyToSystemTrash: vi.fn((paths: string[]) => {
      for (const file of paths) if (fs.existsSync(file)) fs.unlinkSync(file);
      return [];
    }),
  };
});

const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { EXPORTS_KEPT, retireExports } = await import("../src/server/project-fs/export-series");

let root: string;
let projectId: string;
const scene = crypto.randomUUID();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-retire-"));
  projectId = crypto.randomUUID();
  await mkdir(join(root, "exports"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

/** A Valryn render in exports/, made on `day`, with its sidecar and (optionally) the .srt beside it. */
async function render(name: string, day: number, settings: Record<string, unknown> = {}, srt = false) {
  await writeFile(join(root, "exports", `${name}.mp4`), "mp4");
  await writeFile(
    join(root, "exports", `${name}.json`),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "export",
      origin: "valryn",
      created_at: new Date(Date.UTC(2026, 11, day)).toISOString(),
      settings,
    }),
  );
  if (srt) await writeFile(join(root, "exports", `${name}.srt`), "1\n");
}

test("a finished export keeps the newest two renders of its film and trashes the older ones with their .srt", async () => {
  expect(EXPORTS_KEPT).toBe(2);
  for (const day of [1, 2, 3, 4]) await render(`film-0${day}`, day, {}, true);
  for (const day of [1, 2, 3]) await render(`scene-0${day}`, day, { scene_id: scene });
  // Separate language versions of one render are different films, not newer renders of each other.
  await render("film-en-05", 5, { language: "en" });
  await render("film-zh-04", 4, { language: "zh" });
  await render("film-zh-05", 5, { language: "zh" });
  await render("film-zh-06", 6, { language: "zh" });
  // A file Valryn did not render is never retired.
  await writeFile(join(root, "exports", "imported.mp4"), "mp4");

  // A render of the whole film retires only the whole film's older renders: the scene's and the Chinese version's stay.
  const moved = await retireExports(root, projectId, db, ["exports/film-04.mp4"]);
  expect(moved.sort()).toEqual(["exports/film-01.mp4", "exports/film-01.srt", "exports/film-02.mp4", "exports/film-02.srt"]);
  expect((await readdir(join(root, "exports"))).filter((name) => name.endsWith(".mp4")).sort()).toEqual([
    "film-03.mp4",
    "film-04.mp4",
    "film-en-05.mp4",
    "film-zh-04.mp4",
    "film-zh-05.mp4",
    "film-zh-06.mp4",
    "imported.mp4",
    "scene-01.mp4",
    "scene-02.mp4",
    "scene-03.mp4",
  ]);
  // The sidecar goes with its render.
  expect(existsSync(join(root, "exports", "film-01.json"))).toBe(false);
  expect(await retireExports(root, projectId, db, ["exports/film-04.mp4"])).toEqual([]);
  // An export in two languages retires the older renders of each.
  expect((await retireExports(root, projectId, db, ["exports/film-en-05.mp4", "exports/film-zh-06.mp4"])).sort()).toEqual([
    "exports/film-zh-04.mp4",
  ]);
  // A file that is no render, such as a Tracks zip or an imported file, retires nothing.
  expect(await retireExports(root, projectId, db, ["exports/imported.mp4"])).toEqual([]);
  expect(existsSync(join(root, "exports", "scene-01.mp4"))).toBe(true);
});

test("a render a queued job names stays until that job is done", async () => {
  for (const day of [1, 2, 3]) await render(`film-0${day}`, day);
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('upscale', ?, 'video_upscale', 'queued', ?, '2026')`,
  ).run(projectId, JSON.stringify({ source: "exports/film-01.mp4" }));
  expect(await retireExports(root, projectId, db, ["exports/film-03.mp4"])).toEqual([]);
  // The export's own job is not one that holds it.
  expect(await retireExports(root, projectId, db, ["exports/film-03.mp4"], "upscale")).toEqual(["exports/film-01.mp4"]);
});
