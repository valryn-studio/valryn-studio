import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { conflict, notFound, refused } from "../errors";
import { probeVideoAsync } from "../media/probe";
import { readTextSync } from "./atomic-write";
import { CUT_FILE, resolveCut, type Timeline } from "./cut";
import { editProject } from "./edit";
import { filmOf } from "./export-series";
import { reviewNotesSchema, type ReviewNote } from "./format";
import { parseSrt } from "./media-helpers";
import { mediaId } from "./model";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";
import { scanProject, type ProjectMedia, type ScannedProject } from "./scan";

/*
  The films in exports/ as drafts to watch, and the notes people leave on them.
  A note is pinned to a time in one draft, and to the cut item playing there
  when the draft was made, so it still points at the right shot after the cut
  changes. Until the user accepts it, a note is carried onto the newest render of
  the film, where its shot plays there, so a new export never leaves it behind.
  The notes are one file, review-notes.json, written only by these ops.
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
  scene_render?: { scenes?: string[] };
  language?: string;
  subtitles?: string | boolean | null;
  subtitles_burned?: boolean;
  tracks?: Array<{ language: string | null }>;
};
const settingsOf = (media: ProjectMedia | undefined) => (media?.sidecar?.settings ?? {}) as Settings;
/** A share copy plays the film it was made from. */
const sourceOf = (media: ProjectMedia) => (media.sidecar as { delivery?: { source?: string } } | null)?.delivery?.source ?? null;

/** The ids of the scenes a render of part of the film holds, or null for a whole film. */
function sceneIdsOf(media: ProjectMedia): string[] | null {
  const settings = settingsOf(media);
  if (settings.scene_render) return settings.scene_render.scenes ?? [];
  if (settings.scene_id) return [settings.scene_id];
  return media.path.startsWith("exports/scenes/") ? [] : null;
}
/** Those scenes as the project has them now, in story order; a deleted one is left out. */
const scenesOf = (scan: ScannedProject, media: ProjectMedia) => {
  const ids = sceneIdsOf(media);
  return (
    ids &&
    scan.scenes.flatMap((scene, index) =>
      ids.includes(scene.data.id) ? [{ id: scene.data.id, number: index + 1, name: scene.data.name }] : [],
    )
  );
};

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

/** When cut.json was last saved, or null without one. */
const cutChangedAt = (root: string) =>
  resolveNewProjectPath(root, CUT_FILE)
    .then(stat)
    .then(
      (info) => info.mtimeMs,
      () => null,
    );

/** Every film in exports/, newest first, with the subtitles that travel beside it and its open notes. */
export async function listDrafts(root: string, read?: ScannedProject) {
  const scan = read ?? (await scanProject(root));
  const films = filmsOf(scan);
  const notes = await readNotes(root);
  const cutAt = await cutChangedAt(root);
  // Only notes need the cut; one that cannot be read leaves the films listed.
  const timeline = notes.length ? await resolveCut(root, undefined, { scan }).catch(() => null) : null;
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
      const shown = notesOn(scan, media, notes, timeline).map(({ note }) => note);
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
        scenes: scenesOf(scan, origin),
        languages: tracks.length ? tracks.flatMap((track) => track.language ?? []) : settings.language ? [settings.language] : [],
        share_copy_of: source,
        /** Burned ones are part of the picture; the files beside it can be shown over it or not. */
        subtitles: { burned: settings.subtitles_burned ?? settings.subtitles === true, files: subtitles },
        cut_changed: cutAt !== null && cutAt > media.modifiedMs,
        newest: newestOfFilm(scan, media),
        notes: shown.length,
        open_notes: shown.filter((note) => !note.done).length,
        fixed_notes: shown.filter((note) => noteState(note) === "fixed").length,
      };
    }),
  );
  return { exports };
}

/** The subtitle lines beside a draft, to show over it. */
export async function draftSubtitles(root: string, relative: string) {
  if (!/^exports\/(scenes\/)?[^/]+\.srt$/i.test(relative)) throw refused("Name an .srt in exports/, as list_exports gives it.");
  let text: string;
  try {
    text = readTextSync(await resolveProjectPath(root, relative));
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

type Moment = { item_id: string; path: string | null; source_s: number };
type Placed = PlacedItem & { in_s?: number; speed?: number };

/** Where among placed items a pinned moment plays: its own item, else another that shows that second of the same file. */
function findMoment<T extends Placed>(moment: Moment, items: T[]) {
  const at = (item: T) => item.start_s + (moment.source_s - (item.in_s ?? 0)) / (item.speed ?? 1);
  const inside = (item: T) => at(item) >= item.start_s - 1e-3 && at(item) <= item.start_s + item.duration_s + 1e-3;
  const own = items.find((item) => item.item_id === moment.item_id);
  const item = own ?? items.find((entry) => moment.path !== null && entry.path === moment.path && inside(entry));
  if (!item) return null;
  // A retake or a new trim keeps the item; the moment may lie outside what it now shows.
  const time = Math.max(item.start_s, Math.min(item.start_s + Math.max(0, item.duration_s - 0.04), at(item)));
  return { item, at_s: round(time), same_take: item.path === moment.path };
}

/** Where in the cut as it is now a pinned moment plays. */
function nowInCut(moment: Moment, timeline: Timeline) {
  const found = findMoment(moment, placedNow(timeline));
  return (
    found && {
      item_id: found.item.item_id,
      label: found.item.label,
      shot_id: found.item.shot_id,
      at_s: found.at_s,
      same_take: found.same_take,
    }
  );
}

/** The film a draft shows: a share copy's own film, else itself. */
const originOf = (scan: ScannedProject, media: ProjectMedia) => filmsOf(scan).find((film) => film.path === sourceOf(media)) ?? media;

/** The items on a draft's clock; `approximate` when it records no placements, so the cut as it is now stands in. */
function placedIn(scan: ScannedProject, media: ProjectMedia, timeline: Timeline | null): { items: Placed[]; approximate: boolean } {
  const origin = originOf(scan, media);
  const settings = settingsOf(origin);
  if (settings.placed?.length)
    return {
      items: settings.placed.map((item, index) => ({ ...item, in_s: settings.edit?.[index]?.in_s, speed: settings.edit?.[index]?.speed })),
      approximate: false,
    };
  // One scene, or an edit that was not the cut's, has no place on the film's clock.
  if (sceneIdsOf(origin)) return { items: [], approximate: false };
  return { items: timeline ? placedNow(timeline) : [], approximate: true };
}

/** The cut item behind one moment of a draft. */
function momentOf(scan: ScannedProject, relative: string, at: number, timeline: Timeline) {
  const media = filmsOf(scan).find((film) => film.path === relative);
  if (!media) throw notFound(`${relative} is not a film in exports/. list_exports names them.`);
  const { items, approximate } = placedIn(scan, media, timeline);
  return { moment: itemAt(items, at), approximate };
}

/** Open until the change is made, fixed until the user agrees, then accepted. */
export const noteState = (note: Pick<ReviewNote, "done" | "accepted">) => (note.accepted ? "accepted" : note.done ? "fixed" : "open");

/** Whether no newer render of the same film (the whole film or the same scenes, in one language version) is there. */
function newestOfFilm(scan: ScannedProject, media: ProjectMedia): boolean {
  const origin = originOf(scan, media);
  const film = filmOf(scan, origin);
  return film !== null && filmsOf(scan).find((other) => filmOf(scan, other) === film) === origin;
}

/**
 * The notes a draft shows, each with where it plays there: those written on it
 * and, on the newest render of a film, those not yet accepted from older or
 * deleted films. A scene render takes only the ones whose shot it holds; a
 * whole film also shows one whose shot is gone, with no place (`at` null).
 */
function notesOn(scan: ScannedProject, media: ProjectMedia, notes: ReviewNote[], timeline: Timeline | null) {
  const films = filmsOf(scan);
  const origin = originOf(scan, media);
  const newest = newestOfFilm(scan, media);
  const { items } = placedIn(scan, media, timeline);
  return notes.flatMap((note) => {
    const from = films.find((film) => film.path === note.export);
    const source = from && originOf(scan, from);
    if (note.export === media.path || source === origin) return [{ note, carried: false, at: { at_s: note.at_s, same_take: true } }];
    if (!newest || note.accepted || (source && films.indexOf(source) < films.indexOf(origin))) return [];
    const found = note.item ? findMoment(note.item, items) : null;
    if (!found && sceneIdsOf(origin)) return [];
    return [{ note, carried: true, at: found && { at_s: found.at_s, same_take: found.same_take } }];
  });
}

/** What of the cut plays at a time in a draft, and where that is in the cut now. */
export async function exportMoment(root: string, input: { export: string; at_s: number }, read?: ScannedProject) {
  const scan = read ?? (await scanProject(root));
  const timeline = await resolveCut(root, undefined, { scan });
  const { moment, approximate } = momentOf(scan, input.export, input.at_s, timeline);
  return { export: input.export, at_s: input.at_s, item: moment, cut: moment ? nowInCut(moment, timeline) : null, approximate };
}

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

/** How near two notes with the same words are one note written twice. */
const SAME_MOMENT_S = 1;

/**
 * Add a note, unless the film already shows one with the same words at that
 * moment (its own, or one carried onto it). An accepted one is finished with,
 * so the same thing going wrong again can be noted again.
 */
export async function addReviewNote(root: string, projectId: string, input: { export: string; at_s: number; text: string }) {
  const scan = await scanProject(root);
  const timeline = await resolveCut(root, undefined, { scan });
  const { moment, approximate } = momentOf(scan, input.export, input.at_s, timeline);
  const note: ReviewNote = {
    id: randomUUID(),
    export: input.export,
    at_s: round(input.at_s),
    text: input.text.trim(),
    created_at: new Date().toISOString(),
    done: false,
    accepted: false,
    ...(moment ? { item: { ...moment, ...(approximate ? { approximate: true } : {}) } } : {}),
  };
  const media = filmsOf(scan).find((film) => film.path === input.export)!;
  await changeNotes(root, projectId, (notes) => {
    const twin = notesOn(scan, media, notes, timeline).find(
      (shown) => !shown.note.accepted && shown.note.text === note.text && shown.at && Math.abs(shown.at.at_s - note.at_s) <= SAME_MOMENT_S,
    );
    if (twin) throw Object.assign(new Error("That note is already on this film at this moment."), { status: 409, note_id: twin.note.id });
    notes.push(note);
  });
  return { ...note, cut: moment ? nowInCut(moment, timeline) : null };
}

export async function updateReviewNote(
  root: string,
  projectId: string,
  input: { note_id: string; text?: string; done?: boolean; accepted?: boolean; reply?: string | null; follow_up?: string },
) {
  if (input.follow_up !== undefined && (input.done || input.accepted || input.reply))
    throw refused("follow_up sends the note back, so it takes no done, accepted or reply.");
  if (input.accepted && input.done === false) throw refused("A note that is not done cannot be accepted.");
  return changeNotes(root, projectId, (notes) => {
    const note = notes.find((entry) => entry.id === input.note_id);
    if (!note) throw notFound("No review note with that id. list_review_notes names them.");
    if (input.text !== undefined) note.text = input.text.trim();
    const setDone = (done: boolean) => {
      if (done && !note.done) note.done_at = new Date().toISOString();
      if (!done) {
        delete note.done_at;
        note.accepted = false;
      }
      note.done = done;
    };
    if (input.done !== undefined) setDone(input.done);
    if (input.accepted !== undefined) {
      if (input.accepted) setDone(true);
      note.accepted = input.accepted;
    }
    if (input.follow_up !== undefined) {
      const sent = { text: input.follow_up.trim(), at: new Date().toISOString(), ...(note.reply ? { reply: note.reply } : {}) };
      note.follow_ups = [...(note.follow_ups ?? []), sent];
      delete note.reply;
      setDone(false);
    }
    if (input.reply === null) delete note.reply;
    else if (input.reply !== undefined) note.reply = input.reply.trim();
    return note;
  });
}

/** Accept several fixes at once, or take that back (each is then fixed, not checked, again): all of them, or none when one is gone. */
export async function acceptReviewNotes(root: string, projectId: string, ids: string[], accepted: boolean) {
  return changeNotes(root, projectId, (notes) => {
    const chosen = [...new Set(ids)].map((id) => {
      const note = notes.find((entry) => entry.id === id);
      if (!note) throw notFound(`No review note ${id}. list_review_notes names them. Nothing was changed.`);
      if (!note.done) throw conflict(`Review note ${id} is open, not fixed. Nothing was changed.`);
      return note;
    });
    for (const note of chosen) note.accepted = accepted;
    return { notes: chosen };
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

/** What a note was written about, to put beside the newer film: that film, or once it is gone the take that played there. */
async function beforeOf(root: string, scan: ScannedProject, note: ReviewNote) {
  if (filmsOf(scan).some((film) => film.path === note.export)) return { path: note.export, at_s: note.at_s };
  const take = note.item?.path;
  if (!take || !/\.(mp4|mov|webm)$/i.test(take)) return null;
  return resolveProjectPath(root, take)
    .then(stat)
    .then(
      () => ({ path: take, at_s: note.item!.source_s }),
      () => null,
    );
}

/**
 * The notes with their state and where each plays in the cut now. With
 * `export`, those that film shows (`notesOn`), by their time in it; else every
 * note, oldest moment first within each film.
 */
export async function listReviewNotes(root: string, input: { export?: string; open?: boolean }, read?: ScannedProject) {
  const all = await readNotes(root);
  if (!all.length) return { notes: [] };
  const scan = read ?? (await scanProject(root));
  const timeline = await resolveCut(root, undefined, { scan });
  const order = filmsOf(scan).map((film) => film.path);
  const rank = (note: ReviewNote) => {
    const at = order.indexOf(note.export);
    return at < 0 ? order.length : at;
  };
  const common = (note: ReviewNote) => ({
    ...note,
    state: noteState(note),
    export_exists: order.includes(note.export),
    cut: note.item ? nowInCut(note.item, timeline) : null,
  });
  const wanted = (note: ReviewNote) => !input.open || !note.done;
  const film = input.export ? filmsOf(scan).find((media) => media.path === input.export) : undefined;
  if (input.export && film) {
    const cutAt = await cutChangedAt(root);
    const made = Date.parse(film.sidecar?.created_at ?? "") || film.modifiedMs;
    const shown = notesOn(scan, film, all, timeline).filter(({ note }) => wanted(note));
    shown.sort((a, b) => (a.at?.at_s ?? 1e9) - (b.at?.at_s ?? 1e9));
    return {
      notes: await Promise.all(
        shown.map(async ({ note, carried, at }) => ({
          ...common(note),
          carried,
          at,
          // Marked fixed, but after this film was made and in a cut saved since: the film does not show it yet.
          fixed_after: !!note.done_at && Date.parse(note.done_at) > made && cutAt !== null && cutAt > film.modifiedMs,
          before: carried ? await beforeOf(root, scan, note) : null,
        })),
      ),
    };
  }
  return {
    notes: all
      .filter((note) => wanted(note) && (!input.export || note.export === input.export))
      .sort((a, b) => rank(a) - rank(b) || a.at_s - b.at_s)
      .map(common),
  };
}
