import Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { conflict, notFound, refused } from "../errors";
import { editProject } from "../project-fs/edit";
import { assigned } from "./media-library";

/* Moving a video or audio file between the folder that owns it, unassigned/ and the cut. */

/**
 * Move a take, speech clip, or other video/audio out of its shot, asset, or
 * scene folder into unassigned/. Nothing is deleted. A pin or a
 * favorite that named it is cleared, since it no longer belongs there.
 */
export function unassignGeneration(generationId: string, projectId: string, db?: Database.Database, _resync = true): boolean {
  const targetDb = db || getDb();
  const editor = editProject(projectId, targetDb);
  const generation = editor.model.generations.find((item) => item.id === generationId);
  if (!generation || !assigned(generation)) return false;
  // The file moves first: a move that is refused (a locked file, a cut.json that does not read) leaves its pin and favorite as they were.
  const landed = editor.moveMedia(generationId, `unassigned/${generation.media_kind === "video" ? "videos" : "audio"}`);
  editProject(projectId, targetDb).repointMedia(landed, null);
  editProject(projectId, targetDb).updateSidecar(generationId, { favorite: undefined });
  return true;
}

/** A folder name inside cut/audio/ for sorting, such as score or narration: one plain segment. */
function cutSubfolder(name: string | null | undefined): string {
  const trimmed = name?.trim();
  if (!trimmed) return "cut/audio";
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,63}$/u.test(trimmed) || trimmed.endsWith(".")) {
    throw refused("A cut folder is one plain name, such as score or narration.");
  }
  return `cut/audio/${trimmed}`;
}

/**
 * Add unassigned audio to the cut: move each file from unassigned/audio/ into
 * cut/audio/ (or a sorting folder inside it). Cues in cut.json that play it
 * follow it. Audio another folder owns, and voices, are refused, never moved.
 */
export function assignCutAudio(
  projectId: string,
  generationIds: string[],
  db?: Database.Database,
  subfolder?: string | null,
): Array<{ id: string; from: string; to: string }> {
  const targetDb = db || getDb();
  const folder = cutSubfolder(subfolder);
  const model = editProject(projectId, targetDb).model;
  const items = generationIds.map((id) => {
    const generation = model.generations.find((item) => item.id === id);
    if (!generation || generation.media_kind !== "audio") throw notFound("Audio file not found in this project.");
    if (!generation.in_cut && !generation.path.startsWith("unassigned/audio/")) {
      throw conflict(`${generation.path} belongs to another folder. Only unassigned audio can be added to the cut.`);
    }
    return generation;
  });
  const moved: Array<{ id: string; from: string; to: string }> = [];
  for (const generation of items) {
    const to = editProject(projectId, targetDb).moveMedia(generation.id, folder);
    moved.push({ id: generation.id, from: generation.path, to });
  }
  return moved;
}

export function unassignGenerations(generationIds: string[], projectId: string, db?: Database.Database): number {
  let count = 0;
  for (const id of generationIds) if (unassignGeneration(id, projectId, db)) count++;
  return count;
}
