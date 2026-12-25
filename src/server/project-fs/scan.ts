import { readFileSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import type { z } from "zod";
import { setBounded } from "../bounded-map";
import { derivedId } from "./ids";
import { parseProjectJson } from "./json";
import { pathWithin } from "./paths";
import { once } from "./read-once";
import {
  characterSchema,
  locationSchema,
  objectSchema,
  projectSchema,
  sceneSchema,
  shotSchema,
  sidecarSchema,
  type CharacterFile,
  type LocationFile,
  type ObjectFile,
  type ProjectFile,
  type SceneFile,
  type ShotFile,
  type SidecarFile,
  MEDIA_EXTENSIONS,
} from "./format";

export interface ProjectIssue {
  path: string;
  pointer: string;
  message: string;
  /** Omitted means a blocking error; 'warning' is reported by validate_project without blocking open_project. */
  severity?: "error" | "warning";
}

export interface ProjectMedia {
  path: string;
  kind: "image" | "video" | "audio";
  sidecar: SidecarFile | null;
  modifiedMs: number;
  /** The id in its sidecar, when another file here has the same one; `sidecar.id` is then one made from the path. */
  sharedId?: string;
}

export interface ScannedEntity<T> {
  path: string;
  data: T;
  media: ProjectMedia[];
}

export interface ScannedScene extends ScannedEntity<SceneFile> {
  shots: ScannedEntity<ShotFile>[];
}

export interface ScannedProject {
  root: string;
  project: ProjectFile | null;
  characters: ScannedEntity<CharacterFile>[];
  locations: ScannedEntity<LocationFile>[];
  objects: ScannedEntity<ObjectFile>[];
  scenes: ScannedScene[];
  unassigned: ProjectMedia[];
  /** The cut's own audio: score and narration that run across scenes, in cut/audio/ and its subfolders. */
  cut: ProjectMedia[];
  /** Motion graphics rendered for the cut's layers, in cut/overlays/. */
  overlays: ProjectMedia[];
  /** Voices designed for this project: samples that read a fixed passage. */
  voices: ProjectMedia[];
  exports: ProjectMedia[];
  issues: ProjectIssue[];
}

const extensions = MEDIA_EXTENSIONS;

function sortFolders(names: string[]): string[] {
  return names.sort((left, right) => {
    const a = /^(\d+)(?:-|$)/.exec(left);
    const b = /^(\d+)(?:-|$)/.exec(right);
    if (a && b) {
      const order = BigInt(a[1]) - BigInt(b[1]);
      if (order !== 0n) return order < 0n ? -1 : 1;
    } else if (a || b) return a ? -1 : 1;
    return left.localeCompare(right, undefined, { numeric: true });
  });
}

/*
  The scan is synchronous: the folder model behind every screen is built from
  it inside synchronous accessors. It walks down from the real root and only
  opens a directory its parent listed, so a missing folder costs nothing. A
  regular entry inside a directory already inside the root cannot leave it; a
  link (a Windows junction lists as one) is resolved and followed only when it
  stays inside.
*/

const inside = (root: string, candidate: string) => pathWithin(root, candidate, { allowRoot: true });

interface Listing {
  absolute: string;
  entries: Dirent[];
}

class Walker {
  constructor(
    readonly realRoot: string,
    readonly issues: ProjectIssue[],
  ) {}

  /** A directory's listing, or null when it is absent or leaves the folder. */
  list(relative: string, absolute: string): Listing | null {
    try {
      return { absolute, entries: readdirSync(absolute, { withFileTypes: true }) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.issues.push({ path: relative, pointer: "", message: (error as Error).message });
      }
      return null;
    }
  }

  /** A child directory named in `parent`, resolved; null when it is not one. */
  child(parent: Listing, relative: string, name: string): Listing | null {
    const entry = parent.entries.find((item) => item.name === name);
    if (!entry) return null;
    let absolute = path.join(parent.absolute, name);
    if (!entry.isDirectory()) {
      if (!entry.isSymbolicLink()) return null;
      try {
        absolute = realpathSync.native(absolute);
        if (!inside(this.realRoot, absolute)) throw new Error("Path leaves project folder.");
        if (!statSync(absolute).isDirectory()) return null;
      } catch (error) {
        this.issues.push({ path: relative, pointer: "", message: (error as Error).message });
        return null;
      }
    }
    return this.list(relative, absolute);
  }

  /** Real subdirectories, in folder order. Links are not entity folders. */
  folders(listing: Listing | null): string[] {
    if (!listing) return [];
    return sortFolders(listing.entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  }
}

/*
  Opening a file is the slow part of a scan on Windows (a few hundred small
  JSON files take a noticeable fraction of a second), and stat is cheap. So the
  text of each file that parsed is kept by path, modified time and size, and a
  rescan reads only what changed. Writers replace files by rename, which always
  gives the file a new modified time.
*/
/** Far more files than any set of projects holds, so only files long gone are dropped. */
const JSON_CACHE_MAX = 50_000;
const jsonCache = new Map<string, { mtimeMs: number; size: number; text: string }>();

/** The file's value, parsed anew for each caller: a schema or a caller may change it, and parsing small JSON costs less than cloning it. */
function readJsonCached(absolute: string): unknown {
  const metadata = statSync(absolute);
  const cached = jsonCache.get(absolute);
  if (cached && cached.mtimeMs === metadata.mtimeMs && cached.size === metadata.size) return parseProjectJson(cached.text);
  const text = readFileSync(absolute, "utf8");
  const value = parseProjectJson(text);
  setBounded(jsonCache, absolute, { mtimeMs: metadata.mtimeMs, size: metadata.size, text }, JSON_CACHE_MAX);
  return value;
}

function parseJson<T extends z.ZodType>(absolute: string, relative: string, schema: T, issues: ProjectIssue[]): z.output<T> | null {
  try {
    const parsed = schema.safeParse(readJsonCached(absolute));
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) {
      issues.push({ path: relative, pointer: `/${issue.path.join("/")}`, message: issue.message });
    }
  } catch (error) {
    issues.push({ path: relative, pointer: "", message: (error as Error).message });
  }
  return null;
}

/** A JSON file listed in `listing`; a missing one is reported like an unreadable one. */
function jsonIn<T extends z.ZodType>(walker: Walker, listing: Listing, relative: string, name: string, schema: T): z.output<T> | null {
  const entry = listing.entries.find((item) => item.name === name);
  if (!entry || (!entry.isFile() && !entry.isSymbolicLink())) {
    walker.issues.push({ path: relative, pointer: "", message: `ENOENT: no such file, open '${relative}'` });
    return null;
  }
  let absolute = path.join(listing.absolute, name);
  if (entry.isSymbolicLink()) {
    try {
      absolute = realpathSync.native(absolute);
      if (!inside(walker.realRoot, absolute)) throw new Error("Path leaves project folder.");
    } catch (error) {
      walker.issues.push({ path: relative, pointer: "", message: (error as Error).message });
      return null;
    }
  }
  return parseJson(absolute, relative, schema, walker.issues);
}

function mediaIn(walker: Walker, listing: Listing | null, relative: string): ProjectMedia[] {
  if (!listing) return [];
  const names = new Map(listing.entries.map((entry) => [entry.name, entry]));
  const media: ProjectMedia[] = [];
  for (const entry of listing.entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const kind = extensions[path.extname(entry.name).toLowerCase()];
    if (!kind) continue;
    const filePath = `${relative}/${entry.name}`;
    try {
      let source = path.join(listing.absolute, entry.name);
      if (entry.isSymbolicLink()) {
        source = realpathSync.native(source);
        if (!inside(walker.realRoot, source)) throw new Error("Path leaves project folder.");
      }
      const metadata = statSync(source);
      const sidecarName = `${path.parse(entry.name).name}.json`;
      // A missing sidecar is an ordinary imported file; an invalid one is reported.
      const sidecarPath = path.join(listing.absolute, sidecarName);
      // A linked sidecar must also stay inside the project, like the media it describes.
      if (names.get(sidecarName)?.isSymbolicLink() && !inside(walker.realRoot, realpathSync.native(sidecarPath))) {
        throw new Error("Sidecar leaves project folder.");
      }
      const sidecar = names.has(sidecarName)
        ? parseJson(path.join(listing.absolute, sidecarName), `${relative}/${sidecarName}`, sidecarSchema, walker.issues)
        : null;
      media.push({ path: filePath, kind, sidecar, modifiedMs: metadata.mtimeMs });
    } catch (error) {
      walker.issues.push({ path: filePath, pointer: "", message: (error as Error).message });
    }
  }
  return media;
}

/** Media in a folder and its subfolders, which the user or agent may make to sort unassigned or cut files. */
function mediaTree(walker: Walker, listing: Listing | null, relative: string): ProjectMedia[] {
  if (!listing) return [];
  return [
    ...mediaIn(walker, listing, relative),
    ...walker
      .folders(listing)
      .flatMap((name) => mediaTree(walker, walker.child(listing, `${relative}/${name}`, name), `${relative}/${name}`)),
  ];
}

function entityMedia(walker: Walker, listing: Listing, base: string): ProjectMedia[] {
  return ["images", "videos", "storyboards", "audio", "takes"].flatMap((name) =>
    mediaIn(walker, walker.child(listing, `${base}/${name}`, name), `${base}/${name}`),
  );
}

export function effectiveFavorite(entity: ScannedEntity<CharacterFile | LocationFile | ObjectFile>): ProjectMedia | null {
  const selected = entity.data.favorite;
  if (selected) {
    const pinned = entity.media.find((item) => item.path === `${entity.path}/${selected}`);
    if (pinned) return pinned;
  }
  const stills = entity.media.filter((item) => item.kind === "image");
  return (
    [...stills].sort((a, b) => {
      const at = a.sidecar?.created_at ? Date.parse(a.sidecar.created_at) : a.modifiedMs;
      const bt = b.sidecar?.created_at ? Date.parse(b.sidecar.created_at) : b.modifiedMs;
      return bt - at || b.path.localeCompare(a.path);
    })[0] ?? null
  );
}

/**
 * The shot a reference names: its id, its folder path (`scenes/01-roof/shots/01-rise`),
 * scene and shot folder (`01-roof/01-rise`), or its shot folder alone when no
 * other scene has one by that name.
 */
export function findScannedShot(scan: ScannedProject, key: string): { scene: ScannedScene; shot: ScannedEntity<ShotFile> } | null {
  const all = scan.scenes.flatMap((scene) => scene.shots.map((shot) => ({ scene, shot })));
  const named = key
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "");
  const folder = (path: string) => path.split("/").pop();
  const byFolder = all.filter((entry) => folder(entry.shot.path) === named);
  return (
    all.find((entry) => entry.shot.data.id === key || entry.shot.path === named) ??
    all.find((entry) => `${folder(entry.scene.path)}/${folder(entry.shot.path)}` === named) ??
    (byFolder.length === 1 ? byFolder[0] : null)
  );
}

/** What a shot reference that matched nothing should have been. */
export const SHOT_NOT_FOUND =
  "No shot with that id or folder. Name a shot by its id, its folder path (scenes/01-roof/shots/01-rise), its scene and shot folders (01-roof/01-rise), or its shot folder alone when no other scene has one by that name.";

/** The id of the shot a key names (findScannedShot), or a 404 saying how to name one. */
export function shotIdOf(scan: ScannedProject, key: string): string {
  const found = findScannedShot(scan, key);
  if (!found) throw Object.assign(new Error(SHOT_NOT_FOUND), { status: 404 });
  return found.shot.data.id;
}

/** Takes made from another take, never current by being newest. */
const DERIVED_TAKES = new Set(["remove_bg", "upscale", "face_fix"]);

/**
 * A shot's current take: its pinned take, else its newest. Cutouts, upscales
 * and face fixes are made from a take and become current only when pinned
 * (face_fix pins the fix it was asked for).
 */
export function currentTake(shot: ScannedEntity<ShotFile>): ProjectMedia | null {
  const takes = shot.media.filter(
    (item) => item.kind === "video" && item.path.startsWith(`${shot.path}/takes/`) && !DERIVED_TAKES.has(String(item.sidecar?.prompt_mode)),
  );
  if (shot.data.pinned_take) {
    const pinned = shot.media.find((item) => item.kind === "video" && item.path === `${shot.path}/${shot.data.pinned_take}`);
    if (pinned) return pinned;
  }
  return (
    [...takes].sort((a, b) => {
      const at = a.sidecar?.created_at ? Date.parse(a.sidecar.created_at) : a.modifiedMs;
      const bt = b.sidecar?.created_at ? Date.parse(b.sidecar.created_at) : b.modifiedMs;
      return bt - at || b.path.localeCompare(a.path);
    })[0] ?? null
  );
}

/**
 * How many takes a shot has, counted as the Videos grid stacks them: a take
 * made from another of the shot's takes (a face fix, an upscale, a V2V) is a
 * version of it, not a take of its own. One whose source is gone counts.
 */
export function countTakeStacks(takes: Array<{ key: string; parent: string | null | undefined }>): number {
  const keys = new Set(takes.map((take) => take.key));
  return takes.filter((take) => !take.parent || take.parent === take.key || !keys.has(take.parent)).length;
}

/** A shot's speech: its favorite clip, else the newest, as `currentTake` picks a take. */
export function currentSpeech(shot: ScannedEntity<ShotFile>): ProjectMedia | null {
  const speech = shot.media.filter((item) => item.kind === "audio" && item.sidecar?.role === "speech");
  const time = (item: ProjectMedia) => (item.sidecar?.created_at ? Date.parse(item.sidecar.created_at) : item.modifiedMs);
  const newest = (items: ProjectMedia[]) => [...items].sort((a, b) => time(b) - time(a) || b.path.localeCompare(a.path))[0] ?? null;
  return newest(speech.filter((item) => (item.sidecar as { favorite?: boolean } | null)?.favorite === true)) ?? newest(speech);
}

/*
  A file copied by hand with its sidecar carries the original's id. An id that
  names several files names none of them: resolving it would act on whichever
  came last, so each of them is known by an id made from its own path instead.
  The sidecars are left as they are, and validation reports them.
*/
function separateSharedIds(scan: ScannedProject): void {
  const byId = new Map<string, ProjectMedia[]>();
  const all = [
    ...[...scan.characters, ...scan.locations, ...scan.objects].flatMap((asset) => asset.media),
    ...scan.scenes.flatMap((scene) => [...scene.media, ...scene.shots.flatMap((shot) => shot.media)]),
    ...scan.unassigned,
    ...scan.cut,
    ...scan.overlays,
    ...scan.voices,
    ...scan.exports,
  ];
  for (const media of all) {
    if (!media.sidecar) continue;
    const same = byId.get(media.sidecar.id);
    if (same) same.push(media);
    else byId.set(media.sidecar.id, [media]);
  }
  for (const [id, files] of byId) {
    if (files.length < 2) continue;
    for (const media of files) {
      media.sharedId = id;
      media.sidecar = { ...media.sidecar!, id: derivedId(scan.project?.id ?? scan.root, `media:${media.path}`) };
    }
  }
}

export function scanProjectSync(root: string): ScannedProject {
  const issues: ProjectIssue[] = [];
  const result: ScannedProject = {
    root,
    project: null,
    characters: [],
    locations: [],
    objects: [],
    scenes: [],
    unassigned: [],
    cut: [],
    overlays: [],
    voices: [],
    exports: [],
    issues,
  };
  let rootListing: Listing | null;
  let walker: Walker;
  try {
    const realRoot = realpathSync.native(root);
    // Refuses a root that moved or is now a link somewhere else.
    const expected = path.resolve(root);
    const same = process.platform === "win32" ? realRoot.toLowerCase() === expected.toLowerCase() : realRoot === expected;
    if (!same) throw new Error("Project folder moved or changed.");
    walker = new Walker(realRoot, issues);
    rootListing = walker.list("", realRoot);
  } catch (error) {
    issues.push({ path: "valryn.json", pointer: "", message: (error as Error).message });
    return result;
  }
  if (!rootListing) return result;
  result.project = jsonIn(walker, rootListing, "valryn.json", "valryn.json", projectSchema);
  for (const [collection, schema, filename] of [
    ["characters", characterSchema, "character.json"],
    ["locations", locationSchema, "location.json"],
    ["objects", objectSchema, "object.json"],
  ] as const) {
    const listing = walker.child(rootListing, collection, collection);
    for (const folder of walker.folders(listing)) {
      const base = `${collection}/${folder}`;
      const entity = walker.child(listing!, base, folder);
      if (!entity) continue;
      const data = jsonIn(walker, entity, `${base}/${filename}`, filename, schema);
      if (data) result[collection].push({ path: base, data, media: entityMedia(walker, entity, base) } as never);
    }
  }
  const scenes = walker.child(rootListing, "scenes", "scenes");
  for (const folder of walker.folders(scenes)) {
    const base = `scenes/${folder}`;
    const sceneListing = walker.child(scenes!, base, folder);
    if (!sceneListing) continue;
    const data = jsonIn(walker, sceneListing, `${base}/scene.json`, "scene.json", sceneSchema);
    if (!data) continue;
    const scene: ScannedScene = {
      path: base,
      data,
      shots: [],
      media: mediaIn(walker, walker.child(sceneListing, `${base}/audio`, "audio"), `${base}/audio`),
    };
    const shots = walker.child(sceneListing, `${base}/shots`, "shots");
    for (const shotFolder of walker.folders(shots)) {
      const shotPath = `${base}/shots/${shotFolder}`;
      const shotListing = walker.child(shots!, shotPath, shotFolder);
      if (!shotListing) continue;
      const shot = jsonIn(walker, shotListing, `${shotPath}/shot.json`, "shot.json", shotSchema);
      if (shot) scene.shots.push({ path: shotPath, data: shot, media: entityMedia(walker, shotListing, shotPath) });
    }
    result.scenes.push(scene);
  }
  const unassigned = walker.child(rootListing, "unassigned", "unassigned");
  result.unassigned = unassigned
    ? ["images", "videos", "audio"].flatMap((name) =>
        mediaTree(walker, walker.child(unassigned, `unassigned/${name}`, name), `unassigned/${name}`),
      )
    : [];
  const cut = walker.child(rootListing, "cut", "cut");
  result.cut = cut ? mediaTree(walker, walker.child(cut, "cut/audio", "audio"), "cut/audio").filter((media) => media.kind === "audio") : [];
  result.overlays = cut ? mediaIn(walker, walker.child(cut, "cut/overlays", "overlays"), "cut/overlays") : [];
  result.voices = mediaIn(walker, walker.child(rootListing, "voices", "voices"), "voices");
  const exportsListing = walker.child(rootListing, "exports", "exports");
  // Scene renders live a folder down, so exports/ keeps the finished films.
  result.exports = [
    ...mediaIn(walker, exportsListing, "exports"),
    ...(exportsListing ? mediaIn(walker, walker.child(exportsListing, "exports/scenes", "scenes"), "exports/scenes") : []),
  ];
  separateSharedIds(result);
  return result;
}

export async function scanProject(root: string): Promise<ScannedProject> {
  return once(`scan:${root}`, () => scanProjectSync(root));
}
