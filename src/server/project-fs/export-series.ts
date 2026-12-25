import { stat } from "node:fs/promises";
import type Database from "better-sqlite3";
import { logWarn } from "../logs";
import { readCut, subtitlePaths } from "./cut";
import { editProject } from "./edit";
import { resolveProjectPath } from "./paths";
import { scanProject, type ProjectMedia, type ScannedProject } from "./scan";

/*
  One film's exports. A render of the whole film and a render of one scene
  are different films, and so are its language versions (a separate file per
  language, or one file with every language as tracks); each render's delivery copies (`<export>-<preset>.mp4`,
  sidecar `delivery.source`) and the .srt written beside it travel with it.
  Only files Valryn rendered (sidecar role `export`) take part: an imported
  file, an extracted soundtrack and a Tracks zip are never superseded.
*/

const sourceOf = (media: ProjectMedia) => (media.sidecar as { delivery?: { source?: unknown } } | null)?.delivery?.source;
/** A render of one scene, or a scene render of a stretch of the cut by its key (`scene_render.key`, its scenes' ids joined by +). */
const sceneOf = (media: ProjectMedia) =>
  (media.sidecar?.settings as { scene_render?: { key?: unknown } } | undefined)?.scene_render?.key ?? media.sidecar?.settings?.scene_id;
const versionOf = (media: ProjectMedia) => {
  const settings = media.sidecar?.settings as { language?: unknown; tracks?: Array<{ language?: unknown }> } | undefined;
  return settings?.tracks?.length
    ? `tracks:${settings.tracks.map((track) => track.language).join(",")}`
    : typeof settings?.language === "string"
      ? settings.language
      : "";
};
const madeAt = (media: ProjectMedia) => Date.parse(media.sidecar?.created_at ?? "") || media.modifiedMs;

/**
 * Exports a newer render of the same film replaces: in each film (the whole
 * film, or one scene, in one language version), every render but the newest
 * `keep`. A delivery copy goes with its render and is never listed here; one
 * whose render is gone stands in for it.
 */
export function supersededExports(scan: ScannedProject, keep = 1, only?: Set<string>): ProjectMedia[] {
  const films = new Map<string, ProjectMedia[]>();
  for (const media of scan.exports) {
    const key = filmOf(scan, media);
    if (key === null || (only && !only.has(key))) continue;
    films.set(key, [...(films.get(key) ?? []), media]);
  }
  return [...films.values()].flatMap((renders) => renders.sort((a, b) => madeAt(b) - madeAt(a)).slice(keep));
}

/** The film a render is of (the whole film or a scene, in one language version), or null for a file that is no render: imported, a delivery copy of one, a zip. */
export function filmOf(scan: ScannedProject, media: ProjectMedia): string | null {
  if (media.kind !== "video" || media.sidecar?.role !== "export") return null;
  const source = sourceOf(media);
  if (typeof source === "string" && scan.exports.some((other) => other.path === source)) return null;
  return `${typeof sceneOf(media) === "string" ? `scene:${sceneOf(media)}` : "film"}|${versionOf(media)}`;
}

/**
 * What goes to the Trash with an export: its delivery copies and the .srt
 * files written beside it (film.srt, or film.en.srt per language of a film with
 * tracks), except any the cut shows.
 */
export async function exportCompanions(
  root: string,
  scan: ScannedProject,
  exported: ProjectMedia,
  cutSubtitles: string[],
): Promise<string[]> {
  const copies = scan.exports.filter((media) => sourceOf(media) === exported.path).map((media) => media.path);
  const stem = exported.path.replace(/\.[^./]+$/, "");
  const tracks = (exported.sidecar?.settings as { tracks?: Array<{ language?: string }> } | undefined)?.tracks ?? [];
  const beside: string[] = [];
  for (const srt of [`${stem}.srt`, ...tracks.flatMap((track) => (track.language ? [`${stem}.${track.language}.srt`] : []))]) {
    if (
      !cutSubtitles.includes(srt) &&
      (await resolveProjectPath(root, srt)
        .then(stat)
        .then(
          (info) => info.isFile(),
          () => false,
        ))
    )
      beside.push(srt);
  }
  return [...copies, ...beside];
}

/** Renders of one film a finished export leaves in exports/: itself and the one before it, to compare or fall back on. */
export const EXPORTS_KEPT = 2;

/**
 * After an export finishes: every render of the films it `made` (its files,
 * one per language version) older than the newest EXPORTS_KEPT goes to the OS
 * Trash with its delivery copies and the .srt beside it (not one the cut
 * shows), as delete_export would. Renders of other films are left alone, and
 * a file that is no render (a Tracks zip) retires nothing. A render a queued
 * or running job names (`except` aside) stays, and so does one the Trash
 * refuses (a file open in a player): both are tried again after the next
 * export of that film. Never fails the export; returns the paths moved.
 */
export async function retireExports(
  root: string,
  projectId: string,
  db: Database.Database,
  made: string[],
  except?: string,
): Promise<string[]> {
  const scan = await scanProject(root);
  const films = new Set(
    scan.exports
      .filter((media) => made.includes(media.path))
      .map((media) => filmOf(scan, media))
      .filter((key): key is string => key !== null),
  );
  if (!films.size) return [];
  const retired = supersededExports(scan, EXPORTS_KEPT, films);
  if (!retired.length) return [];
  const active = (
    db
      .prepare("SELECT params_json FROM jobs WHERE project_id = ? AND status IN ('queued', 'running') AND id IS NOT ?")
      .all(projectId, except ?? null) as Array<{ params_json: string | null }>
  ).map((row) => row.params_json ?? "");
  const shown = await readCut(root).then(
    ({ cut }) => subtitlePaths(cut),
    () => [] as string[],
  );
  const moved: string[] = [];
  for (const media of retired) {
    if (active.some((params) => params.includes(media.path))) continue;
    const files = [media.path, ...(await exportCompanions(root, scan, media, shown))];
    try {
      editProject(projectId, db).trashFiles(files);
      moved.push(...files);
    } catch (error) {
      logWarn("ffmpeg", "An old export stays", error instanceof Error ? error.message : String(error));
    }
  }
  return moved;
}
