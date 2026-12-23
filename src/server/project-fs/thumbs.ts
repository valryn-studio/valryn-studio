import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ffmpegPath } from "../media/ffmpeg";
import { pruneCacheDir, touchCacheEntry } from "../media/cache-prune";

const execFileAsync = promisify(execFile);
const cacheRoot = process.env.VALRYN_CACHE_DIR
  ? path.join(path.resolve(process.env.VALRYN_CACHE_DIR), "project-thumbs")
  : path.resolve(process.cwd(), "data", "cache", "project-thumbs");

/** Thumbnails and stills past this many bytes go least recently used first. */
export const THUMB_CACHE_MAX_BYTES = 256 * 1024 * 1024;

/** Remove thumbnails unused for 30 days, the least recently used past the cap, and interrupted writes. */
export function pruneThumbnails(now = Date.now(), maxBytes = THUMB_CACHE_MAX_BYTES): Promise<number> {
  return pruneCacheDir(cacheRoot, {
    now,
    maxBytes,
    isEntry: (name) => /^[0-9a-f]{64}\.(jpg|webp|json)$/.test(name),
    isTemporary: (name) => /^[0-9a-f]{64}\.[0-9a-f-]{36}\.(jpg|webp|json)$/.test(name),
  });
}

declare global {
  // eslint-disable-next-line no-var
  var __valrynThumbnailJobs: Map<string, Promise<string | null>> | undefined;
}

/** One cached derivative of a project file, made once per file version and shared between concurrent requests. */
async function cached(
  projectId: string,
  source: string,
  kind: string,
  ext: string,
  make: (temporary: string) => Promise<void>,
): Promise<string | null> {
  const info = await stat(source);
  if (!info.isFile() || !info.size) return null;
  const key = createHash("sha256")
    .update(JSON.stringify([kind, projectId, source, info.size, info.mtimeMs]))
    .digest("hex");
  const target = path.join(cacheRoot, `${key}.${ext}`);
  try {
    if ((await stat(target)).size > 0) {
      await touchCacheEntry(target);
      return target;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const jobs = (globalThis.__valrynThumbnailJobs ??= new Map());
  const existing = jobs.get(target);
  if (existing) return existing;
  const work = (async () => {
    await mkdir(cacheRoot, { recursive: true });
    const temporary = path.join(cacheRoot, `${key}.${randomUUID()}.${ext}`);
    try {
      await make(temporary);
      if (!(await stat(temporary)).size) throw new Error("Empty output");
      await rename(temporary, target);
      return target;
    } catch {
      await unlink(temporary).catch(() => {});
      return null;
    }
  })().finally(() => {
    jobs.delete(target);
  });
  jobs.set(target, work);
  return work;
}

/** Height of a filmstrip tile in pixels; the editor scales it to its track. */
export const FILMSTRIP_TILE_HEIGHT = 54;

/**
 * A video as one JPEG strip for the editor's picture track: one tile per
 * second of the video's own length (`ceil`), each the frame at that whole
 * second, side by side. Cached outside the project like posters.
 */
export async function projectFilmstrip(projectId: string, source: string, durationS: number): Promise<string | null> {
  const tiles = Math.max(1, Math.ceil(durationS - 0.001));
  // fps=1 takes the frame at each whole second, so a video of d seconds gives ceil(d) frames, one per tile; no tile is left black.
  return cached(projectId, source, `strip2:${tiles}`, "jpg", async (temporary) => {
    await execFileAsync(
      ffmpegPath(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        source,
        "-vf",
        `fps=1,scale=-2:${FILMSTRIP_TILE_HEIGHT},tile=${tiles}x1`,
        "-frames:v",
        "1",
        "-update",
        "1",
        "-q:v",
        "5",
        "-y",
        temporary,
      ],
      { timeout: 60000 },
    );
  });
}

/** Longest edge of a project's cover in pixels: a tile on the Projects page at 2x density. */
export const COVER_EDGE = 480;

/**
 * A film as one small WebP for the Projects page: the frame a quarter of the
 * way in (a film's first second is often a fade from black), at most
 * COVER_EDGE on its long side. Cached outside the project like posters.
 */
export async function projectCover(projectId: string, source: string, durationS: number): Promise<string | null> {
  const at = Math.round(Math.max(0, durationS) * 0.25 * 10) / 10;
  return cached(projectId, source, `cover:${COVER_EDGE}:${at}`, "webp", async (temporary) => {
    await execFileAsync(
      ffmpegPath(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        String(at),
        "-i",
        source,
        "-vf",
        `scale=w=min(${COVER_EDGE}\\,iw):h=min(${COVER_EDGE}\\,ih):force_original_aspect_ratio=decrease`,
        "-frames:v",
        "1",
        "-c:v",
        "libwebp",
        "-quality",
        "80",
        "-y",
        temporary,
      ],
      { timeout: 30000 },
    );
  });
}

/** Waveform values per second in `projectPeaks`. */
export const PEAKS_PER_SECOND = 50;

/**
 * A sound's loudest sample in each 1/50 s, from 0 to 1, as JSON, for drawing
 * its waveform on a track. Video files give their soundtrack; a file with no
 * sound gives an empty list.
 */
export async function projectPeaks(projectId: string, source: string): Promise<string | null> {
  return cached(projectId, source, "peaks", "json", async (temporary) => {
    const rate = 2000;
    const { stdout } = await execFileAsync(
      ffmpegPath(),
      ["-hide_banner", "-loglevel", "error", "-i", source, "-vn", "-ac", "1", "-ar", String(rate), "-f", "s16le", "-"],
      { timeout: 60000, encoding: "buffer", maxBuffer: 256 * 1024 * 1024 },
    ).catch(() => ({ stdout: Buffer.alloc(0) }));
    const samples = new Int16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.length / 2));
    const window = rate / PEAKS_PER_SECOND;
    const peaks: number[] = [];
    for (let at = 0; at < samples.length; at += window) {
      let loudest = 0;
      for (let index = at; index < Math.min(samples.length, at + window); index++) loudest = Math.max(loudest, Math.abs(samples[index]));
      peaks.push(Math.round((loudest / 32768) * 1000) / 1000);
    }
    await writeFile(temporary, JSON.stringify({ rate: PEAKS_PER_SECOND, peaks }));
  });
}

/** Longest edge of a still's grid preview in pixels: sharp on a card at 2x density, a fraction of the original's bytes. */
export const STILL_PREVIEW_EDGE = 768;

/**
 * A still as a small WebP for grids and bins, so a page of cards does not
 * fetch and decode full-resolution renders. WebP keeps alpha, so a cut-out
 * character stays cut out. Never upscaled. Cached outside the project like
 * posters; the full file is still what opens, downloads and renders.
 */
export async function projectStillPreview(projectId: string, source: string): Promise<string | null> {
  const edge = STILL_PREVIEW_EDGE;
  return cached(projectId, source, `still:${edge}`, "webp", async (temporary) => {
    await execFileAsync(
      ffmpegPath(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        source,
        "-vf",
        `scale=w=min(${edge}\\,iw):h=min(${edge}\\,ih):force_original_aspect_ratio=decrease`,
        "-frames:v",
        "1",
        "-c:v",
        "libwebp",
        "-quality",
        "82",
        "-y",
        temporary,
      ],
      { timeout: 30000 },
    );
  });
}

/** Cache poster frames outside the agent-editable project folder. */
export async function projectThumbnail(projectId: string, source: string): Promise<string | null> {
  const info = await stat(source);
  if (!info.isFile() || !info.size) return null;
  const key = createHash("sha256")
    .update(JSON.stringify([projectId, source, info.size, info.mtimeMs]))
    .digest("hex");
  const target = path.join(cacheRoot, `${key}.jpg`);
  try {
    if ((await stat(target)).size > 0) {
      await touchCacheEntry(target);
      return target;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const jobs = (globalThis.__valrynThumbnailJobs ??= new Map());
  const existing = jobs.get(target);
  if (existing) return existing;
  const work = (async () => {
    await mkdir(cacheRoot, { recursive: true });
    const temporary = path.join(cacheRoot, `${key}.${randomUUID()}.jpg`);
    try {
      try {
        await execFileAsync(
          ffmpegPath(),
          ["-hide_banner", "-loglevel", "error", "-ss", "0.5", "-i", source, "-frames:v", "1", "-update", "1", "-y", temporary],
          { timeout: 30000 },
        );
        if (!(await stat(temporary)).size) throw new Error("Empty thumbnail");
      } catch {
        await execFileAsync(
          ffmpegPath(),
          ["-hide_banner", "-loglevel", "error", "-ss", "0", "-i", source, "-frames:v", "1", "-update", "1", "-y", temporary],
          { timeout: 30000 },
        );
      }
      await rename(temporary, target);
      return target;
    } catch {
      await unlink(temporary).catch(() => {});
      return null;
    }
  })().finally(() => {
    jobs.delete(target);
  });
  jobs.set(target, work);
  return work;
}
