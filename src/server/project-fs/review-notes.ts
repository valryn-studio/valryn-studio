import { stat } from "node:fs/promises";
import { refused } from "../errors";
import { readTextSync } from "./atomic-write";
import { editProject } from "./edit";
import { reviewNotesSchema, type ReviewNote } from "./format";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";

/*
  review-notes.json: the notes people leave on the films in exports/, written
  only by the review note ops (drafts.ts) and when a film they are on is deleted.
*/
export const REVIEW_NOTES_FILE = "review-notes.json";

/** The project's review notes, as written. */
export async function readNotes(root: string): Promise<ReviewNote[]> {
  let text: string;
  try {
    text = readTextSync(await resolveNewProjectPath(root, REVIEW_NOTES_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw refused(`${REVIEW_NOTES_FILE} is not valid JSON.`);
  }
  const checked = reviewNotesSchema.safeParse(parsed);
  if (!checked.success)
    throw refused(`${REVIEW_NOTES_FILE}: ${checked.error.issues[0].path.join(".") || "file"} ${checked.error.issues[0].message}`);
  return checked.data.notes;
}

/*
  Each change reads the file, changes one note and writes it whole. Two requests
  in flight together would both read the old file, so they go one at a time per
  project; Valryn is one server process.
*/
const queues = new Map<string, Promise<unknown>>();
export async function changeNotes<T>(root: string, projectId: string, change: (notes: ReviewNote[]) => Promise<T> | T): Promise<T> {
  const before = queues.get(root) ?? Promise.resolve();
  const work = before
    .catch(() => undefined)
    .then(async () => {
      const notes = await readNotes(root);
      const result = await change(notes);
      editProject(projectId).writeJson(REVIEW_NOTES_FILE, { notes } as Record<string, unknown>);
      return result;
    });
  queues.set(root, work);
  try {
    return await work;
  } finally {
    if (queues.get(root) === work) queues.delete(root);
  }
}

/**
 * After films went to the Trash: an accepted note goes with the last film that
 * showed it. One not accepted stays, to show on the newest film, unless
 * `unfinished` says the user wants those written on these films gone too.
 * A film still there (the Trash refused it) keeps its notes. Answers how many went.
 */
export async function clearNotesOf(root: string, projectId: string, films: string[], unfinished = false): Promise<number> {
  const there = (relative: string) =>
    resolveProjectPath(root, relative)
      .then(stat)
      .then(
        () => true,
        // Only a missing file is gone: one that cannot be read now keeps its notes.
        (error) => (error as NodeJS.ErrnoException).code !== "ENOENT",
      );
  const gone = new Set<string>();
  for (const film of films) if (!(await there(film))) gone.add(film);
  const places = (note: ReviewNote) => [note.export, ...(note.accepted ? (note.accepted_on ?? []) : [])];
  const onThem = (note: ReviewNote) => places(note).some((film) => gone.has(film));
  if (!gone.size || !(await readNotes(root)).some(onThem)) return 0;
  return changeNotes(root, projectId, async (notes) => {
    const kept: ReviewNote[] = [];
    for (const note of notes) {
      const left = note.accepted ? (await Promise.all(places(note).map(there))).some(Boolean) : !unfinished;
      if (!onThem(note) || left) kept.push(note);
    }
    const cleared = notes.length - kept.length;
    notes.splice(0, notes.length, ...kept);
    return cleared;
  });
}
