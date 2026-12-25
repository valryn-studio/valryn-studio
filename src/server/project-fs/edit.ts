import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { moveManyToSystemTrash } from "../media/system-trash";
import { cutSchema, MEDIA_EXTENSIONS, schemas, sidecarSchema, type SidecarFile } from "./format";
import { highestNumber, landFolderMedia, type FolderJobTarget, type LandedOutput } from "./land";
import { createTextSync, renameWithRetrySync, writeJsonAtomicSync, writeTextAtomicSync } from "./atomic-write";
import { allMedia, findMedia, invalidateProjectModel, mediaId, requireProjectModel, type ProjectModel } from "./model";
import { derivedId } from "./ids";
import { movedLineage } from "./lineage";
import { resolveNewProjectPathSync } from "./paths";
import { forgetReads } from "./read-once";
import { noteProjectChange } from "./watch";
import { parseProjectJson } from "./json";

/*
  Every change Valryn makes to a project is one of these file edits.

  An entity file is read fresh, changed in the named fields only, and written
  back atomically, so whatever else the agent keeps there stays as it was.
  Media moves carry their sidecar and the references that name them. Nothing
  here is ever deleted outright: removal goes to the operating system's Trash.
  After an edit the project's cached model is dropped, so the next read sees
  the folder as it now is.
*/

type Json = Record<string, any>;

const CUT_FILE = "cut.json";
const CUT_HISTORY = ".valryn/history/cut";
/** The fields of cut.json (and its undo snapshots) that name a project file. */
// The take a mute, a matched grade or the subtitles' timing was decided on is named by path too: a renamed folder keeps the decision.
const CUT_PATH_KEYS = new Set(["take", "image", "path", "lut", "subtitles", "muted_on", "matched_on"]);
/** Records whose values are paths, under keys that are not (timed_on: item id to take). */
const CUT_PATH_RECORDS = new Set(["timed_on"]);

/** `value` with every project path it names put through `move`, which returns a path's new place or the path itself. */
function repointPaths(value: unknown, move: (relative: string) => string, key?: string): unknown {
  if (typeof value === "string") return key && CUT_PATH_KEYS.has(key) ? move(value) : value;
  if (Array.isArray(value)) return value.map((entry) => repointPaths(entry, move, key));
  if (value && typeof value === "object") {
    if (key && CUT_PATH_RECORDS.has(key))
      return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, typeof entry === "string" ? move(entry) : entry]));
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, repointPaths(entry, move, name)]));
  }
  return value;
}

/** Where a path inside one of the moved folders goes; any other path stays. */
function folderMove(moves: Map<string, string>) {
  return (value: string) => {
    for (const [from, to] of moves) if (value.startsWith(`${from}/`)) return `${to}${value.slice(from.length)}`;
    return value;
  };
}

const deferredTrash = new AsyncLocalStorage<Set<string>>();

/**
 * Run `work` with every file it would trash collected into `paths` instead,
 * so a batch can check each file on its own and then trash them all at once:
 * each trash is a process spawn, and one per file outlasts a client's wait.
 */
export function deferTrash<T>(paths: Set<string>, work: () => Promise<T>): Promise<T> {
  return deferredTrash.run(paths, work);
}

export function slug(name: string, id: string): string {
  const cleaned = String(name ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${cleaned || "item"}-${id.slice(0, 8)}`;
}

/**
 * The Trash refused these project files; most often another program has one
 * open. `reasons` carries the system's reason for each, by project-relative
 * path, so a caller reporting files one by one can say why.
 */
export class TrashRefusedError extends Error {
  constructor(readonly reasons: Map<string, string | null>) {
    const told = [...reasons].map(([relative, reason]) => (reason ? `${relative} (${reason})` : relative));
    super(
      `Could not move ${told.join(", ")} to the operating system Trash. A file open in another program (a player, an editor) cannot be moved; close it and try again.`,
    );
  }
}

function pad(index: number): string {
  return String(index + 1).padStart(2, "0");
}

export class ProjectEditor {
  readonly model: ProjectModel;

  constructor(
    readonly projectId: string,
    readonly db: Database.Database = getDb(),
  ) {
    this.model = requireProjectModel(projectId, db);
  }

  get root(): string {
    return this.model.root;
  }

  /** A path in the project, refused if it or any folder on the way leads out of it (a junction included). */
  abs(relative: string): string {
    return resolveNewProjectPathSync(this.root, relative);
  }

  readJson(relative: string): Json | undefined {
    try {
      return parseProjectJson(fs.readFileSync(this.abs(relative), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  writeJson(relative: string, value: Json): void {
    const target = this.abs(relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeJsonAtomicSync(target, value);
    this.changed();
  }

  /**
   * Patch an entity file's named fields; `undefined` removes a key. The result
   * must still be a valid file of its kind: an edit that would make the scan
   * skip the file is refused instead of written.
   */
  patch(relative: string, fields: Json): Json {
    const current = this.readJson(relative);
    if (!current) throw Object.assign(new Error(`${relative} is missing.`), { status: 404 });
    const next = { ...current };
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    next.id = current.id;
    assertValidEntity(relative, next);
    this.writeJson(relative, next);
    return next;
  }

  /** Write a new entity file, refusing one the scan would skip. */
  createEntity(relative: string, value: Json): void {
    if (fs.existsSync(this.abs(relative))) throw new Error(`${relative} already exists.`);
    assertValidEntity(relative, value);
    this.writeJson(relative, value);
  }

  changed(): void {
    forgetReads();
    invalidateProjectModel(this.projectId);
    noteProjectChange(this.projectId);
  }

  // -------------------------------------------------------------------------
  // Entities

  entityFile(id: string): string | null {
    const asset = this.model.assets.find((item) => item.id === id && item.kind !== "storyboard");
    if (asset) return `${asset.folder}/${asset.kind}.json`;
    const scene = this.model.scenes.find((item) => item.id === id);
    if (scene) return `${scene.folder}/scene.json`;
    const shot = this.model.shots.find((item) => item.id === id);
    if (shot) return `${shot.folder}/shot.json`;
    if (id === this.projectId) return "valryn.json";
    return null;
  }

  patchEntity(id: string, fields: Json): Json {
    const file = this.entityFile(id);
    if (!file) throw Object.assign(new Error("Not found in this project."), { status: 404 });
    return this.patch(file, fields);
  }

  createFolder(parent: string, name: string): string {
    const folder = `${parent}/${name}`;
    fs.mkdirSync(this.abs(folder), { recursive: false });
    this.changed();
    return folder;
  }

  /** A new folder in `parent`, numbered after the last one there. */
  numberedFolder(parent: string, name: string, id: string): string {
    let last = 0;
    try {
      for (const entry of fs.readdirSync(this.abs(parent), { withFileTypes: true })) {
        const number = /^(\d+)-/.exec(entry.name);
        if (entry.isDirectory() && number) last = Math.max(last, Number(number[1]));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return `${parent}/${pad(last)}-${slug(name, id)}`;
  }

  /** The refused files by project-relative path, each with the reason the Trash gave (keyed by absolute path). */
  private refusal(relatives: string[], reasons: Map<string, string>): TrashRefusedError {
    return new TrashRefusedError(new Map(relatives.map((relative) => [relative, reasons.get(this.abs(relative)) ?? null])));
  }

  trash(relatives: string[]): void {
    const present = relatives.filter((relative) => fs.existsSync(this.abs(relative)));
    if (!present.length) return;
    const reasons = new Map<string, string>();
    const survivors = new Set(
      moveManyToSystemTrash(
        present.map((relative) => this.abs(relative)),
        reasons,
      ),
    );
    this.changed();
    if (survivors.size)
      throw this.refusal(
        present.filter((relative) => survivors.has(this.abs(relative))),
        reasons,
      );
  }

  /**
   * Put folders in this order under `parent`, numbering them 01, 02, ...
   * Two passes through temporary names, so neighbours never collide.
   */
  renumber(parent: string, folders: string[], names: string[], ids: string[]): Map<string, string> {
    const moved = new Map<string, string>();
    const plans = folders
      .map((current, index) => {
        const kept = path.posix.basename(current).replace(/^\d+-/, "");
        // A reorder cut off between its passes leaves a temporary name; never keep it.
        const suffix = kept.startsWith(".valryn-reorder-") ? slug(names[index], ids[index]) : kept;
        return { current, final: `${parent}/${pad(index)}-${suffix}` };
      })
      .filter((plan) => plan.current !== plan.final);
    // The cut names files inside these folders by path; it must read before they move, so it can follow them.
    this.readCut(plans.map((plan) => `${plan.current}/`));
    const temporary = plans.map((plan) => {
      const temp = `${parent}/.valryn-reorder-${crypto.randomUUID()}`;
      this.rename(plan.current, temp, false);
      return { ...plan, temp };
    });
    for (const plan of temporary) {
      this.rename(plan.temp, plan.final, false);
      moved.set(plan.current, plan.final);
    }
    this.repointFolders(moved);
    return moved;
  }

  /** Move a folder; paths other shots give from the project root follow it. */
  rename(from: string, to: string, repoint = true): void {
    if (repoint) this.readCut([`${from}/`]);
    fs.mkdirSync(path.dirname(this.abs(to)), { recursive: true });
    renameWithRetrySync(this.abs(from), this.abs(to));
    this.changed();
    if (repoint) this.repointFolders(new Map([[from, to]]));
  }

  /**
   * After folders moved, rewrite every shot.json path that named a file inside
   * one of them from the project root, and every path cut.json and its undo
   * history name there. Paths relative to a shot's own folder move with it and
   * need nothing.
   */
  repointFolders(moves: Map<string, string>): void {
    if (!moves.size) return;
    const moved = folderMove(moves);
    const move = (value: unknown) => (typeof value === "string" ? moved(value) : value);
    this.repointCut(moved);
    for (const shot of requireProjectModel(this.projectId, this.db).shots) {
      const file = `${shot.folder}/shot.json`;
      const current = this.readJson(file);
      if (!current) continue;
      const fields: Json = {};
      for (const key of ["pinned_take"]) {
        if (move(current[key]) !== current[key]) fields[key] = move(current[key]);
      }
      const conditioning = current.conditioning as Json | null | undefined;
      const next =
        conditioning?.mode === "references" && Array.isArray(conditioning.references)
          ? { ...conditioning, references: conditioning.references.map(move) }
          : conditioning && (conditioning.mode === "start" || conditioning.mode === "start_end")
            ? {
                ...conditioning,
                start: move(conditioning.start),
                ...(conditioning.mode === "start_end" ? { end: move(conditioning.end) } : {}),
              }
            : conditioning;
      if (JSON.stringify(next) !== JSON.stringify(conditioning)) fields.conditioning = next;
      if (Object.keys(fields).length) this.patch(file, fields);
    }
    this.repointLineage(moved);
  }

  /**
   * Put what every sidecar says its file was made from through `move`. The
   * version stacks and the delete guard read those paths: one left behind
   * frees a source take for deletion while files made from it remain.
   */
  private repointLineage(move: (relative: string) => string): void {
    const { scan } = requireProjectModel(this.projectId, this.db);
    for (const media of [...allMedia(scan), ...scan.exports]) {
      if (!movedLineage(media.sidecar, move)) continue;
      const file = this.sidecarPath(media.path);
      const current = this.readJson(file);
      const fields = movedLineage(current as SidecarFile | undefined, move);
      if (fields) this.writeJson(file, { ...current, ...fields });
    }
  }

  writeScript(text: string): void {
    writeTextAtomicSync(this.abs("script.md"), text);
    this.changed();
  }

  // -------------------------------------------------------------------------
  // Media

  mediaPath(mediaId: string): string | null {
    return this.model.media.get(mediaId)?.path ?? null;
  }

  sidecarPath(mediaPath: string): string {
    return mediaPath.slice(0, -path.posix.extname(mediaPath).length) + ".json";
  }

  /** A sidecar for a file that has none, so its id and fields survive a move or an edit. */
  defaultSidecar(mediaPath: string, kind: "image" | "video" | "audio", role: SidecarFile["role"]): SidecarFile {
    const media = allMedia(this.model.scan).find((item) => item.path === mediaPath);
    return {
      id: derivedId(this.projectId, `media:${mediaPath}`),
      kind,
      role,
      created_at: new Date(media?.modifiedMs ?? Date.now()).toISOString(),
      origin: "imported",
    };
  }

  /** Set fields on a media file's sidecar, writing one if it has none. An export (a transcript of the mix) is found too, though it is outside the media model. */
  updateSidecar(id: string, fields: Json): void {
    const exported = this.model.scan.exports.find((media) => mediaId(this.projectId, media) === id);
    const entry =
      this.model.media.get(id) ??
      (exported && exported.kind !== "image" ? { path: exported.path, kind: exported.kind, sidecar: exported.sidecar } : undefined);
    if (!entry) throw Object.assign(new Error("Media not found in this project."), { status: 404 });
    const relative = this.sidecarPath(entry.path);
    const role = exported
      ? (entry.sidecar?.role ?? "export")
      : roleForFolder(path.posix.dirname(entry.path), entry.kind, entry.sidecar?.role);
    const current = this.readJson(relative) ?? this.defaultSidecar(entry.path, entry.kind, role);
    const next: Json = { ...current };
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    this.writeJson(relative, sidecarSchema.parse(next) as Json);
  }

  /**
   * Move a media file and its sidecar into `folder` under the next
   * `<role>-NN` name, one past the highest there as a landed file gets, and
   * point every entity that named it at the new path. Cues in cut.json that
   * play it follow it in the same step: when cut.json cannot be rewritten,
   * the move is refused or undone, so a cue never names a file that moved.
   */
  moveMedia(mediaId: string, folder: string, role?: SidecarFile["role"]): string {
    const entry = this.model.media.get(mediaId);
    if (!entry) throw Object.assign(new Error("Media not found in this project."), { status: 404 });
    if (path.posix.dirname(entry.path) === folder) return entry.path;
    // The cut may name this file (a take, a still, a cue, a layer clip); it must read so it can follow.
    this.readCut([entry.path]);
    const sidecarRel = this.sidecarPath(entry.path);
    const sidecar = (this.readJson(sidecarRel) ?? this.defaultSidecar(entry.path, entry.kind, entry.sidecar?.role ?? "view")) as Json;
    const nextRole = role ?? roleForFolder(folder, entry.kind, sidecar.role);
    const next = sidecarSchema.parse({ ...sidecar, role: nextRole }) as Json;
    const extension = path.posix.extname(entry.path).toLowerCase();
    fs.mkdirSync(this.abs(folder), { recursive: true });
    let landed: string | null = null;
    const highest = highestNumber(fs.readdirSync(this.abs(folder)), nextRole);
    for (let index = highest + 1; index <= 9999 && !landed; index++) {
      const base = `${nextRole}-${String(index).padStart(2, "0")}`;
      if (fs.existsSync(this.abs(`${folder}/${base}.json`)) || fs.existsSync(this.abs(`${folder}/${base}${extension}`))) continue;
      // Reserve the sidecar name first; a rename never overwrites on Windows, but may elsewhere.
      if (!createExclusiveText(this.abs(`${folder}/${base}.json`), `${JSON.stringify(next, null, 2)}\n`)) continue;
      try {
        renameWithRetrySync(this.abs(entry.path), this.abs(`${folder}/${base}${extension}`));
      } catch (error) {
        fs.rmSync(this.abs(`${folder}/${base}.json`), { force: true });
        throw error;
      }
      landed = `${folder}/${base}${extension}`;
    }
    if (!landed) throw new Error(`No free name in ${folder}.`);
    try {
      this.repointCut((value) => (value === entry.path ? landed! : value));
    } catch (error) {
      renameWithRetrySync(this.abs(landed), this.abs(entry.path));
      fs.rmSync(this.abs(this.sidecarPath(landed)), { force: true });
      throw error;
    }
    fs.rmSync(this.abs(sidecarRel), { force: true });
    this.changed();
    this.repointMedia(entry.path, landed);
    this.repointLineage((value) => (value === entry.path ? landed! : value));
    return landed;
  }

  /**
   * cut.json as it stands, or null when there is none. One that does not read
   * is refused (409) when its text names any of `mentions`, since those paths
   * could not follow a move; otherwise it is left alone and null returned.
   */
  private readCut(mentions: string[] = []): Json | null {
    let text: string;
    try {
      text = fs.readFileSync(this.abs(CUT_FILE), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let cut: Json | null = null;
    try {
      cut = parseProjectJson(text);
    } catch {
      cut = null;
    }
    if (cut && cutSchema.safeParse(cut).success) return cut;
    if (mentions.some((mention) => text.includes(mention))) {
      throw Object.assign(new Error("cut.json does not read, so the files it names could not follow this move. Fix cut.json first."), {
        status: 409,
      });
    }
    return null;
  }

  /**
   * Put every project path cut.json names (takes, stills, backdrops, cues,
   * layer clips, its look and subtitles) through `move`, and the same in its
   * undo and redo snapshots, so neither the cut nor an undo names a file
   * where it no longer is.
   */
  repointCut(move: (relative: string) => string): void {
    const cut = this.readCut();
    if (cut) {
      const next = repointPaths(cut, move) as Json;
      if (JSON.stringify(next) !== JSON.stringify(cut)) this.writeJson(CUT_FILE, next);
    }
    for (const stack of ["undo", "redo"]) {
      let dir: string;
      let names: string[];
      try {
        dir = this.abs(`${CUT_HISTORY}/${stack}`);
        names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const name of names) {
        const file = path.join(dir, name);
        let snapshot: { text: string; srt?: { path: string; text: string }; more?: Array<{ path: string; text: string }> };
        let state: unknown;
        try {
          snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
          state = parseProjectJson(snapshot.text);
        } catch {
          continue;
        }
        const next = repointPaths(state, move);
        const srtPath = snapshot.srt ? move(snapshot.srt.path) : undefined;
        const more = snapshot.more?.map((srt) => ({ ...srt, path: move(srt.path) }));
        if (
          JSON.stringify(next) === JSON.stringify(state) &&
          srtPath === snapshot.srt?.path &&
          JSON.stringify(more) === JSON.stringify(snapshot.more)
        )
          continue;
        writeJsonAtomicSync(file, {
          ...snapshot,
          text: `${JSON.stringify(next, null, 2)}
`,
          ...(snapshot.srt ? { srt: { ...snapshot.srt, path: srtPath } } : {}),
          ...(more ? { more } : {}),
        });
      }
    }
  }

  /** Entity fields that named a moved file follow it. */
  repointMedia(from: string, to: string | null): void {
    const all = allMedia(this.model.scan);
    for (const shot of this.model.shots) {
      const current = this.readJson(`${shot.folder}/shot.json`);
      if (!current) continue;
      const rel = (value: unknown) => {
        if (typeof value !== "string") return value;
        const media = findMedia(all, shot.folder, value);
        if (media?.path !== from) return value;
        if (to === null) return null;
        return to.startsWith(`${shot.folder}/`) ? to.slice(shot.folder.length + 1) : to;
      };
      const fields: Json = {};
      for (const key of ["pinned_take"]) {
        if (current[key] && rel(current[key]) !== current[key]) fields[key] = rel(current[key]) ?? undefined;
      }
      const conditioning = current.conditioning as Json | null | undefined;
      if (conditioning?.mode === "references" && Array.isArray(conditioning.references)) {
        const refs = conditioning.references.map(rel).filter((value: unknown) => value !== null);
        if (JSON.stringify(refs) !== JSON.stringify(conditioning.references)) {
          fields.conditioning = refs.length ? { mode: "references", references: refs } : null;
        }
      } else if (conditioning && (conditioning.mode === "start" || conditioning.mode === "start_end")) {
        const start = rel(conditioning.start);
        const end = conditioning.mode === "start_end" ? rel(conditioning.end) : undefined;
        if (start !== conditioning.start || end !== conditioning.end) {
          // A frame that left the project leaves the shot without it, rather than naming a file that is gone.
          fields.conditioning = !start
            ? null
            : conditioning.mode === "start_end" && end
              ? { mode: "start_end", start, end }
              : { mode: "start", start };
          if (!start) fields.generator = "frames";
        }
      }
      if (Object.keys(fields).length) this.patch(`${shot.folder}/shot.json`, fields);
    }
    for (const asset of this.model.assets) {
      if (asset.kind === "storyboard" || asset.favorite_path !== from) continue;
      const favorite = to && to.startsWith(`${asset.folder}/`) ? to.slice(asset.folder.length + 1) : undefined;
      this.patch(`${asset.folder}/${asset.kind}.json`, { favorite });
    }
  }

  /**
   * Send media files to Trash, then the sidecars of those that went. A file
   * the Trash refused keeps its sidecar, so it stays listed as what it is.
   * Entity fields that named a trashed file are cleared.
   */
  trashMedia(mediaIds: string[]): number {
    return this.trashFiles(mediaIds.map((id) => this.mediaPath(id)).filter((value): value is string => !!value));
  }

  /** `trashMedia` by project-relative path, for files outside the media model such as exports. */
  trashFiles(relativePaths: string[]): number {
    const paths = [...new Set(relativePaths)];
    if (!paths.length) return 0;
    const deferred = deferredTrash.getStore();
    if (deferred) {
      for (const relative of paths) deferred.add(relative);
      return paths.length;
    }
    const reasons = new Map<string, string>();
    const survivors = new Set(
      moveManyToSystemTrash(
        paths.map((relative) => this.abs(relative)),
        reasons,
      ),
    );
    this.changed();
    const gone = paths.filter((relative) => !survivors.has(this.abs(relative)));
    // Only media has a sidecar: the .json beside an .srt or a zip is the sidecar of the film of the same name.
    const sidecars = gone
      .filter((relative) => MEDIA_EXTENSIONS[path.posix.extname(relative).toLowerCase()])
      .map((relative) => this.abs(this.sidecarPath(relative)))
      .filter((file) => fs.existsSync(file));
    const stuck = new Set(sidecars.length ? moveManyToSystemTrash(sidecars, reasons) : []);
    for (const relative of gone) this.repointMedia(relative, null);
    if (survivors.size || stuck.size) {
      throw this.refusal(
        [
          ...paths.filter((relative) => survivors.has(this.abs(relative))),
          ...gone.map((relative) => this.sidecarPath(relative)).filter((relative) => stuck.has(this.abs(relative))),
        ],
        reasons,
      );
    }
    return gone.length;
  }

  /** Copy (or move) a file from outside the folder into it, beside a new sidecar. */
  land(
    source: string,
    target: FolderJobTarget,
    sidecar: Omit<SidecarFile, "id" | "role" | "created_at" | "origin"> & Json,
    options: { move?: boolean; origin?: "valryn" | "imported" } = {},
  ): LandedOutput {
    const landed = landFolderMedia(this.root, target, source, sidecar, options.origin);
    if (options.move) fs.rmSync(source, { force: true });
    this.changed();
    return landed;
  }
}

const ENTITY_SCHEMAS: Record<string, (typeof schemas)[keyof typeof schemas]> = {
  "valryn.json": schemas.project,
  "character.json": schemas.character,
  "location.json": schemas.location,
  "object.json": schemas.object,
  "scene.json": schemas.scene,
  "shot.json": schemas.shot,
};

function assertValidEntity(relative: string, value: Json): void {
  const schema = ENTITY_SCHEMAS[path.posix.basename(relative)];
  if (!schema) return;
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw Object.assign(new Error(`${relative}: ${issue.path.join(".") || "file"} ${issue.message}`), { status: 400 });
  }
}

/** A file's role from where it lives: the name it lands under there. */
export function roleForFolder(folder: string, kind: "image" | "video" | "audio", fallback?: SidecarFile["role"]): SidecarFile["role"] {
  const leaf = path.posix.basename(folder);
  if (leaf === "takes") return "take";
  if (leaf === "storyboards") return fallback === "closing" ? "closing" : "opening";
  if (leaf === "images") return folder.startsWith("characters/") ? "sheet" : "view";
  if (leaf === "videos") return folder.startsWith("unassigned/") ? (fallback ?? "take") : "turnaround";
  if (leaf === "audio") return fallback === "music" || fallback === "sfx" ? fallback : "speech";
  return fallback ?? (kind === "video" ? "take" : kind === "audio" ? "speech" : "view");
}

/** Create a file whole (atomic-write.ts), or false when the name is taken. */
function createExclusiveText(target: string, text: string): boolean {
  try {
    createTextSync(target, text);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export function editProject(projectId: string, db: Database.Database = getDb()): ProjectEditor {
  return new ProjectEditor(projectId, db);
}
