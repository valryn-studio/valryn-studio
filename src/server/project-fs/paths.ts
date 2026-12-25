import { lstatSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Whether `candidate` lies inside `root`, lexically: the one containment test
 * every path resolver uses (project folders, the media directory, a models
 * folder). The root itself counts only with `allowRoot`. A name that merely
 * starts with two dots (`..notes`) is inside.
 */
export function pathWithin(root: string, candidate: string, options: { allowRoot?: boolean } = {}): boolean {
  const relative = path.relative(root, candidate);
  if (relative === "") return options.allowRoot === true;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const inside = (root: string, candidate: string) => pathWithin(root, candidate, { allowRoot: true });

/** Whether a registered folder is still itself: one replaced by a link to somewhere else is not the folder that was registered. */
export function rootUnchanged(root: string, realRoot: string): boolean {
  const expected = path.resolve(root);
  return process.platform === "win32" ? realRoot.toLowerCase() === expected.toLowerCase() : realRoot === expected;
}

function assertRootUnchanged(root: string, realRoot: string): void {
  if (!rootUnchanged(root, realRoot)) throw new Error("Project folder moved or changed.");
}

export function assertProjectRelativePath(relativePath: string): void {
  // A colon anywhere names a drive or an NTFS alternate data stream, never a project file.
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.includes(":") || relativePath.includes("\\")) {
    throw new Error("Path must be relative to the project folder.");
  }
  if (relativePath.split("/").some((part) => part === ".." || part === "." || part === "")) {
    throw new Error("Path traversal is not allowed.");
  }
}

/** Resolve an existing file or directory without following a junction outside root. */
export async function resolveProjectPath(root: string, relativePath: string): Promise<string> {
  assertProjectRelativePath(relativePath);
  return resolveWithin(await realRootOf(root), relativePath);
}

async function realRootOf(root: string): Promise<string> {
  const realRoot = await realpath(root);
  assertRootUnchanged(root, realRoot);
  return realRoot;
}

async function resolveWithin(realRoot: string, relativePath: string): Promise<string> {
  assertProjectRelativePath(relativePath);
  const lexical = path.resolve(realRoot, ...relativePath.split("/"));
  if (!inside(realRoot, lexical)) throw new Error("Path leaves project folder.");
  const actual = await realpath(lexical);
  if (!inside(realRoot, actual)) throw new Error("Path leaves project folder.");
  return actual;
}

export type PathResolver = (relativePath: string) => Promise<string>;

/**
 * `resolveProjectPath` for one read of many files: the root is checked once
 * and each path resolved once. Make one per read and let it go after, so a
 * folder or link that changes later is checked again.
 */
export function projectPathResolver(root: string): PathResolver {
  const realRoot = realRootOf(root);
  realRoot.catch(() => {});
  const known = new Map<string, Promise<string>>();
  return (relativePath) => {
    let resolved = known.get(relativePath);
    if (!resolved) known.set(relativePath, (resolved = realRoot.then((folder) => resolveWithin(folder, relativePath))));
    return resolved;
  };
}

/** `resolveNewProjectPath` for synchronous callers: every file edit Valryn makes. */
export function resolveNewProjectPathSync(root: string, relativePath: string): string {
  assertProjectRelativePath(relativePath);
  const realRoot = realpathSync.native(root);
  assertRootUnchanged(root, realRoot);
  let current = realRoot;
  for (const part of relativePath.split("/")) {
    current = path.join(current, part);
    if (!lstatSync(current, { throwIfNoEntry: false })) continue;
    // Something is here. If it resolves to nothing it is a dangling link, which a write would follow out of the folder.
    let actual: string | null = null;
    try {
      actual = realpathSync.native(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!actual || !inside(realRoot, actual)) throw new Error("Path leaves project folder.");
    current = actual;
  }
  if (!inside(realRoot, current)) throw new Error("Path leaves project folder.");
  return current;
}

/** Resolve a new output path, checking every existing ancestor for junction escape. */
export async function resolveNewProjectPath(root: string, relativePath: string): Promise<string> {
  assertProjectRelativePath(relativePath);
  const realRoot = await realpath(root);
  assertRootUnchanged(root, realRoot);
  const parts = relativePath.split("/");
  let current = realRoot;
  for (const part of parts) {
    current = path.join(current, part);
    const missing = (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    };
    if (!(await lstat(current).catch(missing))) continue;
    const actual = await realpath(current).catch(missing);
    // As in the synchronous one: a dangling link is refused.
    if (!actual || !inside(realRoot, actual)) throw new Error("Path leaves project folder.");
    current = actual;
  }
  if (!inside(realRoot, current)) throw new Error("Path leaves project folder.");
  return current;
}
