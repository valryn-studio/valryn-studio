import { readdir, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";

/*
  The app's derived caches under `data/cache/` (thumbnails, loudness, LUTs) are
  rebuilt from their sources on demand, so pruning them loses only disk. Each
  entry's access time is set when it is used, and its mtime left alone: served
  files revalidate by mtime, so a touch must not change their ETag.
*/

export const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** An entry used in the last hour is always kept, so the view on screen never loses its images. */
const RECENT_MS = 60 * 60 * 1000;
/** A temporary file lives only while one write makes it; older than this, the writer died. */
const TEMPORARY_MAX_AGE_MS = 60 * 60 * 1000;

/** Pruning counts in days, so a use needs recording at most this often. */
const TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Mark a cache entry as used now, keeping its mtime; a failure only makes it look older.
 * Only once a day: setting times can round the mtime on Windows, which changes a served
 * file's ETag, so a thumbnail on screen is not rewritten on every request.
 */
export async function touchCacheEntry(file: string, now = Date.now()): Promise<void> {
  const info = await stat(file).catch(() => null);
  if (!info || now - Math.max(info.atimeMs, info.mtimeMs) < TOUCH_INTERVAL_MS) return;
  await utimes(file, now / 1000, info.mtimeMs / 1000).catch(() => {});
}

/**
 * Remove entries of one cache folder unused for `maxAgeMs`, then the least
 * recently used past `maxBytes`, and leftovers of interrupted writes. Only
 * names `isEntry` accepts are touched; `isTemporary` names are leftovers.
 */
export async function pruneCacheDir(
  dir: string,
  options: {
    maxBytes: number;
    maxAgeMs?: number;
    now?: number;
    isEntry: (name: string) => boolean;
    isTemporary: (name: string) => boolean;
  },
): Promise<number> {
  const now = options.now ?? Date.now();
  const maxAge = options.maxAgeMs ?? CACHE_MAX_AGE_MS;
  let removed = 0;
  const kept: Array<{ file: string; size: number; used: number }> = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const temporary = options.isTemporary(name);
    if (!temporary && !options.isEntry(name)) continue;
    const file = path.join(dir, name);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) continue;
    // Last used: the later of when it was written and when it was last touched.
    const used = temporary ? info.mtimeMs : Math.max(info.mtimeMs, info.atimeMs);
    if (now - used > (temporary ? TEMPORARY_MAX_AGE_MS : maxAge)) {
      await rm(file, { force: true });
      removed++;
    } else if (!temporary) kept.push({ file, size: info.size, used });
  }
  let total = kept.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of kept.sort((a, b) => a.used - b.used)) {
    if (total <= options.maxBytes || now - entry.used < RECENT_MS) break;
    await rm(entry.file, { force: true });
    total -= entry.size;
    removed++;
  }
  return removed;
}
