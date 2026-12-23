import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { ffmpegPath, ffprobePath } from "./ffmpeg";

const execFileAsync = promisify(execFile);

/** Half a frame at 24 fps: a clip this close to the asked length is left alone. */
const TOLERANCE_S = 1 / 48;

/**
 * Cut a rendered take to exactly the seconds the shot asked for.
 *
 * MiniMax H3 renders on a 17k+5 frame grid, so a 5 s shot comes back as 124
 * frames (5.17 s). Shots are whole seconds, so the take is cut back to the
 * asked length: video re-encoded near-losslessly (a cut between keyframes
 * cannot be copied), audio cut with it. Only a readable MP4 is cut; anything
 * else, or a clip already within half a frame, is left as it is. Returns the
 * length the file now has, or null when it could not be measured.
 */
export async function trimToSeconds(file: string, seconds: number): Promise<number | null> {
  const measured = await measure(file);
  if (!Number.isInteger(seconds) || seconds <= 0) return measured;
  if (path.extname(file).toLowerCase() !== ".mp4") return measured;
  if (measured === null || measured <= seconds + TOLERANCE_S) return measured;
  const output = `${file}.trim.mp4`;
  try {
    await execFileAsync(
      ffmpegPath(),
      [
        "-v",
        "error",
        "-y",
        "-i",
        file,
        "-t",
        String(seconds),
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-c:v",
        "libx264",
        "-crf",
        "12",
        "-preset",
        "medium",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-movflags",
        "+faststart",
        output,
      ],
      { timeout: 600_000 },
    );
    fs.renameSync(output, file);
  } finally {
    fs.rmSync(output, { force: true });
  }
  return seconds;
}

async function measure(file: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(ffprobePath(), ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], {
      timeout: 30_000,
    });
    const value = Number(stdout.trim());
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}
