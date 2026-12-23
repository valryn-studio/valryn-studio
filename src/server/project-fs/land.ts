import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathWithin, resolveNewProjectPathSync } from "./paths";
import { sidecarSchema, type SidecarFile } from "./format";
import { parseProjectJson } from "./json";

/*
  Where a finished job's media goes inside a project folder.

  The queue worker runs synchronous ingest code, so this is synchronous too.
  It only ever adds files: the media under the next `<role>-NN` name, one past
  the highest in its folder, then its sidecar. It never edits an entity file
  the agent or the user owns.
*/

export type FolderTargetKind = "character" | "location" | "object" | "shot" | "scene";
/** `voices` is the project's own voices/ folder, `cut` the cut's cut/audio/ and `overlays` its cut/overlays/ (rendered motion graphics); no entity owns them. */
export type FolderSubfolder = "images" | "videos" | "storyboards" | "audio" | "takes" | "voices" | "cut" | "overlays";

/** Stored in a queued job's params. The target is found again by id at landing time. */
export interface FolderJobTarget {
  target_id: string | null;
  target_kind: FolderTargetKind | null;
  subfolder: FolderSubfolder;
  role: SidecarFile["role"];
}

const ENTITY_FILES: Record<Exclude<FolderTargetKind, "shot" | "scene">, [string, string]> = {
  character: ["characters", "character.json"],
  location: ["locations", "location.json"],
  object: ["objects", "object.json"],
};

const inside = (root: string, candidate: string) => pathWithin(root, candidate);

/** The `id` an entity file holds, or null when it cannot be read. */
export function readId(file: string): string | null {
  try {
    return parseProjectJson(fs.readFileSync(file, "utf8"))?.id ?? null;
  } catch {
    return null;
  }
}

function directories(absolute: string): string[] {
  try {
    return fs
      .readdirSync(absolute, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** The target entity's current folder, relative to the root, or null when it is gone. */
export function findFolderTarget(root: string, kind: FolderTargetKind, id: string): string | null {
  if (kind === "scene") {
    for (const scene of directories(path.join(root, "scenes"))) {
      if (readId(path.join(root, "scenes", scene, "scene.json")) === id) return `scenes/${scene}`;
    }
    return null;
  }
  if (kind === "shot") {
    for (const scene of directories(path.join(root, "scenes"))) {
      for (const shot of directories(path.join(root, "scenes", scene, "shots"))) {
        if (readId(path.join(root, "scenes", scene, "shots", shot, "shot.json")) === id) {
          return `scenes/${scene}/shots/${shot}`;
        }
      }
    }
    return null;
  }
  const [collection, file] = ENTITY_FILES[kind];
  for (const folder of directories(path.join(root, collection))) {
    if (readId(path.join(root, collection, folder, file)) === id) return `${collection}/${folder}`;
  }
  return null;
}

function unassignedFolder(extension: string): string {
  const kind = [".mp4", ".mov", ".webm"].includes(extension)
    ? "videos"
    : [".mp3", ".wav", ".m4a", ".flac"].includes(extension)
      ? "audio"
      : "images";
  return `unassigned/${kind}`;
}

/** Link `source` to `destination` only if nothing is there yet. */
function createExclusive(source: string, destination: string): boolean {
  try {
    fs.linkSync(source, destination);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV") throw error;
  }
  try {
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * The highest `<role>-NN` number among these file names, media or sidecar, or
 * 0. New files take the one after it, so a deleted file's number is never
 * reused and the newest file always has the highest number.
 */
export function highestNumber(names: string[], role: string): number {
  const taken = new RegExp(`^${role}-(\\d+)\\.`);
  return Math.max(0, ...names.map((name) => Number(taken.exec(name)?.[1] ?? 0)));
}

export interface LandedOutput {
  /** Media path relative to the project root. */
  path: string;
  sidecar_path: string;
  /** True when the target entity was gone and the output went to `unassigned/`. */
  target_missing: boolean;
}

/**
 * Copy `source` into the project folder beside a validated sidecar.
 *
 * Never overwrites: a taken name, or a leftover sidecar with that name, moves
 * on to the next number. The media and sidecar are removed again if the
 * sidecar cannot be written, so a failure leaves nothing half-landed.
 */
export function landFolderMedia(
  root: string,
  target: FolderJobTarget,
  source: string,
  sidecarInput: Omit<SidecarFile, "id" | "role" | "created_at" | "origin"> & Record<string, unknown>,
  origin: SidecarFile["origin"] = "valryn",
): LandedOutput {
  const realRoot = fs.realpathSync.native(root);
  const extension = path.extname(source).toLowerCase();
  if (!/^\.[a-z0-9]{2,5}$/.test(extension)) throw new Error("Output has no usable file extension.");
  if (!fs.statSync(source).size) throw new Error("Provider output is empty.");

  let owner: string | null = null;
  if (target.target_id && target.target_kind) owner = findFolderTarget(realRoot, target.target_kind, target.target_id);
  const folder =
    target.subfolder === "voices"
      ? "voices"
      : target.subfolder === "cut"
        ? "cut/audio"
        : target.subfolder === "overlays"
          ? "cut/overlays"
          : owner
            ? `${owner}/${target.subfolder}`
            : unassignedFolder(extension);
  // Checked before anything is made, so a junction on the way creates nothing outside.
  const directory = resolveNewProjectPathSync(realRoot, folder);
  fs.mkdirSync(directory, { recursive: true });
  if (!inside(realRoot, fs.realpathSync.native(directory))) throw new Error("Output folder leaves the project folder.");

  const sidecar = sidecarSchema.parse({
    ...sidecarInput,
    id: crypto.randomUUID(),
    role: target.role,
    created_at: new Date().toISOString(),
    origin,
  });
  const temporary = path.join(directory, `.valryn-${crypto.randomUUID()}.json`);
  fs.writeFileSync(temporary, `${JSON.stringify(sidecar, null, 2)}\n`, { flag: "wx" });
  try {
    for (let index = highestNumber(fs.readdirSync(directory), target.role) + 1; index <= 9999; index++) {
      const base = `${target.role}-${String(index).padStart(2, "0")}`;
      const media = path.join(directory, `${base}${extension}`);
      const metadata = path.join(directory, `${base}.json`);
      if (fs.existsSync(metadata)) continue;
      if (!createExclusive(source, media)) continue;
      try {
        if (!createExclusive(temporary, metadata)) {
          fs.rmSync(media, { force: true });
          continue;
        }
      } catch (error) {
        fs.rmSync(media, { force: true });
        throw error;
      }
      return {
        path: `${folder}/${base}${extension}`,
        sidecar_path: `${folder}/${base}.json`,
        target_missing: Boolean(target.target_id && !owner),
      };
    }
    throw new Error("No free output name is available.");
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
