import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
vi.mock("../src/server/media/system-trash", async () => {
  const fs = await import("node:fs");
  return {
    moveManyToSystemTrash: vi.fn((paths: string[]) => {
      for (const file of paths) if (fs.existsSync(file)) fs.unlinkSync(file);
      return [];
    }),
  };
});
/** Every read of the whole folder. */
const scans = vi.fn();
vi.mock("../src/server/project-fs/scan", async (original) => {
  const actual = await original<typeof import("../src/server/project-fs/scan")>();
  return {
    ...actual,
    scanProject: (folder: string) => {
      scans(folder);
      return actual.scanProject(folder);
    },
  };
});
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { assembleCut, resolveCut } = await import("../src/server/project-fs/cut");
const { assembleEdit } = await import("../src/server/project-fs/edit-assembly");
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

test("a render of one scene is listed by its scene and takes notes; a leftover part in exports/scenes is no film", async () => {
  const film = await exported();
  const scene = JSON.parse(await readFile(join(root, "scenes", "01-intro", "scene.json"), "utf8"));
  const made = await assembleEdit(root, { scene_id: scene.id });
  const path = made.path!;
  // A leftover from when a film was joined from scene renders is no export.
  await mkdir(join(root, "exports", "scenes"), { recursive: true });
  await copyFile(join(root, film), join(root, "exports", "scenes", "old.mp4"));
  const drafts = (await op("list_exports")).exports;
  expect(drafts.map((draft: { path: string }) => draft.path).sort()).toEqual([film, path].sort());
  expect(drafts.find((draft: { path: string }) => draft.path === path).scenes).toEqual([{ id: scene.id, number: 1, name: "Intro" }]);
  expect(drafts.find((draft: { path: string }) => draft.path === film).scenes).toBeNull();
  // It has no place on the cut's clock, so a note on it keeps to the film's own time.
  expect(await op("add_review_note", { export: path, at_s: 4, text: "Too green" })).toMatchObject({ export: path, at_s: 4, cut: null });
  expect(await refused("add_review_note", { export: "exports/scenes/old.mp4", at_s: 0, text: "x" })).toBe(400);
  expect(await refused("add_review_note", { export: "exports/other/film.mp4", at_s: 0, text: "x" })).toBe(400);
}, 60_000);

test("a note not yet accepted is carried onto the newest render, where its shot plays there", async () => {
  const first = await exported();
  const items = (await resolveCut(root)).items;
  const note = await op("add_review_note", { export: first, at_s: 4, text: "Too green" });
  const lost = await op("add_review_note", { export: first, at_s: 1, text: "Too blue" });
  const on = async (film: string) => (await op("list_review_notes", { export: film })).notes;
  expect(await on(first)).toMatchObject([
    { id: lost.id, carried: false, state: "open" },
    { id: note.id, carried: false, state: "open", at: { at_s: 4 } },
  ]);

  // The green shot now opens the film, on a new take, and the blue one is gone.
  await op("ripple_delete", { item_ids: [items[0].item_id] });
  await clip(join(shot("02-b"), "takes", "take-02.mp4"), "red");
  await op("update_review_note", { note_id: note.id, done: true, reply: "New take." });
  const second = `exports/${(await assembleCut(root)).path.replace(/\\/g, "/").split("/").pop()}`;
  expect(second).not.toBe(first);
  expect(await on(second)).toMatchObject([
    { id: note.id, carried: true, state: "fixed", at: { at_s: 1, same_take: false }, fixed_after: false, before: { path: first, at_s: 4 } },
    { id: lost.id, carried: true, state: "open", at: null },
  ]);
  const listed = async (film: string) => (await op("list_exports")).exports.find((draft: { path: string }) => draft.path === film);
  expect(await listed(second)).toMatchObject({ newest: true, notes: 2, open_notes: 1, fixed_notes: 1 });
  expect(await listed(first)).toMatchObject({ newest: false, notes: 2 });
  // A note on the newer film never goes back onto the older one.
  const late = await op("add_review_note", { export: second, at_s: 2, text: "Late" });
  expect((await on(first)).map((entry: { id: string }) => entry.id)).not.toContain(late.id);

  // With the old film in the Trash the note stays, beside the take it was written about.
  await rm(join(root, first));
  expect((await on(second))[0]).toMatchObject({
    id: note.id,
    export_exists: false,
    before: { path: "scenes/01-intro/shots/02-b/takes/take-01.mp4", at_s: 1 },
  });

  // Accepted, it stays on the film it was accepted on, and the next one starts without it.
  await op("update_review_note", { note_id: note.id, accepted: true });
  expect((await on(second))[0]).toMatchObject({ id: note.id, state: "accepted", carried: true, at: { at_s: 1 } });
  const third = `exports/${(await assembleCut(root)).path.replace(/\\/g, "/").split("/").pop()}`;
  expect(third).not.toBe(second);
  const ids = async (film: string) => (await on(film)).map((entry: { id: string }) => entry.id);
  expect(await ids(third)).toEqual([late.id, lost.id]);
  expect(await ids(second)).toContain(note.id);
  // Taken back, it follows the film again.
  await op("update_review_note", { note_id: note.id, accepted: false });
  expect(await ids(second)).not.toContain(note.id);
  expect(await ids(third)).toContain(note.id);
}, 60_000);

test("deleting a film takes its accepted notes, and the unfinished ones only when asked", async () => {
  const first = await exported();
  const add = async (film: string, text: string) => (await op("add_review_note", { export: film, at_s: 1, text })).id;
  const own = await add(first, "Accepted on the first film");
  await op("update_review_note", { note_id: own, accepted: true });
  const carried = await add(first, "Accepted on the second film");
  const open = await add(first, "Still open");
  const second = `exports/${(await assembleCut(root)).path.replace(/\\/g, "/").split("/").pop()}`;
  await op("update_review_note", { note_id: carried, accepted: true });
  const left = async () => (await op("list_review_notes")).notes.map((note: { id: string }) => note.id).sort();
  const film = (await op("list_exports")).exports.find((entry: { path: string }) => entry.path === first);
  expect(film.unfinished_notes).toBe(1);

  // A dry run changes nothing; then the note the second film shows stays, and so does the open one.
  await op("delete_media", { media_ids: [first], dry_run: true, with_notes: true });
  expect(await left()).toEqual([own, carried, open].sort());
  expect(await op("delete_media", { media_ids: [first] })).toMatchObject({ deleted: 1, notes_deleted: 1 });
  expect(await left()).toEqual([carried, open].sort());

  const late = await add(second, "Open on the second film");
  expect(await op("delete_media", { media_id: second, with_notes: true })).toMatchObject({ deleted: true, notes_deleted: 2 });
  // Only those written on the deleted film go.
  expect(await left()).toEqual([open]);
  expect(await left()).not.toContain(late);
}, 60_000);

test("a fix goes open, fixed, accepted, and a follow-up keeps what was said", async () => {
  const film = await exported();
  const { id } = await op("add_review_note", { export: film, at_s: 1, text: "Too dark" });
  const now = async () => (await op("list_review_notes", { export: film })).notes[0];
  await op("update_review_note", { note_id: id, done: true, reply: "Brighter." });
  expect(await now()).toMatchObject({ state: "fixed", accepted: false });
  await op("update_review_note", { note_id: id, follow_up: "Still too dark" });
  const back = await now();
  expect(back).toMatchObject({ state: "open", text: "Too dark", follow_ups: [{ text: "Still too dark", reply: "Brighter." }] });
  expect(back.reply).toBeUndefined();
  expect((await op("list_review_notes", { open: true })).notes).toHaveLength(1);

  // Words already sent can be corrected, and nothing else about the note moves.
  const { at } = back.follow_ups[0];
  await op("update_review_note", { note_id: id, follow_ups: [{ at, text: "A little darker" }] });
  expect(await now()).toEqual({ ...back, follow_ups: [{ ...back.follow_ups[0], text: "A little darker" }] });
  expect(await refused("update_review_note", { note_id: id, text: "Lost", follow_ups: [{ at: "never", text: "x" }] })).toBe(404);
  expect((await now()).text).toBe("Too dark");

  // Fixed in a cut saved after this film: the film does not show it yet.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await op("move_items", { item_ids: [(await resolveCut(root)).items[1].item_id], to_index: 0 });
  await op("update_review_note", { note_id: id, done: true, reply: "Lifted again." });
  expect(await now()).toMatchObject({ state: "fixed", fixed_after: true });
  await op("update_review_note", { note_id: id, accepted: true });
  expect((await now()).state).toBe("accepted");
  // Opening it again takes the acceptance back.
  await op("update_review_note", { note_id: id, done: false });
  expect(await now()).toMatchObject({ state: "open", accepted: false });
  expect(await refused("update_review_note", { note_id: id, follow_up: "x", done: true })).toBe(400);
  expect(await refused("update_review_note", { note_id: id, accepted: true, done: false })).toBe(400);
}, 60_000);

test("several fixes are accepted in one call, and taken back, all or none", async () => {
  const film = await exported();
  const ids: string[] = [];
  for (const text of ["One", "Two", "Three"]) ids.push((await op("add_review_note", { export: film, at_s: 1, text })).id);
  const states = async () => (await op("list_review_notes", {})).notes.map((note: any) => note.state).sort();
  for (const note_id of ids.slice(0, 2)) await op("update_review_note", { note_id, done: true });

  // One still open, or gone, and none of them changes.
  expect(await refused("update_review_note", { note_ids: ids, accepted: true })).toBe(409);
  expect(await refused("update_review_note", { note_ids: [ids[0], "gone"], accepted: true })).toBe(404);
  expect(await states()).toEqual(["fixed", "fixed", "open"]);

  await op("update_review_note", { note_ids: ids.slice(0, 2), accepted: true });
  expect(await states()).toEqual(["accepted", "accepted", "open"]);
  await op("update_review_note", { note_ids: ids.slice(0, 2), accepted: false });
  expect(await states()).toEqual(["fixed", "fixed", "open"]);

  expect(await refused("update_review_note", { note_ids: ids, note_id: ids[0], accepted: true })).toBe(400);
  expect(await refused("update_review_note", { accepted: true })).toBe(400);
  expect(await refused("update_review_note", { note_ids: ids.slice(0, 2), accepted: true, reply: "x" })).toBe(400);
}, 60_000);

// Only Windows refuses to replace a file that is open, so only there can this fail.
test("a note is changed while the notes are being read", async () => {
  const film = await exported();
  const { id } = await op("add_review_note", { export: film, at_s: 1, text: "Too dark" });
  const { updateReviewNote } = await import("../src/server/project-fs/drafts");
  const { readNotes } = await import("../src/server/project-fs/review-notes");
  for (let turn = 0; turn < 12; turn++) {
    const reads = Array.from({ length: 6 }, async (_, late) => {
      for (let wait = 0; wait < late; wait++) await new Promise((resolve) => setImmediate(resolve));
      return readNotes(root);
    });
    await updateReviewNote(root, projectId, { note_id: id, done: turn % 2 === 0 });
    await Promise.all(reads);
  }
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

test("the same note at the same moment is refused, even sent twice at once, until the first is accepted", async () => {
  const film = await exported();
  const add = (at_s: number, text: string, path = film) => op("add_review_note", { export: path, at_s, text });
  const sent = await Promise.allSettled([add(4, "Too green"), add(4, " Too green "), add(4.4, "Too green")]);
  expect(sent.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(await refused("add_review_note", { export: film, at_s: 4, text: "Too green" })).toBe(409);
  // Other words there, or the same words elsewhere, are other notes.
  await add(4, "Too long");
  await add(1, "Too green");
  // Carried onto a newer render, it is still the same note.
  const second = `exports/${(await assembleCut(root)).path.replace(/\\/g, "/").split("/").pop()}`;
  expect(await refused("add_review_note", { export: second, at_s: 4, text: "Too green" })).toBe(409);
  const { notes } = await op("list_review_notes", { export: second });
  expect(notes).toHaveLength(3);
  const first = notes.find((note: { at_s: number; text: string }) => note.at_s >= 4 && note.text === "Too green");
  await op("update_review_note", { note_id: first.id, accepted: true });
  await add(4, "Too green", second);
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

test("reading the drafts, a moment, the notes or the cut reads the folder once", async () => {
  const film = (await assembleCut(root)).path;
  await projectOp(projectId, "add_review_note", { export: film, at_s: 1, text: "Too bright" });
  for (const [op, input] of [
    ["list_exports", {}],
    ["export_moment", { export: film, at_s: 1 }],
    ["list_review_notes", { export: film }],
    ["get_cut", {}],
  ] as const) {
    scans.mockClear();
    await projectOp(projectId, op, input);
    expect(scans, op).toHaveBeenCalledTimes(1);
  }
});
