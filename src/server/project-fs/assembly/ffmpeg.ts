import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FFMPEG_TIMEOUT_MS } from "../../assemble";
import { ENCODER_ARGS, type ExportEncoder } from "../../media/encoder";
import { ffmpegPath, ffprobePath } from "../../media/ffmpeg";
import { FPS } from "./clock";

/* The FFmpeg settings and helpers every stage shares. */

export const run = promisify(execFile);

/** How many item encodes an assembly runs at once: a quarter of the processors, at least one and at most four. */
export const ITEM_ENCODES = Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 4)));

/*
  Items are joined at 48 kHz, where a 24 fps frame is exactly 2000 samples, so
  every cut and dissolve falls on a whole frame and a whole sample at once.
*/
export const JOIN_RATE = 48000;

export const FRAME_SAMPLES = JOIN_RATE / 24;

/**
 * An export's picture encode, with its encoder (media/encoder.ts): every piece,
 * dissolve and the layer pass. Uniform bt709/tv colour tags keep `-f concat -c copy`
 * from mixing tagged and untagged pieces, which would make FFmpeg reconfigure its
 * filtergraph mid-stream and reset frame-counting filters.
 */
export const videoCodec = (encoder: ExportEncoder) => [
  ...ENCODER_ARGS[encoder],
  "-pix_fmt",
  "yuv420p",
  "-colorspace",
  "bt709",
  "-color_primaries",
  "bt709",
  "-color_trc",
  "bt709",
  "-color_range",
  "tv",
  "-r",
  String(FPS),
  "-video_track_timescale",
  "24000",
];

export const WAV_CODEC = ["-c:a", "pcm_s24le", "-ar", String(JOIN_RATE), "-ac", "2"];

/** A stream's own length in seconds, which can differ from the container's. */
export async function streamLength(file: string, stream: "v:0" | "a:0"): Promise<number> {
  const { stdout } = await run(
    ffprobePath(),
    ["-v", "error", "-select_streams", stream, "-show_entries", "stream=duration", "-of", "csv=p=0", file],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
  return Number(stdout.trim());
}

/**
 * Seconds of sound a file's audio stream actually holds, counted from its AAC
 * frames of 1024 samples. Its stated duration spans any gap in its timestamps.
 */
export async function heldSound(file: string, track = 0): Promise<number> {
  const { stdout } = await run(
    ffprobePath(),
    ["-v", "error", "-select_streams", `a:${track}`, "-show_entries", "stream=nb_frames,sample_rate", "-of", "csv=p=0", file],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
  const [rate, frames] = stdout.trim().split(",").map(Number);
  return (frames * 1024) / rate;
}

/** True when a sound file is digital silence throughout. */
export async function isSilent(file: string): Promise<boolean> {
  const { stderr } = await run(ffmpegPath(), ["-v", "info", "-i", file, "-af", "volumedetect", "-f", "null", "-"], {
    timeout: FFMPEG_TIMEOUT_MS,
  });
  const peak = /max_volume: (-?[\d.]+|-inf) dB/.exec(stderr)?.[1];
  return peak === undefined || peak === "-inf" || Number(peak) < -90;
}

/** Join files of one kind end to end without re-encoding. */
export async function concatFiles(work: string, name: string, files: string[], output: string) {
  const manifest = path.join(work, `${name}.txt`);
  await writeFile(manifest, files.map((file) => `file '${file.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
  await run(ffmpegPath(), ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", manifest, "-c", "copy", output], {
    timeout: FFMPEG_TIMEOUT_MS,
  });
}

/*
  A long cut's graph and inputs would pass Windows' 32,767-character command
  line (a 15-minute cut with 139 cues failed with spawn ENAMETOOLONG), so the
  passes that grow with the cut read their graph from a file in the work
  folder, and their sound files are named from the project root they run in.
*/

/** The arguments that read a filter graph from a file in the work folder (FFmpeg 7's `-/` option prefix). */
export async function graphFile(work: string, name: string, filters: string[]): Promise<string[]> {
  const file = path.join(work, `${name}-graph.txt`);
  await writeFile(file, filters.join(";\n"), "utf8");
  return ["-/filter_complex", file];
}

/** A project file as an input of a pass run from the project root; `file:` keeps a colon in its name from reading as a protocol. */
export function fromRoot(root: string, file: string): string {
  return `file:${path.relative(root, file).replace(/\\/g, "/")}`;
}

/** The finished mix's sample rate. */
export const MIX_RATE = 48000;
