import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Drafts: the films in exports/, the moment of the cut behind any second of
  one, and the notes pinned to it. The film is two 3 s shots; a note must still
  find its shot after the cut is reordered, trimmed or retaken.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { assembleCut, resolveCut } = await import("../src/server/project-fs/cut");
const { validateProject } = await import("../src/server/project-fs/validate");
const { projectOp } = await import("./helpers/api");

const run = promisify(execFile);
let root: string;
let projectId: string;
const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
const clip = (file: string, color: string) =>
  run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=320x180:r=24`,
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=32000:cl=stereo",
    "-t",
    "3",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    file,
  ]);

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-drafts-"));
  projectId = crypto.randomUUID();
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
  await mkdir(join(root, "scenes", "01-intro"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  for (const [folder, color] of [
    ["01-a", "blue"],
    ["02-b", "green"],
  ] as const) {
    await mkdir(join(shot(folder), "takes"), { recursive: true });
    await writeFile(join(shot(folder), "shot.json"), JSON.stringify({ id: crypto.randomUUID(), duration_s: 3, description: folder }));
    await clip(join(shot(folder), "takes", "take-01.mp4"), color);
  }
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
}, 60_000);

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

const op = async (name: string, input: object = {}) => {
  const answer = await projectOp(projectId, name, input);
  expect(answer.ok, `${name}: ${JSON.stringify(answer.error)}`).toBe(true);
  return answer.result;
};
const refused = async (name: string, input: object) => {
  const answer = await projectOp(projectId, name, input);
  expect(answer.ok).toBe(false);
  return answer.status;
};
/** The film rendered from the cut, with a subtitle file beside it. A cut.json is written first, so its items have ids. */
async function exported() {
  const state = await op("get_cut");
  await op("move_items", { item_ids: [state.timeline.items[1].item_id], to_index: 1 }).catch(() => undefined);
  const result = await assembleCut(root);
  const path = `exports/${result.path.replace(/\\/g, "/").split("/").pop()}`;
  await writeFile(join(root, path.replace(/\.mp4$/, ".srt")), "1\n00:00:00,200 --> 00:00:01,200\nGood evening.\n");
  return path;
}

test("a draft is listed with its subtitles, and says when the cut changed after it", async () => {
  const film = await exported();
  const [draft] = (await op("list_exports")).exports;
  expect(draft).toMatchObject({
    path: film,
    cut_changed: false,
    notes: 0,
    open_notes: 0,
    subtitles: { burned: false, files: [{ language: null, path: film.replace(".mp4", ".srt") }] },
  });
  expect(draft.duration_s).toBeCloseTo(6, 0);
  expect((await op("get_export_subtitles", { path: draft.subtitles.files[0].path })).lines).toMatchObject([
    { start: 0.2, end: 1.2, text: "Good evening." },
  ]);
  expect(await refused("get_export_subtitles", { path: "subtitles/cut.srt" })).toBe(400);
  expect(await refused("get_export_subtitles", { path: "exports/none.srt" })).toBe(404);

  await new Promise((resolve) => setTimeout(resolve, 20));
  await op("move_items", { item_ids: [(await resolveCut(root)).items[1].item_id], to_index: 0 });
  expect((await op("list_exports")).exports[0].cut_changed).toBe(true);
}, 60_000);

test("a note stays on its shot when the cut is reordered, trimmed and retaken", async () => {
  const film = await exported();
  const items = (await resolveCut(root)).items;
  const note = await op("add_review_note", { export: film, at_s: 4, text: " The green is too bright. " });
  expect(note).toMatchObject({
    text: "The green is too bright.",
    done: false,
    item: { item_id: items[1].item_id, source_s: 1 },
    cut: { item_id: items[1].item_id, at_s: 4, same_take: true },
  });
  const now = async () => (await op("list_review_notes", { open: true })).notes[0].cut;

  await op("move_items", { item_ids: [items[1].item_id], to_index: 0 });
  expect(await now()).toMatchObject({ item_id: items[1].item_id, at_s: 1, same_take: true });
  // The film itself still says what played at 4 s when it was rendered.
  expect(await op("export_moment", { export: film, at_s: 4 })).toMatchObject({
    approximate: false,
    item: { item_id: items[1].item_id },
    cut: { at_s: 1 },
  });
  // Trimmed past the noted second, it points at the nearest moment the item still shows.
  await op("trim", { item_id: items[1].item_id, in_s: 2 });
  expect((await now()).at_s).toBe(0);
  await op("trim", { item_id: items[1].item_id, in_s: 0 });
  await clip(join(shot("02-b"), "takes", "take-02.mp4"), "red");
  expect(await now()).toMatchObject({ item_id: items[1].item_id, same_take: false });
  await op("ripple_delete", { item_ids: [items[1].item_id] });
  expect(await now()).toBeNull();
}, 60_000);

test("notes are answered, counted and kept in the project folder", async () => {
  const film = await exported();
  const first = await op("add_review_note", { export: film, at_s: 5, text: "Later" });
  // Two at once: neither may lose the other.
  await Promise.all([
    op("add_review_note", { export: film, at_s: 1, text: "Earlier" }),
    op("add_review_note", { export: film, at_s: 2, text: "Middle" }),
  ]);
  expect((await op("list_review_notes")).notes.map((note: { text: string }) => note.text)).toEqual(["Earlier", "Middle", "Later"]);
  await op("update_review_note", { note_id: first.id, done: true, reply: "Shortened by 12 frames." });
  expect((await op("list_review_notes", { open: true })).notes).toHaveLength(2);
  expect((await op("list_exports")).exports[0]).toMatchObject({ notes: 3, open_notes: 2 });
  const file = JSON.parse(await readFile(join(root, "review-notes.json"), "utf8"));
  expect(file.notes.find((note: { id: string }) => note.id === first.id)).toMatchObject({ done: true, reply: "Shortened by 12 frames." });
  await op("update_review_note", { note_id: first.id, reply: null });
  expect((await op("list_review_notes")).notes[2].reply).toBeUndefined();
  await op("remove_review_note", { note_id: first.id });
  expect((await op("list_review_notes")).notes).toHaveLength(2);

  expect(await refused("update_review_note", { note_id: first.id, done: true })).toBe(404);
  expect(await refused("add_review_note", { export: "exports/none.mp4", at_s: 0, text: "x" })).toBe(404);
  expect(await refused("add_review_note", { export: "../film.mp4", at_s: 0, text: "x" })).toBe(400);
  expect(await refused("add_review_note", { export: film, at_s: 0, text: "  " })).toBe(400);

  // A hand-damaged file is reported, never overwritten.
  await writeFile(join(root, "review-notes.json"), '{ "notes": [{}] }');
  expect((await validateProject(root)).some((issue) => issue.path === "review-notes.json")).toBe(true);
  expect(await refused("add_review_note", { export: film, at_s: 1, text: "x" })).toBe(400);
  expect(await readFile(join(root, "review-notes.json"), "utf8")).toBe('{ "notes": [{}] }');
}, 60_000);

test("a film that records no placements is read on the cut as it is now", async () => {
  await mkdir(join(root, "exports"), { recursive: true });
  await clip(join(root, "exports", "old.mp4"), "black");
  const items = (await resolveCut(root)).items;
  expect(await op("export_moment", { export: "exports/old.mp4", at_s: 4 })).toMatchObject({
    approximate: true,
    item: { path: items[1].path },
  });
}, 60_000);
