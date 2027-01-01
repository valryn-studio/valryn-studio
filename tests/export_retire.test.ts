import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

/** A file the system refuses to read for now. */
const locked = vi.hoisted(() => ({ path: null as string | null }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const stat = (file: any, ...rest: any[]) =>
    locked.path && String(file).endsWith(locked.path)
      ? Promise.reject(Object.assign(new Error("EPERM"), { code: "EPERM" }))
      : (actual.stat as any)(file, ...rest);
  return { ...actual, stat };
});

const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { EXPORTS_KEPT, retireExports } = await import("../src/server/project-fs/export-series");
const { clearNotesOf } = await import("../src/server/project-fs/review-notes");
const { listMedia } = await import("../src/server/ops/lib/projects");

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
async function render(
  name: string,
  day: number,
  settings: Record<string, unknown> = {},
  srt = false,
  resolution: string | null = "1280x720",
) {
  await writeFile(join(root, "exports", `${name}.mp4`), "mp4");
  await writeFile(
    join(root, "exports", `${name}.json`),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "export",
      origin: "valryn",
      created_at: new Date(Date.UTC(2026, 11, day)).toISOString(),
      ...(resolution ? { resolution } : {}),
      settings,
    }),
  );
  if (srt) await writeFile(join(root, "exports", `${name}.srt`), "1\n");
}

test("a finished export keeps the newest three renders of its film and trashes the older ones with their .srt", async () => {
  expect(EXPORTS_KEPT).toBe(3);
  for (const day of [1, 2, 3, 4, 5]) await render(`film-0${day}`, day, {}, true);
  for (const day of [1, 2, 3]) await render(`scene-0${day}`, day, { scene_id: scene });
  // Separate language versions of one render are different films, not newer renders of each other.
  await render("film-en-05", 5, { language: "en" });
  await render("film-zh-03", 3, { language: "zh" });
  await render("film-zh-04", 4, { language: "zh" });
  await render("film-zh-05", 5, { language: "zh" });
  await render("film-zh-06", 6, { language: "zh" });
  // A file Valryn did not render is never retired.
  await writeFile(join(root, "exports", "imported.mp4"), "mp4");

  // A render of the whole film retires only the whole film's older renders: the scene's and the Chinese version's stay.
  const moved = await retireExports(root, projectId, db, ["exports/film-05.mp4"]);
  expect(moved.sort()).toEqual(["exports/film-01.mp4", "exports/film-01.srt", "exports/film-02.mp4", "exports/film-02.srt"]);
  expect((await readdir(join(root, "exports"))).filter((name) => name.endsWith(".mp4")).sort()).toEqual([
    "film-03.mp4",
    "film-04.mp4",
    "film-05.mp4",
    "film-en-05.mp4",
    "film-zh-03.mp4",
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
  expect(await retireExports(root, projectId, db, ["exports/film-05.mp4"])).toEqual([]);
  // An export in two languages retires the older renders of each.
  expect((await retireExports(root, projectId, db, ["exports/film-en-05.mp4", "exports/film-zh-06.mp4"])).sort()).toEqual([
    "exports/film-zh-03.mp4",
  ]);
  // A file that is no render, such as a Tracks zip or an imported file, retires nothing.
  expect(await retireExports(root, projectId, db, ["exports/imported.mp4"])).toEqual([]);
  expect(existsSync(join(root, "exports", "scene-01.mp4"))).toBe(true);
});

test("a retired render with only accepted notes takes them, while one with open or fixed notes is never retired automatically", async () => {
  for (const day of [1, 2, 3, 4, 5]) await render(`film-0${day}`, day);
  const note = (id: string, exportPath: string, extra: object) => ({
    id,
    export: exportPath,
    at_s: 1,
    text: id,
    created_at: "2026",
    ...extra,
  });
  const file = join(root, "review-notes.json");
  await writeFile(
    file,
    JSON.stringify({
      notes: [
        note("open", "exports/film-01.mp4", {}),
        note("fixed", "exports/film-01.mp4", { done: true }),
        note("accepted", "exports/film-02.mp4", { done: true, accepted: true }),
        note("accepted-later", "exports/film-02.mp4", { done: true, accepted: true, accepted_on: ["exports/film-03.mp4"] }),
      ],
    }),
  );
  // film-01 has unaccepted notes (open + fixed), so it is protected; film-02 has only accepted notes, so it retires.
  expect(await retireExports(root, projectId, db, ["exports/film-05.mp4"])).toEqual(["exports/film-02.mp4"]);
  expect(existsSync(join(root, "exports", "film-01.mp4"))).toBe(true);
  expect(JSON.parse(await readFile(file, "utf8")).notes.map((entry: { id: string }) => entry.id)).toEqual([
    "open",
    "fixed",
    "accepted-later",
  ]);
  // list_media unused: true must not offer film-01 as a leftover either.
  const unused = await listMedia(projectId, db, { owner: "exports", unused: true });
  expect(unused.media.map((m) => m.path)).not.toContain("exports/film-01.mp4");
});

test("an ad-hoc edit render never retires cut renders, and older edit sidecars without source marker are also kept separate", async () => {
  for (const day of [1, 2, 3, 4]) await render(`cut-0${day}`, day, { source: "cut", placed: [] });
  // New ad-hoc edit render with source: "edit"
  await render("adhoc-new", 5, { source: "edit", edit: [{ title: "test", duration_s: 2 }] });
  // Older ad-hoc edit render without source marker (has edit, no placed)
  await render("adhoc-old", 6, { edit: [{ title: "old test", duration_s: 2 }] });

  expect(await retireExports(root, projectId, db, ["exports/adhoc-new.mp4"])).toEqual([]);
  expect(await retireExports(root, projectId, db, ["exports/adhoc-old.mp4"])).toEqual([]);
  expect(existsSync(join(root, "exports", "cut-01.mp4"))).toBe(true);
  // Retiring from a cut render still rotates cut previews, but leaves ad-hoc renders alone.
  expect(await retireExports(root, projectId, db, ["exports/cut-04.mp4"])).toEqual(["exports/cut-01.mp4"]);
  expect(existsSync(join(root, "exports", "adhoc-new.mp4"))).toBe(true);
  expect(existsSync(join(root, "exports", "adhoc-old.mp4"))).toBe(true);
});

test("exports of 1080p or larger and older sidecars with unknown resolution are never retired automatically or listed as unused", async () => {
  await render("final-1080p", 1, { source: "cut", placed: [] }, false, "1920x1080");
  await render("final-916-1080p", 2, { source: "cut", placed: [] }, false, "1080x1920");
  await render("final-4k", 3, { source: "cut", placed: [] }, false, "3840x2160");
  await render("unknown-res", 4, { source: "cut", placed: [] }, false, null);
  for (const day of [5, 6, 7, 8]) await render(`preview-0${day}`, day, { source: "cut", placed: [] }, false, "1280x720");

  const moved = await retireExports(root, projectId, db, ["exports/preview-08.mp4"]);
  // Only preview-05 is retired; all 1080p+ finals and the unknown-resolution export stay.
  expect(moved).toEqual(["exports/preview-05.mp4"]);
  for (const kept of ["final-1080p.mp4", "final-916-1080p.mp4", "final-4k.mp4", "unknown-res.mp4"]) {
    expect(existsSync(join(root, "exports", kept))).toBe(true);
  }
  const unused = await listMedia(projectId, db, { owner: "exports", unused: true });
  for (const kept of ["exports/final-1080p.mp4", "exports/final-916-1080p.mp4", "exports/final-4k.mp4", "exports/unknown-res.mp4"]) {
    expect(unused.media.map((m) => m.path)).not.toContain(kept);
  }
});

test("protected 1080p+ finals do not consume EXPORTS_KEPT preview slots", async () => {
  // Three previews, followed by three newer 1080p finals: all three previews must stay!
  for (const day of [1, 2, 3]) await render(`preview-0${day}`, day, { source: "cut", placed: [] }, false, "1280x720");
  for (const day of [4, 5, 6]) await render(`final-0${day}`, day, { source: "cut", placed: [] }, false, "1920x1080");

  const moved = await retireExports(root, projectId, db, ["exports/final-06.mp4"]);
  expect(moved).toEqual([]);
  for (const name of ["preview-01.mp4", "preview-02.mp4", "preview-03.mp4"]) {
    expect(existsSync(join(root, "exports", name))).toBe(true);
  }
});

test("a film that cannot be read just now is not a deleted one", async () => {
  await render("film-02", 2);
  const file = join(root, "review-notes.json");
  const accepted = { id: "n", export: "exports/film-01.mp4", at_s: 1, text: "n", created_at: "2026", done: true, accepted: true };
  await writeFile(file, JSON.stringify({ notes: [{ ...accepted, accepted_on: ["exports/film-02.mp4"] }] }));
  locked.path = "film-02.mp4";
  try {
    expect(await clearNotesOf(root, projectId, ["exports/film-01.mp4"])).toBe(0);
  } finally {
    locked.path = null;
  }
  expect(JSON.parse(await readFile(file, "utf8")).notes).toHaveLength(1);
});

test("a render a queued job names stays until that job is done", async () => {
  for (const day of [1, 2, 3, 4]) await render(`film-0${day}`, day);
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, created_at) VALUES ('upscale', ?, 'video_upscale', 'queued', ?, '2026')`,
  ).run(projectId, JSON.stringify({ source: "exports/film-01.mp4" }));
  expect(await retireExports(root, projectId, db, ["exports/film-04.mp4"])).toEqual([]);
  // The export's own job is not one that holds it.
  expect(await retireExports(root, projectId, db, ["exports/film-04.mp4"], "upscale")).toEqual(["exports/film-01.mp4"]);
});
