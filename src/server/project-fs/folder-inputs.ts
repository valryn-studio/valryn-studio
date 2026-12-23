import type { Project } from "../db/accessors/projects";
import type { ShotMode } from "../project/shots";
import type Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { resolveShotInputs, type ShotResolvedInputs } from "../prompt/snapshot";
import type { CharacterFile, LocationFile, ObjectFile, SceneFile, ShotFile } from "./format";
import { allMedia, findMedia, projectRecord, shotMode, stillOwner } from "./model";
import { effectiveFavorite, findScannedShot, type ProjectMedia, type ScannedEntity, type ScannedProject } from "./scan";

/*
  A project folder read into the shapes the prompt composer and graph builders
  already take. Nothing here writes; nothing here guesses a value the files do
  not state, except the defaults the folder format itself documents.
*/

export type FolderAssetKind = "character" | "location" | "object";
export interface FolderAsset {
  kind: FolderAssetKind;
  entity: ScannedEntity<CharacterFile | LocationFile | ObjectFile>;
}

export interface FolderShot {
  scene: ScannedEntity<SceneFile>;
  shot: ScannedEntity<ShotFile>;
  sceneNumber: number;
  shotNumber: number;
  /** The shot before this one in story order, across scene boundaries. */
  previous: ScannedEntity<ShotFile> | null;
}

/** The app-side record of a folder project, as the composer expects it. */
export function folderProjectRecord(scan: ScannedProject): Project {
  if (!scan.project) throw new Error("Project folder has no valid valryn.json.");
  return projectRecord(scan.project, null) as Project;
}

export function listFolderAssets(scan: ScannedProject): FolderAsset[] {
  return [
    ...scan.characters.map((entity) => ({ kind: "character" as const, entity })),
    ...scan.locations.map((entity) => ({ kind: "location" as const, entity })),
    ...scan.objects.map((entity) => ({ kind: "object" as const, entity })),
  ];
}

/**
 * An asset by id, folder path, or case-insensitive name; else by its folder
 * alone (`c01-lan-archer` for `characters/c01-lan-archer`) when only one kind
 * has a folder by that name.
 */
export function findFolderAsset(scan: ScannedProject, key: string): FolderAsset | null {
  const lowered = key.trim().toLocaleLowerCase();
  const assets = listFolderAssets(scan);
  const exact = assets.find(
    ({ entity }) => entity.data.id === key || entity.path === key || entity.data.name.toLocaleLowerCase() === lowered,
  );
  if (exact) return exact;
  const bare = key.trim().replace(/\/+$/, "");
  if (!bare || bare.includes("/")) return null;
  const byFolder = assets.filter(({ entity }) => entity.path.split("/").pop() === bare);
  return byFolder.length === 1 ? byFolder[0] : null;
}

/** A shot by id or folder path, with its place in story order. */
export function findFolderShot(scan: ScannedProject, key: string): FolderShot | null {
  const target = findScannedShot(scan, key)?.shot;
  let previous: ScannedEntity<ShotFile> | null = null;
  for (const [sceneIndex, scene] of scan.scenes.entries()) {
    for (const [shotIndex, shot] of scene.shots.entries()) {
      if (shot === target) return { scene, shot, sceneNumber: sceneIndex + 1, shotNumber: shotIndex + 1, previous };
      previous = shot;
    }
  }
  return null;
}

/** A file named by an entity (`storyboards/opening-01.png`), else by the project root. */
export function findEntityMedia(scan: ScannedProject, entityPath: string, relative: string): ProjectMedia | null {
  return findMedia(allMedia(scan), entityPath, relative);
}

export interface FolderConditioning {
  mode: ShotMode;
  start: ProjectMedia | null;
  end: ProjectMedia | null;
  /** Assets whose stills the render sends, in order. */
  assets: FolderAsset[];
  /** Files named directly in `conditioning.references`. */
  files: ProjectMedia[];
  /** Why the shot cannot render yet, or null. */
  waiting: string | null;
}

/**
 * What a shot renders with, read from `shot.json.conditioning`.
 *
 * Paths are relative to the shot folder (a project-relative path also works).
 * A reference entry that names an asset means that asset's favorite still; a
 * path to one of an asset's stills means that asset with that still. With no
 * conditioning the shot renders as `generator` says: from its cast's stills,
 * or from the prompt alone. The same reading as the project model's.
 */
export function folderConditioning(scan: ScannedProject, found: FolderShot): FolderConditioning {
  const { shot } = found;
  const conditioning = shot.data.conditioning;
  const castNames = [...(shot.data.cast?.characters ?? []), ...(shot.data.cast?.locations ?? []), ...(shot.data.cast?.objects ?? [])];
  const castAssets = castNames.map((name) => findFolderAsset(scan, name)).filter((item): item is FolderAsset => !!item);
  const unknownCast = castNames.filter((name) => !findFolderAsset(scan, name));
  if (unknownCast.length) {
    return { mode: "T2VA", start: null, end: null, assets: [], files: [], waiting: `Unknown cast: ${unknownCast.join(", ")}.` };
  }

  if (conditioning?.mode === "start" || conditioning?.mode === "start_end") {
    const start = findEntityMedia(scan, shot.path, conditioning.start);
    const end = conditioning.mode === "start_end" ? findEntityMedia(scan, shot.path, conditioning.end) : null;
    const missing = [!start ? conditioning.start : null, conditioning.mode === "start_end" && !end ? conditioning.end : null].filter(
      Boolean,
    );
    return {
      mode: conditioning.mode === "start" ? "I2VA" : "FL2VA",
      start,
      end,
      assets: castAssets,
      files: [],
      waiting: missing.length ? `Conditioning file not found: ${missing.join(", ")}.` : null,
    };
  }

  if (shotMode(shot.data, castNames.length > 0) === "T2VA") {
    return { mode: "T2VA", start: null, end: null, assets: [], files: [], waiting: null };
  }
  const entries = conditioning?.mode === "references" ? conditioning.references : castNames;
  const assets: FolderAsset[] = [];
  const byName = new Set<FolderAsset>();
  const files: ProjectMedia[] = [];
  const missing: string[] = [];
  const addAsset = (asset: FolderAsset) => {
    if (!assets.includes(asset)) assets.push(asset);
  };
  for (const entry of entries) {
    const asset = findFolderAsset(scan, entry);
    if (asset) {
      addAsset(asset);
      byName.add(asset);
      continue;
    }
    const file = findEntityMedia(scan, shot.path, entry);
    const owner = file ? stillOwner(scan, file) : null;
    if (owner) addAsset(findFolderAsset(scan, owner.data.id)!);
    else if (file) files.push(file);
    else missing.push(entry);
  }
  // Only an asset named by name needs a still of its own; a named still is its still.
  const withoutStills = [...byName]
    .filter(({ entity }) => !(entity.data as CharacterFile).is_voice_only && !effectiveFavorite(entity))
    .map(({ entity }) => entity.data.name);
  const waiting = missing.length
    ? `Reference not found: ${missing.join(", ")}.`
    : withoutStills.length
      ? `No still yet for ${withoutStills.join(", ")}.`
      : null;
  if (!assets.length && !files.length) return { mode: "T2VA", start: null, end: null, assets: [], files: [], waiting };
  return { mode: "Ref2VA", start: null, end: null, assets, files, waiting };
}

/**
 * A folder shot's render inputs. The waiting checks are the folder's (a file
 * the shot names is missing, a cast member has no still yet); the inputs come
 * from `resolveShotInputs`, the one resolver the app's create bar uses too, so
 * a shot renders the same whoever starts it.
 */
export function buildFolderShotInputs(
  scan: ScannedProject,
  found: FolderShot,
  options: { prompt?: string; seed?: number; duration_s?: number } = {},
  db: Database.Database = getDb(),
): { inputs: ShotResolvedInputs; conditioning: FolderConditioning } {
  const conditioning = folderConditioning(scan, found);
  if (conditioning.waiting) throw Object.assign(new Error(conditioning.waiting), { status: 409, waiting: true });
  // The frame is the record's: an agent's draft or final preset is applied there.
  const inputs = resolveShotInputs(found.shot.data.id, {
    prompt: options.prompt,
    seed: options.seed,
    duration_s: options.duration_s,
    video_quality: scan.project?.video_quality,
    projectId: scan.project?.id,
    db,
  });
  return { inputs, conditioning };
}

/** The favorite still of each non-voice asset, in character, location, object order. */
export function folderCastStills(
  scan: ScannedProject,
  found: FolderShot,
): {
  references: Array<{ asset: FolderAsset; still: ProjectMedia }>;
  missing: string[];
} {
  const names = [
    ...(found.shot.data.cast?.characters ?? []),
    ...(found.shot.data.cast?.locations ?? []),
    ...(found.shot.data.cast?.objects ?? []),
  ];
  const references: Array<{ asset: FolderAsset; still: ProjectMedia }> = [];
  const missing: string[] = [];
  for (const name of names) {
    const asset = findFolderAsset(scan, name);
    if (!asset) {
      missing.push(name);
      continue;
    }
    if ((asset.entity.data as CharacterFile).is_voice_only) continue;
    const still = effectiveFavorite(asset.entity);
    if (!still) missing.push(asset.entity.data.name);
    else references.push({ asset, still });
  }
  const order: Record<FolderAssetKind, number> = { character: 0, location: 1, object: 2 };
  references.sort((a, b) => order[a.asset.kind] - order[b.asset.kind]);
  return { references, missing };
}
