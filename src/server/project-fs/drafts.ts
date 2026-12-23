import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { notFound, refused } from "../errors";
import { probeVideoAsync } from "../media/probe";
import { CUT_FILE, resolveCut, type Timeline } from "./cut";
import { editProject } from "./edit";
import { reviewNotesSchema, type ReviewNote } from "./format";
import { parseSrt } from "./media-helpers";
import { mediaId } from "./model";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";
import { scanProject, type ProjectMedia, type ScannedProject } from "./scan";

/*
  The films in exports/ as drafts to watch, and the notes people leave on them.
  A note is pinned to a time in one draft, and to the cut item playing there
  when the draft was made, so it still points at the right shot after the cut
  changes. The notes are one file, review-notes.json, written only by these ops.
*/
export const REVIEW_NOTES_FILE = "review-notes.json";
const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

/** Where an item sat in a rendered film, as its sidecar's `settings.placed` records it, in edit order. */
export interface PlacedItem {
  item_id: string;
  path: string | null;
  start_s: number;
  duration_s: number;
}

type Settings = {
  placed?: PlacedItem[];
  edit?: Array<{ in_s?: number; speed?: number }>;
  scene_id?: string;
  language?: string;
  subtitles?: string | boolean | null;
  subtitles_burned?: boolean;
  tracks?: Array<{ language: string | null }>;
};
const settingsOf = (media: ProjectMedia | undefined) => (media?.sidecar?.settings ?? {}) as Settings;
/** A share copy plays the film it was made from. */
const sourceOf = (media: ProjectMedia) => (media.sidecar as { delivery?: { source?: string } } | null)?.delivery?.source ?? null;

async function srtBeside(root: string, relative: string): Promise<boolean> {
  return resolveProjectPath(root, relative)
    .then(stat)
    .then(
      (info) => info.isFile(),
      () => false,
    );
}

function filmsOf(scan: ScannedProject): ProjectMedia[] {
  return scan.exports.filter((media) => media.kind === "video").sort((a, b) => b.modifiedMs - a.modifiedMs);
}

/** Every film in exports/, newest first, with the subtitles that travel beside it and its open notes. */
export async function listDrafts(root: string) {
  const scan = await scanProject(root);
  const films = filmsOf(scan);
  const notes = await readNotes(root);
  const cutAt = await resolveNewProjectPath(root, CUT_FILE)
    .then(stat)
    .then(
      (info) => info.mtimeMs,
      () => null,
    );
  const exports = await Promise.all(
    films.map(async (media) => {
      const source = sourceOf(media);
      const origin = films.find((film) => film.path === source) ?? media;
      const settings = settingsOf(origin);
      const info = await resolveProjectPath(root, media.path).then(stat);
      const stem = origin.path.replace(/\.[^./]+$/, "");
      const tracks = settings.tracks ?? [];
      const files = tracks.length
        ? tracks.flatMap((track) =>
            track.language ? [{ language: track.language as string | null, path: `${stem}.${track.language}.srt` }] : [],
          )
        : [{ language: settings.language ?? null, path: `${stem}.srt` }];
      const subtitles: typeof files = [];
      for (const file of files) if (await srtBeside(root, file.path)) subtitles.push(file);
      const own = notes.filter((note) => note.export === media.path);
      return {
        path: media.path,
        media_id: mediaId(scan.project!.id, media),
        created_at: media.sidecar?.created_at ?? new Date(media.modifiedMs).toISOString(),
        duration_s:
          media.sidecar?.duration_s ??
          (await probeVideoAsync(await resolveProjectPath(root, media.path)).catch(() => null))?.duration_s ??
          null,
        resolution: media.sidecar?.resolution ?? null,
        size_bytes: info.size,
        scene_id: settings.scene_id ?? null,
        languages: tracks.length ? tracks.flatMap((track) => track.language ?? []) : settings.language ? [settings.language] : [],
        share_copy_of: source,
        /** Burned ones are part of the picture; the files beside it can be shown over it or not. */
        subtitles: { burned: settings.subtitles_burned ?? settings.subtitles === true, files: subtitles },
        cut_changed: cutAt !== null && cutAt > media.modifiedMs,
        notes: own.length,
        open_notes: own.filter((note) => !note.done).length,
      };
    }),
  );
  return { exports };
}

/** The subtitle lines beside a draft, to show over it. */
export async function draftSubtitles(root: string, relative: string) {
  if (!/^exports\/[^/]+\.srt$/i.test(relative)) throw refused("Name an .srt in exports/, as list_exports gives it.");
  let text: string;
  try {
    text = await readFile(await resolveProjectPath(root, relative), "utf8");
  } catch {
    throw notFound(`${relative} is not in this project.`);
  }
  return { path: relative, lines: parseSrt(text) };
}

/** The item a time in a film falls in, and the second of its file it shows there. A dissolve's overlap belongs to the item coming in. */
function itemAt(placed: Array<PlacedItem & { in_s?: number; speed?: number }>, at: number) {
  const found = placed.filter((item) => at >= item.start_s - 1e-3 && at < item.start_s + item.duration_s + 1e-3).at(-1);
  return found
    ? {
        item_id: found.item_id,
        path: found.path,
        source_s: round((found.in_s ?? 0) + Math.max(0, at - found.start_s) * (found.speed ?? 1)),
      }
    : null;
}

const placedNow = (timeline: Timeline) =>
  timeline.items.map((item) => {
    const edit = item.edit as { in_s?: number; speed?: number };
    return {
      item_id: item.item_id,
      path: item.path,
      start_s: item.start_s,
      duration_s: item.duration_s,
      in_s: edit.in_s,
      speed: edit.speed,
      label: item.label,
      shot_id: item.shot_id,
    };
  });

/** Where in the cut as it is now a pinned moment plays: its own item, else another that shows that second of the same file. */
function nowInCut(moment: { item_id: string; path: string | null; source_s: number }, timeline: Timeline) {
  const items = placedNow(timeline);
  const at = (item: (typeof items)[number]) => item.start_s + (moment.source_s - (item.in_s ?? 0)) / (item.speed ?? 1);
  const inside = (item: (typeof items)[number]) => at(item) >= item.start_s - 1e-3 && at(item) <= item.start_s + item.duration_s + 1e-3;
  const own = items.find((item) => item.item_id === moment.item_id);
  const item = own ?? items.find((entry) => moment.path !== null && entry.path === moment.path && inside(entry));
  if (!item) return null;
  // A retake or a new trim keeps the item; the moment may lie outside what it now shows.
  const time = Math.max(item.start_s, Math.min(item.start_s + Math.max(0, item.duration_s - 0.04), at(item)));
  return { item_id: item.item_id, label: item.label, shot_id: item.shot_id, at_s: round(time), same_take: item.path === moment.path };
}

/** The cut item behind one moment of a draft; `approximate` when the draft records no placements, so its time is read on the cut as it is now. */
async function momentOf(root: string, scan: ScannedProject, relative: string, at: number, timeline: Timeline) {
  const media = filmsOf(scan).find((film) => film.path === relative);
  if (!media) throw notFound(`${relative} is not a film in exports/. list_exports names them.`);
  const origin = filmsOf(scan).find((film) => film.path === sourceOf(media)) ?? media;
  const settings = settingsOf(origin);
  if (settings.placed?.length) {
    return {
      moment: itemAt(
        settings.placed.map((item, index) => ({ ...item, in_s: settings.edit?.[index]?.in_s, speed: settings.edit?.[index]?.speed })),
        at,
      ),
      approximate: false,
    };
  }
  // One scene, or an edit that was not the cut's, has no place on the film's clock.
  if (settings.scene_id) return { moment: null, approximate: false };
  return { moment: itemAt(placedNow(timeline), at), approximate: true };
}

/** What of the cut plays at a time in a draft, and where that is in the cut now. */
export async function exportMoment(root: string, input: { export: string; at_s: number }) {
  const scan = await scanProject(root);
  const timeline = await resolveCut(root);
  const { moment, approximate } = await momentOf(root, scan, input.export, input.at_s, timeline);
  return { export: input.export, at_s: input.at_s, item: moment, cut: moment ? nowInCut(moment, timeline) : null, approximate };
}

/** The project's review notes, as written. */
export async function readNotes(root: string): Promise<ReviewNote[]> {
  let text: string;
  try {
    text = await readFile(await resolveNewProjectPath(root, REVIEW_NOTES_FILE), "utf8");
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
async function changeNotes<T>(root: string, projectId: string, change: (notes: ReviewNote[]) => Promise<T> | T): Promise<T> {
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

export async function addReviewNote(root: string, projectId: string, input: { export: string; at_s: number; text: string }) {
  const scan = await scanProject(root);
  const timeline = await resolveCut(root);
  const { moment, approximate } = await momentOf(root, scan, input.export, input.at_s, timeline);
  const note: ReviewNote = {
    id: randomUUID(),
    export: input.export,
    at_s: round(input.at_s),
    text: input.text.trim(),
    created_at: new Date().toISOString(),
    done: false,
    ...(moment ? { item: { ...moment, ...(approximate ? { approximate: true } : {}) } } : {}),
  };
  await changeNotes(root, projectId, (notes) => {
    notes.push(note);
  });
  return { ...note, cut: moment ? nowInCut(moment, timeline) : null };
}

export async function updateReviewNote(
  root: string,
  projectId: string,
  input: { note_id: string; text?: string; done?: boolean; reply?: string | null },
) {
  return changeNotes(root, projectId, (notes) => {
    const note = notes.find((entry) => entry.id === input.note_id);
    if (!note) throw notFound("No review note with that id. list_review_notes names them.");
    if (input.text !== undefined) note.text = input.text.trim();
    if (input.done !== undefined) note.done = input.done;
    if (input.reply === null) delete note.reply;
    else if (input.reply !== undefined) note.reply = input.reply.trim();
    return note;
  });
}

export async function removeReviewNote(root: string, projectId: string, noteId: string) {
  return changeNotes(root, projectId, (notes) => {
    const index = notes.findIndex((entry) => entry.id === noteId);
    if (index < 0) throw notFound("No review note with that id. list_review_notes names them.");
    notes.splice(index, 1);
    return { removed: noteId };
  });
}

/** The notes, oldest moment first within each draft, each with where it plays in the cut now. */
export async function listReviewNotes(root: string, input: { export?: string; open?: boolean }) {
  const notes = (await readNotes(root)).filter((note) => (!input.export || note.export === input.export) && (!input.open || !note.done));
  if (!notes.length) return { notes: [] };
  const [scan, timeline] = [await scanProject(root), await resolveCut(root)];
  const order = filmsOf(scan).map((film) => film.path);
  const rank = (note: ReviewNote) => {
    const at = order.indexOf(note.export);
    return at < 0 ? order.length : at;
  };
  return {
    notes: notes
      .sort((a, b) => rank(a) - rank(b) || a.at_s - b.at_s)
      .map((note) => ({ ...note, export_exists: order.includes(note.export), cut: note.item ? nowInCut(note.item, timeline) : null })),
  };
}
