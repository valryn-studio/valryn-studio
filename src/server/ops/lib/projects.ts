import { readFile, realpath, rename, stat } from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import {
  assertProjectLocation,
  createProjectFolder,
  getProjectRoot,
  listProjectRoots,
  registerProjectRoot,
  unregisterProjectRoot,
} from "../../project-fs/registry";
import { resolveProjectPath } from "../../project-fs/paths";
import { once } from "../../project-fs/read-once";
import { projectSchema } from "../../project-fs/format";
import { parseProjectJson } from "../../project-fs/json";
import { projectRecord, sharedIds } from "../../project-fs/model";
import { folderMediaPath, projectSummary, sceneViews, shotViews, assetViews, mediaCounts } from "../../project-fs/adapter";
import { projectGlance } from "../../project-fs/glance";
import { scanProject, currentTake, currentSpeech, effectiveFavorite, type ProjectMedia, type ScannedProject } from "../../project-fs/scan";
import { downstreamFromChildren, sidecarParentPaths } from "../../project-fs/lineage";
import { closeProjectWatcher } from "../../project-fs/watch";
import { updateProject } from "../../db/accessors/projects";
import { validateProject } from "../../project-fs/validate";
import { cleanVersions, effectsVersions, readCut, resolveCut, subtitlePaths } from "../../project-fs/cut";
import { findTake } from "../../project-fs/assembly/plan";
import { exportCompanions, supersededExports, unacceptedNoteExports } from "../../project-fs/export-series";
import { conflict, notFound, refused } from "../../errors";
import { reviewPassed } from "../../../media/review";

/** A project argument is an ID or the exact root of a registered project. */
export async function registeredRoot(project: string, db: Database.Database): Promise<string> {
  const byId = getProjectRoot(project, db);
  if (byId) {
    const actual = await realpath(byId.absolute_path).catch(() => null);
    if (
      !actual ||
      (process.platform === "win32" ? actual.toLowerCase() !== byId.absolute_path.toLowerCase() : actual !== byId.absolute_path)
    )
      throw conflict("Project folder moved or changed.");
    return actual;
  }
  if (!path.isAbsolute(project)) throw notFound("Project is not registered.");
  const actual = await realpath(project).catch(() => null);
  const found =
    actual &&
    listProjectRoots(db).find((entry) =>
      process.platform === "win32" ? entry.absolute_path.toLowerCase() === actual.toLowerCase() : entry.absolute_path === actual,
    );
  if (!found) throw notFound("Project is not registered.");
  return found.absolute_path;
}

async function describeProjection(
  project: string,
  db: Database.Database,
  options: {
    scene?: string;
    asset?: string;
    detail?: "summary" | "full";
    sections?: string[];
  } = {},
) {
  const scan = await scanProject(await registeredRoot(project, db));
  if (!scan.project) throw refused("Project folder is invalid.");
  const summary = await projectSummary(scan);
  if (summary) delete (summary as { script_text?: string | null }).script_text;
  if (options.scene && options.asset) throw refused("Choose a scene or an asset, not both.");
  if (options.scene) {
    const scene = sceneViews(scan).find((entry) => entry.id === options.scene);
    if (!scene) throw notFound("Scene not found in this project. Pass the `id` from its scene.json, not a number or folder name.");
    const scanned = scan.scenes.find((entry) => entry.data.id === scene.id)!;
    return { project: summary, scenes: [{ ...scene, missing: missingWork(scanned.shots) }], shots: shotViews(scan, scene.id) };
  }
  if (options.asset) {
    const asset = assetViews(scan).find((entry) => entry.id === options.asset);
    if (!asset) throw notFound("Asset not found in this project. Pass the `id` from its JSON file, not its name or folder.");
    return { project: summary, assets: [asset] };
  }
  if (options.detail !== "full")
    return {
      project: summary,
      assets: [...scan.characters, ...scan.locations, ...scan.objects].map((asset) => {
        const favorite = effectiveFavorite(asset);
        return {
          id: asset.data.id,
          name: asset.data.name,
          has_sheet: asset.media.some((media) => media.kind === "image"),
          favorite_id: favorite?.sidecar?.id ?? favorite?.path ?? null,
        };
      }),
      scenes: scan.scenes.map((scene) => ({
        id: scene.data.id,
        title: scene.data.name,
        shot_count: scene.shots.length,
        // Only generated storyboards and speech count; extracted frames and tracks do not.
        storyboard_count: scene.shots.filter((shot) =>
          shot.media.some((media) => media.kind === "image" && media.path.startsWith(`${shot.path}/storyboards/`)),
        ).length,
        take_count: scene.shots.filter((shot) => currentTake(shot)).length,
        speech_count: scene.shots.filter((shot) => currentSpeech(shot)).length,
        pinned: scene.shots
          .filter((shot) => shot.data.pinned_take)
          .map((shot) => {
            const take = currentTake(shot);
            return { shot_id: shot.data.id, take_id: take?.sidecar?.id ?? take?.path ?? null };
          }),
        missing: Object.fromEntries(Object.entries(missingWork(scene.shots)).map(([step, list]) => [step, list.length])),
      })),
      media_counts: mediaCounts(scan),
      issues: scan.issues,
      // The summary leaves shots out unless they are asked for; then every shot, paged like the rest.
      ...(options.sections?.includes("shots") ? { shots: shotViews(scan) } : {}),
    };
  return {
    project: summary,
    scenes: sceneViews(scan),
    shots: shotViews(scan),
    assets: assetViews(scan),
    media_counts: mediaCounts(scan),
    issues: scan.issues,
  };
}

/**
 * What each step of the working order still lacks, by shot, so an agent can see
 * what is left without reading every shot.json. Only non-empty steps are listed;
 * the project summary counts them, a scene-scoped read names the shots.
 */
function missingWork(shots: ScannedProject["scenes"][number]["shots"]) {
  const steps: Record<"storyboard" | "conditioning" | "video_prompt" | "take", Array<{ id: string; folder: string }>> = {
    storyboard: [],
    conditioning: [],
    video_prompt: [],
    take: [],
  };
  for (const shot of shots) {
    const ref = { id: shot.data.id, folder: path.posix.basename(shot.path) };
    if (!shot.media.some((media) => media.kind === "image" && media.path.startsWith(`${shot.path}/storyboards/`)))
      steps.storyboard.push(ref);
    if (!shot.data.conditioning) steps.conditioning.push(ref);
    if (!shot.data.video_prompt?.trim()) steps.video_prompt.push(ref);
    if (!currentTake(shot)) steps.take.push(ref);
  }
  return Object.fromEntries(Object.entries(steps).filter(([, list]) => list.length));
}

export type DescribeCollection = "scenes" | "shots" | "assets" | "issues";
export const DESCRIBE_COLLECTIONS: readonly DescribeCollection[] = ["scenes", "shots", "assets", "issues"];
export const DESCRIBE_LIMITS = { summary: 20, full: 10, max: 100 } as const;
export interface DescribePage {
  total: number;
  offset: number;
  limit: number;
  next_offset: number | null;
}

/*
  Fields the app's views carry that an agent never needs from describe_project: the project
  id on every row, a JSON-string copy of `intent`, and thumbnail URLs that are
  the media URL plus a query. Removing them changes no value an agent can read.
*/
const TRANSPORT_OMIT = new Set([
  "project_id",
  "intent_json",
  "thumb_path",
  "primary_thumb_path",
  "modified_ms",
  "primary_thumb_modified_ms",
]);

function compact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compact);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !TRANSPORT_OMIT.has(key))
      .map(([key, entry]) => [key, compact(entry)]),
  );
}

function pick(rows: unknown[], fields: string[] | undefined): unknown[] {
  if (!fields) return rows;
  const keep = new Set(["id", ...fields]);
  return rows.map((row) => Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([field]) => keep.has(field))));
}

/** Each collection pages with its own offset; sections and fields are selected before transport. */
export async function describeRegisteredProject(
  project: string,
  db: Database.Database,
  options: {
    scene?: string;
    asset?: string;
    detail?: "summary" | "full";
    sections?: Array<"project" | DescribeCollection | "media_counts">;
    shot_fields?: string[];
    asset_fields?: string[];
    offsets?: Partial<Record<DescribeCollection, number>>;
    limit?: number;
  } = {},
): Promise<Record<string, any> & { pagination: Partial<Record<DescribeCollection, DescribePage>> }> {
  const result = compact(await describeProjection(project, db, options)) as Record<string, unknown>;
  const limit = options.limit ?? (options.detail === "full" ? DESCRIBE_LIMITS.full : DESCRIBE_LIMITS.summary);
  if (!Number.isInteger(limit) || limit < 1 || limit > DESCRIBE_LIMITS.max)
    throw refused(`Invalid page: limit must be 1–${DESCRIBE_LIMITS.max}.`);
  for (const [key, offset] of Object.entries(options.offsets ?? {})) {
    if (!DESCRIBE_COLLECTIONS.includes(key as DescribeCollection)) throw refused(`Unknown collection to page: ${key}.`);
    if (!Number.isInteger(offset) || offset! < 0) throw refused("Invalid page: offsets must be nonnegative integers.");
  }
  const pagination: Partial<Record<DescribeCollection, DescribePage>> = {};
  for (const key of Object.keys(result)) {
    if (options.sections && !options.sections.includes(key as NonNullable<typeof options.sections>[number])) {
      delete result[key];
      continue;
    }
    const value = result[key];
    if (!Array.isArray(value)) continue;
    const collection = key as DescribeCollection;
    const offset = options.offsets?.[collection] ?? 0;
    pagination[collection] = { total: value.length, offset, limit, next_offset: offset + limit < value.length ? offset + limit : null };
    const page = value.slice(offset, offset + limit);
    result[key] =
      collection === "shots" ? pick(page, options.shot_fields) : collection === "assets" ? pick(page, options.asset_fields) : page;
  }
  return { ...result, pagination };
}

export async function validateRegisteredProject(project: { root: string; id: string }, db: Database.Database) {
  const issues = await validateProject(await registeredRoot(project.root, db));
  // Shared ids are not a problem in the folder: every op looks them up in its own project.
  return { valid: issues.length === 0, issues, shared_ids: sharedIds(project.id, db) };
}

/**
 * The Projects page's list: each registration, its valryn.json and a glance
 * from a few folder listings (cover, scene and character counts, last
 * export), nothing deeper. Reading every folder's scenes and media for a list
 * of names grows with every project; describe_project reads one project in full.
 */
export async function listFilmProjects(db: Database.Database) {
  return Promise.all(
    listProjectRoots(db).map(async (entry) => {
      const registration = { absolute_path: entry.absolute_path, last_opened_at: entry.last_opened_at };
      const unavailable = {
        id: entry.project_id,
        name: entry.name || path.basename(entry.absolute_path),
        ...registration,
        unavailable: true,
      };
      try {
        const source = await resolveProjectPath(entry.absolute_path, "valryn.json");
        const file = projectSchema.parse(parseProjectJson(await readFile(source, "utf8")));
        if (file.id !== entry.project_id) return unavailable;
        const { script_text: _script, narrator: _narrator, ...record } = projectRecord(file, null);
        const glance = await projectGlance(entry.absolute_path);
        return { ...record, ...registration, ...glance, cover: glance.cover ? folderMediaPath(entry.project_id, glance.cover) : null };
      } catch {
        return unavailable;
      }
    }),
  );
}

export async function openFilmProject(projectPath: string, db: Database.Database) {
  if (!path.isAbsolute(projectPath)) throw refused("Project folder must be absolute.");
  const actual = await realpath(projectPath);
  assertProjectLocation(actual);
  const issues = await validateProject(actual);
  const errors = issues.filter((issue) => issue.severity !== "warning");
  const warnings = issues.filter((issue) => issue.severity === "warning");
  if (errors.length) return { opened: false, issues: errors, ...(warnings.length ? { warnings } : {}) };
  // Registration writes the agent files and schemas that are missing.
  const registration = await registerProjectRoot(actual, db);
  return {
    opened: true,
    project_id: registration.project_id,
    name: registration.name,
    issues: [],
    ...(warnings.length ? { warnings } : {}),
  };
}

function activeJobCount(projectId: string, db: Database.Database): number {
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND status IN ('queued', 'running')`).get(projectId) as { n: number }
  ).n;
}

/** Canceled jobs whose provider cancel recovery has not yet confirmed; only their rows let it send one. */
function pendingCancelCount(projectId: string, db: Database.Database): number {
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE project_id = ? AND status = 'canceled' AND remote_id IS NOT NULL`).get(projectId) as {
      n: number;
    }
  ).n;
}

/**
 * Remove in the app: Valryn forgets the project, with its jobs and activity;
 * the folder and its files stay. A project whose folder is missing can still
 * be forgotten, by its id.
 */
export async function unregisterFilmProject(project: { id: string; root: string }, db: Database.Database) {
  if (activeJobCount(project.id, db)) throw conflict("This project has queued or running jobs. Cancel or finish them first.");
  if (pendingCancelCount(project.id, db))
    throw conflict("A canceled job of this project is still being stopped at its provider. Try again once the queue shows it stopped.");
  if (!(await unregisterProjectRoot(project.id, db))) throw notFound("Project is not registered.");
  return { unregistered: true, project_id: project.id, path: project.root, folder_preserved: true };
}

/** Rename the project and its folder in the same parent, keeping it registered. */
export async function renameFilmProject(project: string, name: string, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const entry = listProjectRoots(db).find((item) => item.absolute_path === root)!;
  const next = name.trim();
  if (!next || next === "." || next === ".." || /[<>:"/\\|?*\u0000-\u001f]/.test(next) || next.endsWith(".")) {
    throw refused("Choose a folder name without path separators or Windows reserved characters.");
  }
  if (activeJobCount(entry.project_id, db)) throw conflict("This project has queued or running jobs. Cancel or finish them first.");
  const target = path.join(path.dirname(root), next);
  const sameFolder = target.toLowerCase() === root.toLowerCase();
  if (
    !sameFolder &&
    (await stat(target).then(
      () => true,
      () => false,
    ))
  )
    throw conflict("A folder with that name already exists.");
  assertProjectLocation(target);
  // The watcher holds the folder open on Windows; registration reopens it.
  closeProjectWatcher(entry.project_id);
  if (target !== root) await rename(root, target);
  const registration = await registerProjectRoot(target, db);
  updateProject(entry.project_id, { name: next }, db);
  db.prepare("UPDATE project_roots SET name = ? WHERE project_id = ?").run(next, entry.project_id);
  return { renamed: true, project_id: entry.project_id, name: next, path: registration.absolute_path, previous_path: root };
}

/** Project-relative paths a shot's conditioning names. */
export function conditioningPaths(shot: { path: string; data: { conditioning?: any } }): string[] {
  const conditioning = shot.data.conditioning;
  if (!conditioning) return [];
  const paths: string[] =
    conditioning.mode === "references"
      ? conditioning.references
      : conditioning.mode === "start_end"
        ? [conditioning.start, conditioning.end]
        : [conditioning.start];
  return paths.filter(Boolean).flatMap((entry) => [entry, path.posix.normalize(path.posix.join(shot.path, entry))]);
}

/**
 * Every file the cut's sound draws on, as get_cut shows it: each item's and
 * cue's source, the file it plays, and that source's clean and effects
 * versions (switching `voice` plays them, so they are in use too). A cue the
 * timeline drops (its file does not probe) still holds its versions. A cut.json
 * that does not read names nothing safely, so `purpose` is refused instead.
 */
export async function cutSoundPaths(
  root: string,
  scan: ScannedProject,
  purpose: string,
): Promise<{ paths: Set<string>; timeline: Awaited<ReturnType<typeof resolveCut>> }> {
  let timeline: Awaited<ReturnType<typeof resolveCut>>;
  try {
    timeline = await once(`timeline:${root}`, () => resolveCut(root, undefined, { all: true }));
  } catch (error) {
    throw refused(`cut.json must read before ${purpose}: ${(error as Error).message}`);
  }
  const paths = new Set<string>();
  for (const clip of [...timeline.items, ...timeline.cues]) {
    for (const entry of [clip.path, clip.sound?.path, clip.sound?.clean_path, clip.sound?.effects_path]) if (entry) paths.add(entry);
  }
  const [clean, effects] = [cleanVersions(scan), effectsVersions(scan)];
  for (const cue of (await readCut(root)).cut.cues) {
    for (const entry of [cue.path, clean.get(cue.path), effects.get(cue.path)]) if (entry) paths.add(entry);
  }
  return { paths, timeline };
}

/**
 * Paths something in the project uses besides a selection: a shot's
 * conditioning, cut.json's takes, cues and the clean and effects versions they
 * play, layer clips, backdrops and subtitles, and the voices a character or
 * the project speaks in.
 */
async function usedPaths(root: string, scan: ScannedProject, purpose = "unused media can be listed"): Promise<Set<string>> {
  const used = new Set<string>();
  for (const shot of scan.scenes.flatMap((scene) => scene.shots)) for (const entry of conditioningPaths(shot)) used.add(entry);
  for (const voice of [scan.project?.narrator, ...scan.characters.map((character) => character.data.qwen_voice)]) {
    const reference = (voice as { reference_audio?: string } | null | undefined)?.reference_audio;
    if (reference) used.add(reference);
  }
  for (const character of scan.characters) {
    if (character.data.face_source) used.add(character.data.face_source);
  }
  const { paths } = await cutSoundPaths(root, scan, purpose);
  for (const entry of paths) used.add(entry);
  const { cut } = await readCut(root);
  for (const cue of cut.cues) used.add(cue.path);
  for (const clip of [...cut.layers.overlay, ...cut.layers.graphics]) used.add(clip.path);
  for (const item of cut.edit ?? []) if ("backdrop" in item && item.backdrop && "image" in item.backdrop) used.add(item.backdrop.image);
  for (const entry of subtitlePaths(cut)) used.add(entry);
  return used;
}

/**
 * The edit item that would lose its picture if this take left its shot
 * ("edit item 3"), or null. An item that names only its shot follows the
 * shot's current take, so a take holds it only when no other would be left to
 * follow; `gone` are files already accepted in the same batch.
 */
export async function takePlayedByEdit(
  root: string,
  scan: ScannedProject,
  target: string,
  gone: Set<string> = new Set(),
): Promise<string | null> {
  const { cut } = await readCut(root);
  for (const [index, item] of (cut.edit ?? []).entries()) {
    if (!("shot" in item && item.shot) && !("take" in item && item.take)) continue;
    const label = `edit item ${index + 1}`;
    const { shot, take } = once(item, () => findTake(scan, item, label));
    if ("take" in item && item.take) {
      if (take.path === target) return label;
    } else if (
      shot.media.some((media) => media.path === target) &&
      !currentTake({ ...shot, media: shot.media.filter((media) => media.path !== target && !gone.has(media.path)) })
    )
      return label;
  }
  return null;
}

/**
 * Where cut.json plays a picture file itself ("edit item 3", "a layer clip"),
 * or null; a take as `takePlayedByEdit` says. Without this file the cut would
 * no longer read, and a cut that does not read refuses every delete.
 */
export async function playedByCut(
  root: string,
  scan: ScannedProject,
  target: string,
  gone: Set<string> = new Set(),
): Promise<string | null> {
  const { cut } = await readCut(root);
  for (const [index, item] of (cut.edit ?? []).entries()) {
    const label = `edit item ${index + 1}`;
    if ("image" in item && item.image === target) return label;
    if ("backdrop" in item && item.backdrop && "image" in item.backdrop && item.backdrop.image === target) return label;
  }
  const take = await takePlayedByEdit(root, scan, target, gone);
  if (take) return take;
  if ([...cut.layers.overlay, ...cut.layers.graphics].some((clip) => clip.path === target)) return "a layer clip";
  return null;
}

type ListedMedia = {
  id: string;
  kind: "image" | "video" | "audio";
  path: string;
  role: string | null;
  owner_kind: string;
  owner_id: string | null;
  owner_name: string;
  selected: boolean;
  created_at: string | null;
  cost_usd: number | null;
  cost_basis: string | null;
  /** For a designed voice: the characters that speak in it. */
  voice_of?: { id: string; name: string }[];
  /** What `transcribe` heard in the file, once it has run; its segments and line check come from `transcribe`. */
  transcript?: { has_speech: boolean; language: string | null; text: string };
  /** The agent's review (`review_media`), once written; its parts and note are in the sidecar. */
  review?: { score: number; passed: boolean; blocker: string | null };
  /** For an export a newer render replaces: the delivery copies and .srt that go to the Trash with it. */
  travels_with?: string[];
};

/** Every media file of the project as list_media rows, and what each generated file was made from. */
export function collectMedia(scan: ScannedProject) {
  return once(scan, () => gatherMedia(scan));
}

function gatherMedia(scan: ScannedProject) {
  const rows: ListedMedia[] = [];
  // What each generated file was made from, so the sources of a file in use count as used.
  const sources = new Map<string, string[]>();
  // Local work costs nothing; a Local sidecar written before its cost was recorded is not an unknown cost.
  const costOf = (media: ProjectMedia) =>
    media.sidecar?.cost ?? (media.sidecar?.provider === "local" ? { usd: 0, basis: "measured" } : null);
  const add = (media: ProjectMedia, owner_kind: string, owner_id: string | null, owner_name: string, selected: boolean) => {
    // References, the parent a derived file was made from (clean voice, upscale, cutout, face_fix), and face_fix's source_image.
    sources.set(media.path, sidecarParentPaths(media.path, media.sidecar));
    rows.push({
      id: media.sidecar?.id ?? media.path,
      kind: media.kind,
      path: media.path,
      role: media.sidecar?.role ?? null,
      owner_kind,
      owner_id,
      owner_name,
      selected,
      created_at: media.sidecar?.created_at ?? null,
      cost_usd: costOf(media)?.usd ?? null,
      cost_basis: costOf(media)?.basis ?? null,
      ...(media.sidecar?.transcript
        ? {
            transcript: {
              has_speech: media.sidecar.transcript.has_speech,
              language: media.sidecar.transcript.language,
              text: media.sidecar.transcript.text,
            },
          }
        : {}),
      ...(media.sidecar?.review
        ? {
            review: {
              score: media.sidecar.review.score,
              passed: reviewPassed(media.sidecar.review.score),
              blocker: media.sidecar.review.blocker,
            },
          }
        : {}),
    });
  };
  for (const [kind, assets] of [
    ["character", scan.characters],
    ["location", scan.locations],
    ["object", scan.objects],
  ] as const) {
    for (const asset of assets) {
      const favorite = effectiveFavorite(asset)?.path;
      for (const media of asset.media) add(media, kind, asset.data.id, asset.data.name, media.path === favorite);
    }
  }
  for (const scene of scan.scenes) {
    for (const media of scene.media) add(media, "scene", scene.data.id, scene.data.name, false);
    for (const shot of scene.shots) {
      const current = new Set([currentTake(shot)?.path, currentSpeech(shot)?.path]);
      for (const media of shot.media) {
        add(
          media,
          "shot",
          shot.data.id,
          shot.data.description ?? path.posix.basename(shot.path),
          current.has(media.path) || (media.sidecar as { favorite?: boolean } | undefined)?.favorite === true,
        );
      }
    }
  }
  for (const media of scan.unassigned) add(media, "unassigned", null, "Unassigned", false);
  for (const media of [...scan.cut, ...scan.overlays]) add(media, "cut", null, "Cut", false);
  for (const media of scan.voices) {
    const speakers = scan.characters
      .filter((character) => (character.data.qwen_voice as { reference_audio?: string } | null | undefined)?.reference_audio === media.path)
      .map((character) => ({ id: character.data.id, name: character.data.name }));
    add(media, "voices", null, "Voices", speakers.length > 0);
    rows[rows.length - 1].voice_of = speakers;
  }
  for (const media of scan.exports) add(media, "exports", null, "Exports", false);

  return { rows, sources };
}

/*
  Everything a file in use was made from, down the whole chain (an edited
  storyboard keeps the board it edited; a kept sheet keeps its reference
  photo), each mapped to the file in use that needs it. The files in use are
  `used` and every selected row.
*/
function walkSources(used: Set<string>, rows: ListedMedia[], sources: Map<string, string[]>) {
  const needs = new Map<string, string>();
  const pending = [...used, ...rows.filter((row) => row.selected).map((row) => row.path)].map((entry) => [entry, entry] as const);
  const seen = new Set(pending.map(([entry]) => entry));
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [entry, keeper] = next;
    for (const source of sources.get(entry) ?? []) {
      if (seen.has(source)) continue;
      seen.add(source);
      needs.set(source, keeper);
      pending.push([source, keeper]);
    }
  }
  return needs;
}

/**
 * The file in use that `path` is a source of (its reference or parent, down
 * the chain), or null. Deleting such a source is refused, as list_media
 * unused never offers it.
 */
export async function keptBy(root: string, scan: ScannedProject, path: string, purpose: string): Promise<string | null> {
  const { rows, sources } = collectMedia(scan);
  const used = await usedPaths(root, scan, purpose);
  if (used.has(path) || rows.some((row) => row.selected && row.path === path)) return null;
  return walkSources(used, rows, sources).get(path) ?? null;
}

/**
 * Every existing file in the project that was made from any path in `targetPaths`
 * (transitively, via references, parent, or face_fix source_image), ordered
 * leaf-first (5 -> 4 -> 3 -> 2) so deleting in that order clears the chain.
 * Files in `excluded` (such as downstream files already accepted in the same batch)
 * do not block.
 */
export function downstreamOf(scan: ScannedProject, targetPaths: Iterable<string>, excluded: Set<string> = new Set()): string[] {
  const { sources } = collectMedia(scan);
  const children = new Map<string, string[]>();
  for (const [child, parents] of sources) {
    if (excluded.has(child)) continue;
    for (const parent of parents) {
      let list = children.get(parent);
      if (!list) children.set(parent, (list = []));
      list.push(child);
    }
  }
  return downstreamFromChildren(children, targetPaths, excluded);
}

/**
 * Everything depending on an asset (character, location, or object):
 * scenes naming it as location, shots casting or conditioning on it,
 * characters referencing its files as face_source or voice, and any
 * media outside its folder made from its files.
 */
export function assetDependencies(scan: ScannedProject, asset: { path: string; data: { id: string; name: string } }) {
  const same = (value: unknown) => typeof value === "string" && value.toLocaleLowerCase() === asset.data.name.toLocaleLowerCase();
  const inside = (value: unknown) => typeof value === "string" && value.startsWith(`${asset.path}/`);
  const scenes = new Set<string>();
  const shots = new Set<string>();
  const blocked: string[] = [];

  for (const scene of scan.scenes) {
    let sceneUses = false;
    if (same(scene.data.location)) {
      scenes.add(scene.data.id);
      blocked.push(scene.path);
      sceneUses = true;
    }
    for (const shot of scene.shots) {
      const cast = shot.data.cast;
      const inCast = Boolean(cast?.characters?.some(same) || cast?.locations?.some(same) || cast?.objects?.some(same));
      const cond = conditioningPaths(shot);
      const inCond = cond.some((entry) => same(entry) || inside(entry));
      if (inCast || inCond) {
        shots.add(shot.data.id);
        scenes.add(scene.data.id);
        blocked.push(shot.path);
        sceneUses = true;
      }
    }
    void sceneUses;
  }

  for (const character of scan.characters) {
    if (character.data.id === asset.data.id) continue;
    if (
      inside(character.data.face_source) ||
      inside((character.data.qwen_voice as { reference_audio?: string } | null | undefined)?.reference_audio)
    ) {
      blocked.push(character.path);
    }
  }

  const assetFiles = new Set(
    collectMedia(scan)
      .rows.filter((media) => inside(media.path))
      .map((media) => media.path),
  );
  const externalMedia = downstreamOf(scan, assetFiles, assetFiles);
  for (const file of externalMedia) blocked.push(file);

  return {
    sceneCount: scenes.size,
    shotCount: shots.size,
    blocked_by: [...new Set(blocked)],
  };
}

/**
 * External dependents of a shot, scene or asset folder (`folderPrefix`):
 * - media files outside `folderPrefix` made from files inside it
 * - characters outside it whose face_source or voice is a file inside it, and
 *   valryn.json when the narrator's voice is
 * - shots outside `shotIds` whose conditioning references files inside it
 * - explicit `cut.json` edit items, cues, layers, backdrops, or subtitles
 *   referencing any shot in `shotIds` or any file inside `folderPrefix`
 */
export async function externalDependencies(
  root: string,
  scan: ScannedProject,
  folderPrefix: string,
  shotIds: Set<string>,
  purpose: string,
): Promise<string[]> {
  const inside = (value: unknown) => typeof value === "string" && value.startsWith(`${folderPrefix}/`);
  const internalFiles = new Set(
    collectMedia(scan)
      .rows.filter((media) => inside(media.path))
      .map((media) => media.path),
  );
  const blocked: string[] = [];

  for (const file of downstreamOf(scan, internalFiles, internalFiles)) blocked.push(file);

  for (const scene of scan.scenes) {
    for (const shot of scene.shots) {
      if (shotIds.has(shot.data.id)) continue;
      if (conditioningPaths(shot).some((entry) => inside(entry))) blocked.push(shot.path);
    }
  }

  const voiceInside = (voice: unknown) => inside((voice as { reference_audio?: string } | null | undefined)?.reference_audio);
  for (const character of scan.characters) {
    if (character.path === folderPrefix) continue;
    if (inside(character.data.face_source) || voiceInside(character.data.qwen_voice)) blocked.push(character.path);
  }
  if (voiceInside(scan.project?.narrator)) blocked.push("valryn.json");

  let cut: Awaited<ReturnType<typeof readCut>>["cut"] | null = null;
  try {
    const read = await readCut(root);
    if (read.exists) cut = read.cut;
  } catch (error) {
    throw refused(`cut.json must read before ${purpose}: ${(error as Error).message}`);
  }
  if (cut) {
    // An item names its take by path, id or file name.
    const playsInside = (item: { shot?: string; take?: string }) => {
      if ((item.shot && shotIds.has(item.shot)) || inside(item.take)) return true;
      if (!item.take) return false;
      try {
        return inside(findTake(scan, item, "The item").take.path);
      } catch {
        return false;
      }
    };
    const mentionsCut =
      (cut.edit ?? []).some(
        (item) =>
          playsInside(item as { shot?: string; take?: string }) ||
          ("image" in item && inside(item.image)) ||
          ("backdrop" in item && item.backdrop && "image" in item.backdrop && inside(item.backdrop.image)),
      ) ||
      cut.cues.some((cue) => inside(cue.path)) ||
      [...cut.layers.overlay, ...cut.layers.graphics].some((clip) => inside(clip.path)) ||
      subtitlePaths(cut).some((entry) => inside(entry));
    if (mentionsCut) blocked.push("cut.json");
  }

  return [...new Set(blocked)];
}

/**
 * Media of a project with the ids other tools take. `selected` is an asset's
 * favorite, a shot's current take or speech, a favorite storyboard, or a
 * voice a character speaks in.
 */
export async function listMedia(
  project: string,
  db: Database.Database,
  options: {
    owner?: string;
    kind?: "image" | "video" | "audio";
    unused?: boolean;
    offset?: number;
    limit?: number;
  } = {},
) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Project folder is invalid.");
  const { rows, sources } = collectMedia(scan);

  const owner = options.owner;
  // Unused: not selected and named by nothing in the project. Of the exports, only renders a newer render of the same film replaces.
  const used = options.unused ? await usedPaths(root, scan) : null;
  const unaccepted = used ? await unacceptedNoteExports(root) : null;
  const superseded = new Set(
    used && unaccepted !== null ? supersededExports(scan, 1, undefined, unaccepted).map((media) => media.path) : [],
  );
  if (used) for (const entry of walkSources(used, rows, sources).keys()) used.add(entry);
  // A scene owns its shots' media too, so one scene id covers the whole scene.
  const sceneShots = new Set(scan.scenes.find((scene) => scene.data.id === owner)?.shots.map((shot) => shot.data.id) ?? []);
  const filtered = rows.filter(
    (row) =>
      (!options.kind || row.kind === options.kind) &&
      (!owner ||
        row.owner_id === owner ||
        row.owner_kind === owner ||
        (row.owner_id !== null && sceneShots.has(row.owner_id)) ||
        row.voice_of?.some((speaker) => speaker.id === owner)) &&
      (!used || (!row.selected && !used.has(row.path) && (row.owner_kind !== "exports" || superseded.has(row.path)))),
  );
  if (
    owner &&
    !filtered.length &&
    !rows.some((row) => row.owner_id === owner || row.voice_of?.some((speaker) => speaker.id === owner)) &&
    !["unassigned", "cut", "voices", "exports"].includes(owner)
  ) {
    const known = [
      ...scan.characters,
      ...scan.locations,
      ...scan.objects,
      ...scan.scenes,
      ...scan.scenes.flatMap((scene) => scene.shots),
    ].some((entry) => entry.data.id === owner);
    if (!known) throw notFound("Owner not found. Pass an asset, scene or shot id, or unassigned, cut, voices or exports.");
  }
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 50;
  const page = filtered.slice(offset, offset + limit);
  if (superseded.size) {
    const shown = subtitlePaths((await readCut(root)).cut);
    for (const row of page) {
      const exported = superseded.has(row.path) ? scan.exports.find((media) => media.path === row.path) : undefined;
      const companions = exported ? await exportCompanions(root, scan, exported, shown) : [];
      if (companions.length) row.travels_with = companions;
    }
  }
  return {
    media: page,
    pagination: { total: filtered.length, offset, limit, next_offset: offset + limit < filtered.length ? offset + limit : null },
  };
}

/** The same creation as the UI's New project: an exclusive new folder, all or nothing. */
export async function createFilmProject(
  input: {
    parent: string;
    name: string;
    aspect_ratio?: string;
    video_quality?: string;
    image_quality?: string;
    style_preset?: string;
    audio_dialogue?: "native" | "post";
    audio_music?: "native" | "post";
    audio_sfx?: "native" | "post";
  },
  db: Database.Database,
) {
  if (!path.isAbsolute(input.parent)) throw refused("Parent folder must be absolute.");
  const registration = await createProjectFolder(
    {
      parent: input.parent,
      name: input.name,
      aspect_ratio: input.aspect_ratio || "16:9",
      video_quality: input.video_quality || "768p",
      image_quality: input.image_quality || "1080p",
      style_preset: input.style_preset || "cinematic",
      audio_dialogue: input.audio_dialogue,
      audio_music: input.audio_music,
      audio_sfx: input.audio_sfx,
    },
    db,
  );
  return { created: true, project_id: registration.project_id, name: registration.name, path: registration.absolute_path };
}
