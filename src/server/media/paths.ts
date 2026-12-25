import fs from "fs";
import path from "path";
import { getDb } from "../db/connection";
import { pathWithin, rootUnchanged } from "../project-fs/paths";

/*
  Where media lives, and the one place that answers it.

  `VALRYN_MEDIA_DIR` exists because the test suite writes real files through the
  real routes, and pointed at the default it wrote them into the user's
  `data/assets` — the tree that is their backup unit.
  Production never sets it.
*/
export const MEDIA_ROOT = process.env.VALRYN_MEDIA_DIR
  ? path.resolve(process.env.VALRYN_MEDIA_DIR)
  : path.resolve(process.cwd(), "data", "assets");

/** The directory a project's media is written into. */
export function projectMediaDir(projectId: string): string {
  return path.join(MEDIA_ROOT, projectId);
}

/** The stored form of a path inside a project's staging media directory. */
export function storedProjectMediaPath(projectId: string, filename: string): string {
  return `/data/assets/${projectId}/${filename}`;
}

/*
  Resolve a path as stored in the database to somewhere on disk.

  The stored-path check comes FIRST, and that order is the whole function.
  `generations.file_path` is written with a leading slash —
  "/data/assets/<project>/<file>" — and on Windows `path.isAbsolute` says true
  to that, so testing for absolute first sent every lookup to
  `D:/data/assets/...`, which does not exist.
*/
export function resolveStoredMediaPath(filePath: string): string {
  if (filePath.startsWith("/data/assets/")) {
    return path.resolve(MEDIA_ROOT, filePath.slice("/data/assets/".length));
  }
  if (path.isAbsolute(filePath)) return path.resolve(filePath);
  return path.resolve(process.cwd(), filePath);
}

/**
 * Resolve anything the app hands around for one project's media — a stored
 * path, the `/api/media/` URL the browser sees, or a bare filename — to an
 * absolute path, or null if it does not land inside that project's directory.
 *
 * Three copies of this walk lived in the queue worker, one per background job,
 * each re-deriving `data/assets` by hand. A resolver that can be wrong in three
 * places is three chances to read someone else's file.
 */
export function resolveProjectMediaPath(filePath: string, projectId: string): string | null {
  if (!filePath || filePath.includes("\0")) return null;
  if (filePath.startsWith(FOLDER_MEDIA_PREFIX) || filePath.startsWith(`/api${FOLDER_MEDIA_PREFIX}`)) {
    return resolveFolderMediaPath(filePath, projectId);
  }

  const projectDir = projectMediaDir(projectId);
  let candidate: string;

  if (filePath.startsWith("/api/media/")) {
    candidate = path.resolve(MEDIA_ROOT, filePath.slice("/api/media/".length));
  } else if (filePath.startsWith("/data/assets/")) {
    candidate = path.resolve(MEDIA_ROOT, filePath.slice("/data/assets/".length));
  } else if (path.isAbsolute(filePath) || /^[a-zA-Z]:/.test(filePath) || filePath.startsWith("\\\\")) {
    candidate = path.resolve(filePath);
  } else {
    candidate = path.resolve(projectDir, filePath);
  }

  // A colon below the project folder names an NTFS alternate data stream, never a media file.
  if (path.relative(projectDir, candidate).includes(":")) return null;
  return realInside(projectDir, candidate) ? candidate : null;
}

/** True when `candidate` sits underneath `root` (never the root itself). */
const isInside = (root: string, candidate: string) => pathWithin(root, candidate);

/**
 * Lexical containment is not enough where a link can point out: follow the
 * nearest existing ancestor (or the file itself) and check its real path.
 */
function realInside(root: string, candidate: string): boolean {
  if (!isInside(root, candidate)) return false;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(root);
  } catch {
    // A root not made yet holds nothing to follow; one that is there but resolves to nothing is a dangling link.
    try {
      fs.lstatSync(root);
      return false;
    } catch {
      return true;
    }
  }
  let probe = candidate;
  for (;;) {
    try {
      const real = fs.realpathSync.native(probe);
      return probe === candidate ? isInside(realRoot, real) : real === realRoot || isInside(realRoot, real);
    } catch {
      // Something here that resolves to nothing is a dangling link: a write would follow it.
      if (fs.lstatSync(probe, { throwIfNoEntry: false })) return false;
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
}

/** Resolve a `/api/media/<...>` request, refusing anything outside the root. */
export function resolveMediaRequestPath(segments: string[]): string | null {
  if (!segments.length || segments.some((segment) => !segment || segment.includes(":"))) return null;
  const requested = segments.join(path.sep);
  if (path.isAbsolute(requested) || requested.startsWith("\\\\")) return null;

  const resolved = path.resolve(MEDIA_ROOT, requested);
  return realInside(MEDIA_ROOT, resolved) ? resolved : null;
}

/*
  The `/api/media/...` URL for a stored path. Defined in `src/media/media-url`
  so the browser can share it: this module imports node's `path`, which is why
  ~30 client call sites had each written the transform out by hand.
*/
export { mediaRequestUrl } from "../../media/media-url";

/**
 * Does this stored path name media inside `projectId`?
 *
 * Several callers use this as the only gate — `enqueueAssetImage`'s reference
 * list and the queue route's source/background paths never resolve afterwards
 * — so it has to agree with `resolveProjectMediaPath`. It did not: the escape
 * check looked for the substring "../", which a path *ending* in ".." does not
 * contain, so "/data/assets/<project>/.." passed a gate the resolver rejects.
 * Splitting into segments answers the question that was actually being asked.
 */
export function isStoredProjectMediaPath(filePath: string, projectId: string): boolean {
  if (typeof filePath !== "string") return false;
  if (folderRelativePath(filePath, projectId) !== null) return true;
  const normalized = filePath.replace(/\\/g, "/");
  const prefixMatches = normalized.startsWith(`/data/assets/${projectId}/`) || normalized.startsWith(`/api/media/${projectId}/`);
  if (!prefixMatches || normalized.includes(":") || normalized.includes("\u0000")) return false;
  return !normalized.split("/").includes("..");
}

/*
  Media inside a registered project folder is stored as
  `/project-media/<project>/<path relative to the folder>`. Only that prefix
  reaches the folder; the `/data/assets/` forms keep meaning the app's own
  media directory, so a folder project can never be reached through them.
*/
export const FOLDER_MEDIA_PREFIX = "/project-media/";

export function storedFolderMediaPath(projectId: string, relative: string): string {
  return `${FOLDER_MEDIA_PREFIX}${projectId}/${relative}`;
}

/** The folder-relative part of a stored folder path for this project, or null. */
export function folderRelativePath(filePath: string, projectId: string): string | null {
  if (!filePath || filePath.includes("\0") || filePath.includes("\\")) return null;
  const prefix = `${FOLDER_MEDIA_PREFIX}${projectId}/`;
  const rest = filePath.startsWith(prefix)
    ? filePath.slice(prefix.length)
    : filePath.startsWith(`/api${prefix}`)
      ? filePath.slice(`/api${prefix}`.length)
      : null;
  if (!rest || rest.includes(":")) return null;
  const parts = rest.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return rest;
}

function registeredFolderRoot(projectId: string): string | null {
  try {
    // The database layer imports this module too; getDb is only called here, never at load.
    const row = getDb().prepare("SELECT absolute_path FROM project_roots WHERE project_id = ?").get(projectId) as
      { absolute_path: string } | undefined;
    return row?.absolute_path ?? null;
  } catch {
    return null;
  }
}

/** Resolve a stored folder path, refusing anything whose real path leaves the folder. */
function resolveFolderMediaPath(filePath: string, projectId: string): string | null {
  const relative = folderRelativePath(filePath, projectId);
  if (relative === null) return null;
  const root = registeredFolderRoot(projectId);
  if (!root) return null;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(root);
  } catch {
    return null;
  }
  if (!rootUnchanged(root, realRoot)) return null;
  const candidate = path.resolve(realRoot, ...relative.split("/"));
  if (!isInside(realRoot, candidate)) return null;
  try {
    const actual = fs.realpathSync.native(candidate);
    return isInside(realRoot, actual) ? actual : null;
  } catch {
    // Not on disk yet: the nearest existing ancestor must still be inside.
    return realInside(realRoot, candidate) ? candidate : null;
  }
}
