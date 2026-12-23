import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { pruneCacheDir, touchCacheEntry } from "../media/cache-prune";
import { ffmpegPath } from "../media/ffmpeg";

const run = promisify(execFile);

/*
  An export's item pieces (each item's picture and sound, encoded on the
  film's clock), kept in the app's cache, not the project, by everything that
  made them: the FFmpeg arguments, each input file's version (path, size,
  modification time) and the bytes of each file staged beside them. An export
  after a small change encodes only the items that changed; the rest are read
  as they were. A changed take, cue sound or grade is a new piece.
*/

const cacheRoot = process.env.VALRYN_CACHE_DIR
  ? path.join(path.resolve(process.env.VALRYN_CACHE_DIR), "pieces")
  : path.resolve(process.cwd(), "data", "cache", "pieces");

/** Raised when how a piece is encoded changes, so no piece made the old way is read. */
const PIECE_VERSION = 2;

/** What makes a piece: its arguments, its inputs' versions, its staged files' bytes, and the encoder. */
async function pieceKey(dir: string, args: string[]): Promise<string> {
  const inputs: Array<[string, number, number] | [string, null]> = [];
  for (const [index, value] of args.entries()) {
    if (args[index - 1] !== "-i") continue;
    const info = await stat(path.resolve(dir, value)).catch(() => null);
    inputs.push(info?.isFile() ? [value, info.size, info.mtimeMs] : [value, null]);
  }
  // Files staged in the item's own folder (title text, a grade's LUT) are named, not versioned, in the arguments.
  const staged: Array<[string, string]> = [];
  for (const name of (await readdir(dir)).sort()) {
    staged.push([
      name,
      createHash("sha256")
        .update(await readFile(path.join(dir, name)))
        .digest("hex"),
    ]);
  }
  const encoder = await stat(ffmpegPath())
    .then((info) => [ffmpegPath(), info.size, info.mtimeMs])
    .catch(() => [ffmpegPath()]);
  return createHash("sha256")
    .update(JSON.stringify([PIECE_VERSION, encoder, args, inputs, staged]))
    .digest("hex");
}

/**
 * An item's picture and sound: from the cache when the same encode was made
 * before, else encoded now, in `dir` (the item's own folder, holding only what
 * it staged), into the cache. `outputs(video, audio)` gives the arguments that
 * write them, after `args`.
 */
export async function cachedPiece(
  dir: string,
  args: string[],
  outputs: (video: string, audio: string) => string[],
  timeout: number,
): Promise<{ video: string; audio: string; reused: boolean }> {
  const key = await pieceKey(dir, [...args, ...outputs("<video>", "<audio>")]);
  // The same piece twice in one cut (a repeated take, title or still), encoded side by side, is encoded once.
  const pending = encoding.get(key);
  if (pending) return { ...(await pending), reused: true };
  const made = makePiece(dir, args, outputs, timeout, key);
  encoding.set(key, made);
  try {
    return await made;
  } finally {
    encoding.delete(key);
  }
}

/** Pieces being encoded now, by key. */
const encoding = new Map<string, Promise<{ video: string; audio: string; reused: boolean }>>();

async function makePiece(
  dir: string,
  args: string[],
  outputs: (video: string, audio: string) => string[],
  timeout: number,
  key: string,
): Promise<{ video: string; audio: string; reused: boolean }> {
  const video = path.join(cacheRoot, `${key}.mp4`);
  const audio = path.join(cacheRoot, `${key}.wav`);
  const [hasVideo, hasAudio] = await Promise.all(
    [video, audio].map((file) =>
      stat(file).then(
        (info) => info.isFile() && info.size > 0,
        () => false,
      ),
    ),
  );
  if (hasVideo && hasAudio) {
    await Promise.all([touchCacheEntry(video), touchCacheEntry(audio)]);
    return { video, audio, reused: true };
  }
  await mkdir(cacheRoot, { recursive: true });
  const stamp = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const [newVideo, newAudio] = [`${key}.${stamp}.tmp.mp4`, `${key}.${stamp}.tmp.wav`].map((name) => path.join(cacheRoot, name));
  try {
    await run(ffmpegPath(), [...args, ...outputs(newVideo, newAudio)], { timeout, cwd: dir });
  } catch (error) {
    await Promise.all([newVideo, newAudio].map((file) => unlink(file).catch(() => {})));
    throw error;
  }
  try {
    // The sound first: a piece is read only when its picture is there too.
    await rename(newAudio, audio);
    await rename(newVideo, video);
  } catch {
    // Another export holds an older copy open: this one uses its own, and the startup prune clears it.
    return {
      video: newVideo,
      audio: await stat(newAudio).then(
        () => newAudio,
        () => audio,
      ),
      reused: false,
    };
  }
  return { video, audio, reused: false };
}

/**
 * Where a scene render's take sound is kept, by its picture key: beside the
 * pieces and pruned with them, so a film joining the render reads it rather
 * than encoding the scene again. A pruned one makes the scene render again.
 */
export function keptSoundPath(pictureKey: string): string {
  return path.join(cacheRoot, `${createHash("sha256").update(`scene-sound:${pictureKey}`).digest("hex")}.wav`);
}

/** Keep a scene render's take sound under its picture key. */
export async function keepSound(file: string, pictureKey: string): Promise<void> {
  await mkdir(cacheRoot, { recursive: true });
  const target = keptSoundPath(pictureKey);
  const temporary = `${target.slice(0, -4)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp.wav`;
  await copyFile(file, temporary);
  await rename(temporary, target).catch(() => unlink(temporary).catch(() => {}));
}

/** A kept take sound, marked used, or null when it is gone. */
export async function keptSound(pictureKey: string): Promise<string | null> {
  const file = keptSoundPath(pictureKey);
  if (
    !(await stat(file).then(
      (info) => info.isFile() && info.size > 0,
      () => false,
    ))
  )
    return null;
  await touchCacheEntry(file);
  return file;
}

/** Remove pieces unused for 30 days, past 4 GB the least recently used, and interrupted encodes. */
export function prunePieces(now = Date.now(), maxBytes = 4 * 1024 * 1024 * 1024): Promise<number> {
  return pruneCacheDir(cacheRoot, {
    now,
    maxBytes,
    isEntry: (name) => /^[0-9a-f]{64}\.(mp4|wav)$/.test(name),
    isTemporary: (name) => /^[0-9a-f]{64}\.\d+\.\d+\.[0-9a-z]+\.tmp\.(mp4|wav)$/.test(name),
  });
}
