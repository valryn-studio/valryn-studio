import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setBounded } from "../bounded-map";
import { pruneCacheDir, touchCacheEntry } from "./cache-prune";

/*
  A file's probe, kept per file version (path, size, modification time) in
  memory and in the app's cache, not the project, so the first read of a long
  cut after the app starts does not run one ffprobe per take, cue and layer
  clip again. A changed file is a new version and is probed again.
*/

const cacheRoot = process.env.VALRYN_CACHE_DIR
  ? path.join(path.resolve(process.env.VALRYN_CACHE_DIR), "probes")
  : path.resolve(process.cwd(), "data", "cache", "probes");

/** Every version of a changed file is a new entry, so old versions leave past this many. */
const MEMORY_MAX = 20_000;

declare global {
  // eslint-disable-next-line no-var
  var __valrynProbes: Map<string, unknown> | undefined;
}

/**
 * `probe(absolute)`'s answer for this version of the file: from memory, then
 * the cache, else probed now. An answer `keep` refuses (a file that did not
 * probe may be half written) is returned but probed again next time.
 */
export async function cachedProbe<T>(
  kind: string,
  absolute: string,
  probe: (absolute: string) => Promise<T>,
  keep: (value: T) => boolean = () => true,
): Promise<T> {
  const { size, mtimeMs } = await stat(absolute);
  const key = createHash("sha256")
    .update(JSON.stringify([kind, absolute, size, mtimeMs]))
    .digest("hex");
  const memory = (globalThis.__valrynProbes ??= new Map());
  if (memory.has(key)) return memory.get(key) as T;
  // Two reads of one new file at once (items encoding side by side) share one probe.
  const pending = probing.get(key);
  if (pending) return pending as Promise<T>;
  const read = readOrProbe(key, absolute, probe, keep, memory);
  probing.set(key, read);
  try {
    return await read;
  } finally {
    probing.delete(key);
  }
}

/** Probes running now, by key. */
const probing = new Map<string, Promise<unknown>>();

async function readOrProbe<T>(
  key: string,
  absolute: string,
  probe: (absolute: string) => Promise<T>,
  keep: (value: T) => boolean,
  memory: Map<string, unknown>,
): Promise<T> {
  const target = path.join(cacheRoot, `${key}.json`);
  try {
    const known = JSON.parse(await readFile(target, "utf8")) as { value: T };
    setBounded(memory, key, known.value, MEMORY_MAX);
    await touchCacheEntry(target);
    return known.value;
  } catch {
    /* Not probed yet. */
  }
  const value = await probe(absolute);
  if (!keep(value)) return value;
  setBounded(memory, key, value, MEMORY_MAX);
  await mkdir(cacheRoot, { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(temporary, JSON.stringify({ value }));
  await rename(temporary, target).catch(() => unlink(temporary).catch(() => {}));
  return value;
}

/** Remove probes unused for 30 days, past 16 MB the least recently used, and interrupted writes. */
export function pruneProbes(now = Date.now(), maxBytes = 16 * 1024 * 1024): Promise<number> {
  return pruneCacheDir(cacheRoot, {
    now,
    maxBytes,
    isEntry: (name) => /^[0-9a-f]{64}\.json$/.test(name),
    isTemporary: (name) => /^[0-9a-f]{64}\.json\.\d+\.\d+(\.[0-9a-z]+)?\.tmp$/.test(name),
  });
}
