import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { resolveStoredMediaPath } from "./paths";
import { ffmpegPath } from "./ffmpeg";

const execFileAsync = promisify(execFile);

/**
 * Where a clip's poster frame is written, or null if there is nowhere safe.
 *
 * Swaps the file extension to `_thumb.jpg` without assuming `.mp4`.
 */
export function thumbnailPathFor(filePath: string): string | null {
  const ext = path.extname(filePath);
  if (!ext) return null;
  const thumb = `${filePath.slice(0, filePath.length - ext.length)}_thumb.jpg`;
  return thumb === filePath ? null : thumb;
}

/**
 * Compute the optimal seek offset for poster frame extraction.
 *
 * Seeks ~20% into the clip (bounded between 0.2s and 1.0s) to avoid
 * intro black frames, static start poses, or fade-ins, while catching
 * active motion before any mid-clip blur.
 */
export function computePosterSeekSec(durationS?: number): number {
  if (!durationS || durationS <= 0) return 0.5;
  return Math.max(0.2, Math.min(1.0, durationS * 0.2));
}

/**
 * Extract a single JPEG poster frame from a video using ffmpeg.
 */
export async function extractVideoThumbnail(
  filePath: string,
  durationS?: number
): Promise<string | null> {
  const thumbPath = thumbnailPathFor(filePath);
  if (!thumbPath) return null;
  try {
    const absVideoPath = resolveStoredMediaPath(filePath);
    const absThumbPath = resolveStoredMediaPath(thumbPath);

    const seekSec = computePosterSeekSec(durationS);
    try {
      await execFileAsync(
        ffmpegPath(),
        ["-y", "-ss", seekSec.toString(), "-i", absVideoPath, "-frames:v", "1", "-update", "1", absThumbPath],
        { timeout: 30_000 }
      );
    } catch {
      // Fallback: seek to beginning (0s) if the video is very short
      await execFileAsync(
        ffmpegPath(),
        ["-y", "-ss", "0", "-i", absVideoPath, "-frames:v", "1", "-update", "1", absThumbPath],
        { timeout: 30_000 }
      );
    }
    return fs.existsSync(absThumbPath) ? thumbPath : null;
  } catch (err) {
    console.warn(`Failed to extract thumbnail for ${filePath}:`, err);
    return null;
  }
}
