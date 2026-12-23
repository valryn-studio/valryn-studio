import fs from "fs";
import { execFile } from "child_process";
import { promisify } from "util";
import { resolveStoredMediaPath } from "./paths";
import { ffprobePath } from "./ffmpeg";

const execFileAsync = promisify(execFile);

/**
 * What a media file actually is, measured with ffprobe.
 *
 * This exists because the upload routes were writing `fps, 24` as a SQL
 * literal for every clip anyone dropped in, alongside NULL duration and NULL
 * dimensions. A 30 fps phone video therefore read back as 24 fps — not
 * "unknown", which a caller can handle, but a confident wrong answer, which
 * nothing downstream can tell from a measurement. H3 reads reference frames as
 * 24 fps unconditionally, so that one fabricated number is the difference
 * between resampling a clip and silently stretching its motion by 25%.
 *
 * Same rule as the preflight report: never report what was not measured.
 */
export interface VideoProbe {
  fps: number | null;
  duration_s: number | null;
  width: number | null;
  height: number | null;
  /** Pixel format reported by ffprobe (e.g. yuv420p, yuv420p10le), or null when unavailable. */
  pix_fmt?: string | null;
  has_audio: boolean;
  /**
   * True when the video carries transparency. See `hasAlpha` for how it is read.
   *
   * Measured, rather than guessed from the operation that produced the file. A
   * background cutout is the one clip in the app that renders as a black
   * rectangle in every thumbnail, so a card has to know to put a checkerboard
   * behind it — and inferring that from "this step was called remove_bg" breaks
   * the moment a transparent clip arrives from somewhere else, which is now an
   * ordinary thing to happen.
   */
  has_alpha: boolean;
  /**
   * Whether ffprobe actually answered.
   *
   * `has_audio: false` on this struct means one of two different things: the
   * file was read and carries no audio track, or nothing could read it. The
   * queue tells the user "check the AudioVAE wiring on this backend" on a silent
   * clip, which is a real diagnosis for the first case and a false accusation
   * for the second. Same rule as `has_alpha`: never report what was not
   * measured.
   */
  probed: boolean;
}

const EMPTY: VideoProbe = {
  fps: null,
  duration_s: null,
  width: null,
  height: null,
  pix_fmt: null,
  has_audio: false,
  has_alpha: false,
  probed: false,
};

/*
  The stored-path check comes FIRST, and that order is the whole function.

  `generations.file_path` is a project-relative path written with a leading
  slash — "/data/assets/<project>/<file>". On Windows `path.isAbsolute` says
  true to that, so testing for absolute first sent every lookup to
  `D:/data/assets/...`, which does not exist, and the probe answered "cannot
  measure" for every file in the library. The worker's uploader already orders
  these two checks this way.
*/
/** Parse ffprobe's `r_frame_rate`, which is a rational like "30000/1001". */
function parseRate(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const [num, den] = raw.split("/");
  const n = Number(num);
  const d = den === undefined ? 1 : Number(den);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return null;
  const fps = n / d;
  return fps > 0 ? fps : null;
}

const FFPROBE_VIDEO_ARGS = [
  "-v",
  "error",
  "-of",
  "json",
  "-show_entries",
  "format=duration:stream=codec_type,width,height,r_frame_rate,duration,pix_fmt:stream_tags=alpha_mode,ALPHA_MODE",
];

function parseVideoProbePayload(payload: any): VideoProbe {
  const streams: any[] = Array.isArray(payload?.streams) ? payload.streams : [];
  const video = streams.find((s) => s?.codec_type === "video");
  const audio = streams.find((s) => s?.codec_type === "audio");

  const durations = [payload?.format?.duration, ...streams.map((s) => s?.duration)];
  let duration: number | null = null;
  for (const value of durations) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      duration = parsed;
      break;
    }
  }

  return {
    fps: video ? parseRate(video.r_frame_rate) : null,
    duration_s: duration,
    width: video && Number(video.width) > 0 ? Number(video.width) : null,
    height: video && Number(video.height) > 0 ? Number(video.height) : null,
    pix_fmt: typeof video?.pix_fmt === "string" && video.pix_fmt ? video.pix_fmt : null,
    has_audio: !!audio,
    has_alpha: hasAlpha(video),
    probed: true,
  };
}

/**
 * Measure a video file asynchronously with ffprobe.
 */
export async function probeVideoAsync(filePath: string): Promise<VideoProbe> {
  const abs = resolveStoredMediaPath(filePath);
  if (!fs.existsSync(abs)) return { ...EMPTY };

  try {
    const { stdout } = await execFileAsync(ffprobePath(), [...FFPROBE_VIDEO_ARGS, abs], {
      timeout: 30_000,
      encoding: "utf-8",
    });
    return parseVideoProbePayload(JSON.parse(stdout));
  } catch {
    return { ...EMPTY };
  }
}

/**
 * Whether a video carries transparency.
 *
 * Two signals, because the pixel format alone is wrong for the one format this
 * app actually produces. VP9 in WebM keeps its alpha in a second layer that the
 * native decoder does not surface, so a cutout this app wrote with
 * `-pix_fmt yuva420p` probes back as `yuv420p` — measured on a real file, whose
 * alpha plane extracts perfectly once ffmpeg is told to use `libvpx-vp9`. What
 * the container does record is the `alpha_mode` stream tag, and that is the
 * portable answer.
 *
 * The pixel-format families are matched by name rather than by looking for an
 * "a" in the string: `argb` and `abgr` lead with it, `yuva420p` buries it
 * mid-word, and a regex loose enough to catch those also matches `yuv444p`,
 * which is fully opaque.
 */
export function hasAlpha(video: { pix_fmt?: unknown; tags?: Record<string, unknown> } | undefined): boolean {
  if (!video) return false;
  // Writers spell the tag alpha_mode or ALPHA_MODE (HyperFrames' VP9 does the latter).
  if (Object.entries(video.tags ?? {}).some(([key, value]) => key.toLowerCase() === "alpha_mode" && String(value) === "1")) return true;
  const pixFmt = video.pix_fmt;
  if (typeof pixFmt !== "string") return false;
  return /^(yuva|rgba|bgra|argb|abgr|ya\d|gbrap|pal8)/.test(pixFmt);
}

export interface AudioProbe {
  duration_s: number | null;
  sample_rate: number | null;
  channels: number | null;
}

const EMPTY_AUDIO: AudioProbe = {
  duration_s: null,
  sample_rate: null,
  channels: null,
};

const FFPROBE_AUDIO_ARGS = [
  "-v",
  "error",
  "-of",
  "json",
  "-show_entries",
  "format=duration:stream=codec_type,sample_rate,channels,duration",
];

function parseAudioProbePayload(payload: any): AudioProbe {
  const streams: any[] = Array.isArray(payload?.streams) ? payload.streams : [];
  const audio = streams.find((s) => s?.codec_type === "audio");

  const durations = [payload?.format?.duration, ...streams.map((s) => s?.duration)];
  let duration: number | null = null;
  for (const value of durations) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      duration = parsed;
      break;
    }
  }

  const sampleRate = audio?.sample_rate ? Number(audio.sample_rate) : null;
  const channels = audio?.channels ? Number(audio.channels) : null;

  return {
    duration_s: duration,
    sample_rate: sampleRate && Number.isFinite(sampleRate) ? sampleRate : null,
    channels: channels && Number.isFinite(channels) ? channels : null,
  };
}

/**
 * Measure an audio file asynchronously using ffprobe.
 */
export async function probeAudioAsync(filePath: string): Promise<AudioProbe> {
  const abs = resolveStoredMediaPath(filePath);
  if (!fs.existsSync(abs)) return { ...EMPTY_AUDIO };

  try {
    const { stdout } = await execFileAsync(ffprobePath(), [...FFPROBE_AUDIO_ARGS, abs], {
      timeout: 30_000,
      encoding: "utf-8",
    });
    return parseAudioProbePayload(JSON.parse(stdout));
  } catch {
    return { ...EMPTY_AUDIO };
  }
}
