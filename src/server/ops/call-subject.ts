import path from "node:path";
import type Database from "better-sqlite3";
import type { AgentCall, CallSubject, SubjectKind } from "../logs";
import { readCut, derivedItemId } from "../project-fs/cut";
import { readNotes } from "../project-fs/review-notes";
import { allMedia, mediaId } from "../project-fs/model";
import { currentTake, findScannedShot, type ProjectMedia, type ScannedProject } from "../project-fs/scan";

/*
  What an agent's call was about, for Activity: the shot, scene, reference or
  file it named, else how many of something it listed. A name is looked up in
  the project as it was before the op ran, so a call that removes something can
  still say what it removed, and a cue, item, clip, note or job id is shown as
  the file or shot it stands for.

  Nothing else of the input is kept. A name is recorded only when it is an id,
  a path in the project, or finds something in it; any other text a caller sent
  under one of these keys leaves a count behind, never itself. Reading the
  project can fail without consequence: the call is then counted too.
*/

/** The inputs that name what a call is about, in the order one is chosen, and what each names. */
const KEYS: ReadonlyArray<readonly [key: string, kind: SubjectKind]> = [
  ["shot", "shot"],
  ["shot_id", "shot"],
  ["scene", "scene"],
  ["scene_id", "scene"],
  ["asset", "asset"],
  ["asset_id", "asset"],
  ["character", "asset"],
  ["media", "file"],
  ["media_id", "file"],
  ["media_ids", "file"],
  ["image_id", "file"],
  ["take_id", "file"],
  ["source_take_id", "file"],
  ["video_path", "file"],
  ["videos", "file"],
  ["path", "file"],
  ["export", "file"],
  ["note_id", "note"],
  ["note_ids", "note"],
  ["composition", "composition"],
  ["shots", "shot"],
  ["scenes", "scene"],
  ["scene_ids", "scene"],
  ["assets", "asset"],
  ["targets", "asset"],
  ["owner", "asset"],
  ["item_id", "item"],
  ["item_ids", "item"],
  ["cue_id", "cue"],
  ["cue_ids", "cue"],
  ["clip_id", "clip"],
  ["clip_ids", "clip"],
  ["items", "item"],
  ["cues", "cue"],
  ["cuts", "cut"],
  ["job_ids", "job"],
  ["batch_id", "batch"],
  ["batch_ids", "batch"],
];

/** Keys that name a thing in one op and something else in the rest. */
const OP_KEYS: Record<string, ReadonlyArray<readonly [string, SubjectKind]>> = {
  label_voice: [["voice", "file"]],
  // These are catalog names, not items of the cut.
  preview_motion_catalog: [["items", "catalog_item"]],
};

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const ROOTS = /^(?:scenes|characters|locations|objects|unassigned|cut|voices|exports|images|\.valryn)\//;
const LONGEST_PATH = 240;

/** A value as a project-relative path, or null when it is not one: a name, a sentence or a web address is not. */
function asPath(value: string): string | null {
  const named = value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (named.length > LONGEST_PATH || /[\r\n]|:\/\//.test(named)) return null;
  return ROOTS.test(named) || /^[^/\s]+(?:\/[^/]+)*\.(?:png|jpe?g|webp|mp4|mov|webm|mp3|wav|m4a|flac|srt)$/i.test(named) ? named : null;
}

type Place = { kind: "shot" | "scene" | "asset"; id: string; path: string };

/** The shots, scenes, references and files of one scan, by every way a call names them. */
class ProjectNames {
  private media: Map<string, ProjectMedia> | null = null;
  constructor(
    private readonly projectId: string,
    readonly scan: ScannedProject,
  ) {}

  shot(key: string): Place | null {
    const found = findScannedShot(this.scan, key);
    return found && { kind: "shot", id: found.shot.data.id, path: found.shot.path };
  }

  scene(key: string): Place | null {
    const found = this.scan.scenes.find((scene) => scene.data.id === key || scene.path === key || path.posix.basename(scene.path) === key);
    return found ? { kind: "scene", id: found.data.id, path: found.path } : null;
  }

  asset(key: string): Place | null {
    const found = [...this.scan.characters, ...this.scan.locations, ...this.scan.objects].find(
      (asset) => asset.data.id === key || asset.path === key || path.posix.basename(asset.path) === key || asset.data.name === key,
    );
    return found ? { kind: "asset", id: found.data.id, path: found.path } : null;
  }

  /** The shot, scene or reference whose folder holds a path. */
  owner(file: string): CallSubject["owner"] {
    for (const scene of this.scan.scenes) {
      if (!file.startsWith(`${scene.path}/`)) continue;
      const shot = scene.shots.find((entry) => file.startsWith(`${entry.path}/`));
      return shot ? { kind: "shot", id: shot.data.id } : { kind: "scene", id: scene.data.id };
    }
    const asset = [...this.scan.characters, ...this.scan.locations, ...this.scan.objects].find((entry) =>
      file.startsWith(`${entry.path}/`),
    );
    return asset ? { kind: "asset", id: asset.data.id } : undefined;
  }

  /** A file or folder by its path. */
  at(kind: "file" | "composition", file: string): CallSubject {
    const owner = this.owner(file);
    return { kind, path: file, ...(owner ? { owner } : {}) };
  }

  file(key: string): CallSubject | null {
    if (!this.media) {
      this.media = new Map();
      for (const media of [...allMedia(this.scan), ...this.scan.exports]) {
        this.media.set(media.path, media);
        this.media.set(mediaId(this.projectId, media), media);
      }
    }
    const media = this.media.get(key.replaceAll("\\", "/"));
    if (media) return this.at("file", media.path);
    const named = asPath(key);
    return named ? this.at("file", named) : null;
  }

  any(key: string): CallSubject | null {
    return this.shot(key) ?? this.scene(key) ?? this.asset(key) ?? this.file(key);
  }
}

interface ProjectAt {
  projectId: string;
  root: string;
  scan: ScannedProject;
  db: Database.Database;
}

/** What the cut held before the op: the file or shot each item, cue and clip id stands for. */
async function cutNames(project: ProjectAt, names: ProjectNames) {
  const { cut } = await readCut(project.root);
  const ofItem = (item: object): CallSubject | null => {
    const { shot, take, image } = item as { shot?: string; take?: string; image?: string };
    return (shot ? names.shot(shot) : null) ?? (take ? names.file(take) : null) ?? (image ? names.file(image) : null);
  };
  // Without an edit list the cut is every current take, and its items take their ids from their place in it.
  const edit: object[] =
    cut.edit ??
    project.scan.scenes
      .flatMap((scene) => scene.shots)
      .filter((shot) => currentTake(shot))
      .map((shot) => ({ shot: shot.data.id }));
  return {
    ofItem,
    item: (id: string) => {
      const found = edit.find((item, index) => ((item as { id?: string }).id ?? derivedItemId(index, item)) === id);
      return found ? ofItem(found) : null;
    },
    cue: (id: string) => {
      const found = cut.cues.find((cue) => cue.id === id);
      return found ? names.file(found.path) : null;
    },
    clip: (id: string) => {
      const found = [...cut.layers.overlay, ...cut.layers.graphics].find((clip) => clip.id === id);
      return found ? names.file(found.path) : null;
    },
  };
}

/** What jobs write into, from the folder their params name. */
function jobSubjects(project: ProjectAt, rows: Array<{ params_json: string | null }>, names: ProjectNames): Array<CallSubject | null> {
  return rows.map((row) => {
    let target: unknown;
    try {
      target = JSON.parse(row.params_json || "{}").folder?.target_id;
    } catch {
      /* A job without readable params names no folder. */
    }
    return typeof target === "string" ? (names.shot(target) ?? names.scene(target) ?? names.asset(target)) : null;
  });
}

/** One thing when every entry names the same one, else how many there are. */
function oneOrCount(kind: SubjectKind, found: Array<CallSubject | null>, count = found.length): CallSubject {
  const [first] = found;
  return first && found.every((entry) => JSON.stringify(entry) === JSON.stringify(first)) ? first : { kind, count };
}

function chosen(op: string, input: unknown): { kind: SubjectKind; values: unknown[] } | undefined {
  if (!input || typeof input !== "object") return undefined;
  for (const [key, kind] of OP_KEYS[op] ?? KEYS) {
    const value = (input as Record<string, unknown>)[key];
    // "unassigned" is where generate_images puts stills no reference owns, not a reference.
    const values = (Array.isArray(value) ? value : [value]).filter(
      (entry) => entry !== undefined && entry !== null && entry !== "" && entry !== "unassigned",
    );
    if (values.length) return { kind, values };
  }
  return undefined;
}

/** What a call names when the project cannot be read: how many of what, or nothing. */
export function countSubject(op: string, input: unknown): CallSubject | undefined {
  const named = chosen(op, input);
  return named && { kind: named.kind, count: named.values.length };
}

/** What a call names, read from the project before the op runs. Never throws. */
export async function callSubject(op: string, input: unknown, project: ProjectAt): Promise<CallSubject | undefined> {
  const named = chosen(op, input);
  if (!named) return undefined;
  try {
    const { kind, values } = named;
    const names = new ProjectNames(project.projectId, project.scan);
    const words = values.filter((value): value is string => typeof value === "string");
    if (kind === "shot" || kind === "scene" || kind === "asset") {
      return oneOrCount(
        kind,
        values.map((value) => {
          if (typeof value !== "string") return null;
          // An id that is not here yet (import_asset keeps the other project's) still names its own.
          return (
            names[kind](value) ??
            (UUID.test(value) ? { kind, id: value, count: 1 } : asPath(value) ? names.at("file", asPath(value)!) : null)
          );
        }),
      );
    }
    if (kind === "file")
      return oneOrCount(
        kind,
        values.map((value) => (typeof value === "string" ? names.file(value) : null)),
      );
    if (kind === "composition")
      return oneOrCount(
        kind,
        words.map((value) => {
          const folder = asPath(value);
          return folder ? names.at("composition", folder) : null;
        }),
      );
    if (kind === "item" || kind === "cue" || kind === "clip") {
      const cut = await cutNames(project, names);
      return oneOrCount(
        kind,
        values.map((value) => {
          if (typeof value === "string") return cut[kind](value);
          const { cue_id, path: file, shot_id } = (value ?? {}) as { cue_id?: string; path?: string; shot_id?: string };
          if (kind === "cue")
            return (cue_id ? cut.cue(cue_id) : null) ?? (file ? names.file(file) : null) ?? (shot_id ? names.shot(shot_id) : null);
          return cut.ofItem((value ?? {}) as object);
        }),
      );
    }
    if (kind === "note") {
      const notes = await readNotes(project.root);
      return oneOrCount(
        kind,
        words.map((id) => {
          const note = notes.find((entry) => entry.id === id);
          return note ? names.file(note.export) : null;
        }),
      );
    }
    if (kind === "job") {
      const rows = project.db
        .prepare(`SELECT params_json FROM jobs WHERE project_id = ? AND id IN (${words.map(() => "?").join(",")})`)
        .all(project.projectId, ...words) as Array<{ params_json: string | null }>;
      return rows.length === words.length ? oneOrCount(kind, jobSubjects(project, rows, names)) : { kind, count: words.length };
    }
    if (kind === "batch" && words.length === 1) {
      const rows = project.db
        .prepare(
          "SELECT params_json FROM jobs WHERE project_id = ? AND json_valid(params_json) AND json_extract(params_json, '$.batch_id') = ?",
        )
        .all(project.projectId, words[0]) as Array<{ params_json: string | null }>;
      if (rows.length) return oneOrCount("job", jobSubjects(project, rows, names));
    }
    return { kind, count: values.length };
  } catch {
    return countSubject(op, input);
  }
}

/** Whether a call only asks what it would do: it changes nothing, whatever its op usually does. */
export function isDryRun(input: unknown): boolean {
  const { dry_run, plan } = (input ?? {}) as { dry_run?: unknown; plan?: unknown };
  return dry_run === true || plan === true;
}

/** Calls recorded as a bare name, before subjects had a kind, looked up in the project as it is now. */
export function nameOldSubjects(calls: AgentCall[], project: { projectId: string; scan: ScannedProject }): AgentCall[] {
  const names = new ProjectNames(project.projectId, project.scan);
  const found = new Map<string, CallSubject | null>();
  return calls.map((call) => {
    const old = call.subject?.kind === "unknown" ? call.subject.name : undefined;
    if (!old) return call;
    if (!found.has(old)) found.set(old, names.any(old));
    const subject = found.get(old);
    return subject ? { ...call, subject } : call;
  });
}
