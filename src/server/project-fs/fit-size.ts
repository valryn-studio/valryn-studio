import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FFMPEG_TIMEOUT_MS } from "../assemble";
import { ffmpegPath } from "../media/ffmpeg";
import { probeVideoAsync } from "../media/probe";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";
import { createJsonSync, createWholeSync } from "./atomic-write";
import { SHARE_PRESETS, type SharePreset } from "../../media/share-presets";

const run = promisify(execFile);

/*
  A share copy: the export encoded again to fit a platform's upload limit
  (SHARE_PRESETS, or any size). The picture's rate is what the size leaves
  over the film's length beside the sound; the frame is chosen from that rate
  so the picture holds up (a 1080p frame at 1 Mb/s falls apart, a 540p one
  does not), never larger than the export. Two-pass H.264 High 4.1, yuv420p,
  AAC, faststart: the plain MP4 that WeChat and WhatsApp accept (no HEVC, no
  10-bit). Layers and subtitles are already in the export, so they are
  scaled with the picture, never re-laid.
*/

export { SHARE_PRESETS, type SharePreset };

/** What a share copy must fit: a preset or a file size, and optionally at most this many lines tall. */
export interface DeliveryTarget {
  preset?: SharePreset;
  target_mb?: number;
  max_height?: number;
}

/** AAC stereo, and the floor it drops to when the budget is tight. */
export const AUDIO_KBPS = 128;
export const AUDIO_FLOOR_KBPS = 96;
/** The container and rate control's overshoot, kept back from the budget so the file lands under it. */
export const HEADROOM = 0.97;
/** The least picture rate a 480p frame holds up at; below it the size is refused rather than met with mush. */
export const MIN_VIDEO_KBPS = 400;

/**
 * The frame's short side for a picture rate: the largest that holds up at it.
 * `max_kbps` is the most a frame up to that size is given, however much room
 * the size leaves: past it the picture looks no better and the file only
 * grows (a short film fitted to 100 MB was planned at 155 Mb/s, over what its
 * declared H.264 level allows).
 */
export const SHARE_LADDER: Array<{ min_kbps: number; lines: number; max_kbps: number }> = [
  { min_kbps: 5000, lines: 1080, max_kbps: 8000 },
  { min_kbps: 2500, lines: 720, max_kbps: 5000 },
  { min_kbps: 1200, lines: 540, max_kbps: 3000 },
  { min_kbps: 0, lines: 480, max_kbps: 2000 },
];

/** The most a frame with this short side is given: the ceiling of the smallest ladder step it fits in. */
export function shareCeilingKbps(shortSide: number): number {
  return [...SHARE_LADDER].reverse().find((step) => shortSide <= step.lines)?.max_kbps ?? SHARE_LADDER[0].max_kbps;
}

/** The size a target asks for, in MB. */
export function targetMb(target: DeliveryTarget): number {
  const mb = target.preset ? SHARE_PRESETS[target.preset] : target.target_mb;
  if (!mb || !(mb > 0)) throw Object.assign(new Error("Name a preset or a target_mb."), { status: 400 });
  return mb;
}

/** The picture rate that fills `target_mb` over `duration_s` beside `audio_kbps`, in kbit/s. */
export function videoKbps(target_mb: number, duration_s: number, audio_kbps = AUDIO_KBPS): number {
  return Math.floor((target_mb * 1_000_000 * 8 * HEADROOM) / 1000 / duration_s - audio_kbps);
}

export interface SharePlan {
  target_mb: number;
  width: number;
  height: number;
  video_kbps: number;
  audio_kbps: number;
}

/**
 * The encode a share copy gets: the picture rate the size leaves, at most
 * the ceiling for the frame it gets, the audio at 128 kbit/s or 96 when the
 * picture would drop below 540p's rate, and the frame from SHARE_LADDER in the
 * source's aspect, never larger than the source or `max_height`. Refused,
 * with the longest film that would fit, when even 480p at the audio floor does not.
 */
export function planShare(target: DeliveryTarget, duration_s: number, source: { width: number; height: number }): SharePlan {
  const target_mb = targetMb(target);
  let audio_kbps = AUDIO_KBPS;
  let video_kbps = videoKbps(target_mb, duration_s, audio_kbps);
  if (video_kbps < SHARE_LADDER[2].min_kbps) {
    audio_kbps = AUDIO_FLOOR_KBPS;
    video_kbps = videoKbps(target_mb, duration_s, audio_kbps);
  }
  if (video_kbps < MIN_VIDEO_KBPS) {
    const longest = Math.floor((target_mb * 1_000_000 * 8 * HEADROOM) / ((MIN_VIDEO_KBPS + AUDIO_FLOOR_KBPS) * 1000));
    throw Object.assign(
      new Error(
        `${duration_s.toFixed(1)} s does not fit in ${target_mb} MB: even 480p would get ${Math.max(video_kbps, 0)} kbit/s, under the ${MIN_VIDEO_KBPS} it needs. At most ${longest} s fits in ${target_mb} MB; shorten the cut or choose a larger size.`,
      ),
      { status: 400 },
    );
  }
  const lines = SHARE_LADDER.find((step) => video_kbps >= step.min_kbps)!.lines;
  const scale = Math.min(1, lines / Math.min(source.width, source.height), target.max_height ? target.max_height / source.height : 1);
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  const [width, height] = [even(source.width * scale), even(source.height * scale)];
  return { target_mb, width, height, video_kbps: Math.min(video_kbps, shareCeilingKbps(Math.min(width, height))), audio_kbps };
}

/** Every preset's plan for a film of `duration_s` at `source`, or why it does not fit. */
export function planShares(duration_s: number, source: { width: number; height: number }) {
  return (Object.keys(SHARE_PRESETS) as SharePreset[]).map((preset) => {
    try {
      return { preset, ...planShare({ preset }, duration_s, source) };
    } catch (error) {
      return { preset, target_mb: SHARE_PRESETS[preset], issue: (error as Error).message };
    }
  });
}

/** Two-pass H.264 of `source` at `plan`'s frame and rates into `out`. */
async function encodeShare(source: string, out: string, plan: SharePlan, video_kbps: number, work: string) {
  const passlog = path.join(work, "pass");
  const common = [
    "-y",
    "-v",
    "error",
    "-i",
    source,
    "-vf",
    `scale=${plan.width}:${plan.height}:flags=lanczos,setsar=1`,
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-profile:v",
    "high",
    "-level:v",
    "4.1",
    "-pix_fmt",
    "yuv420p",
    "-b:v",
    `${video_kbps}k`,
    "-maxrate",
    `${Math.floor(video_kbps * 1.5)}k`,
    "-bufsize",
    `${video_kbps * 2}k`,
    "-passlogfile",
    passlog,
  ];
  await run(ffmpegPath(), [...common, "-pass", "1", "-an", "-f", "mp4", os.platform() === "win32" ? "NUL" : "/dev/null"], {
    timeout: FFMPEG_TIMEOUT_MS,
  });
  await run(
    ffmpegPath(),
    [...common, "-pass", "2", "-c:a", "aac", "-b:a", `${plan.audio_kbps}k`, "-ac", "2", "-movflags", "+faststart", out],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
}

/**
 * Encode an export again to fit its target, beside it as `<name>-<preset>.mp4`
 * (or `<name>-<target>MB.mp4`) with a sidecar naming its source. The export
 * is only read. The file is measured: over the size, it is encoded once more
 * at 95% of the rate, and still over, refused.
 */
export async function fitExportToSize(
  root: string,
  relative: string,
  target: DeliveryTarget,
  encode = encodeShare,
): Promise<{ path: string; size_bytes: number; video_kbps: number; width: number; height: number }> {
  const source = await resolveProjectPath(root, relative);
  const probe = await probeVideoAsync(source);
  const duration = probe.duration_s ?? 0;
  if (!(duration > 0)) throw Object.assign(new Error(`${relative} has no length to fit.`), { status: 400 });
  if (!probe.width || !probe.height) throw Object.assign(new Error(`${relative} has no picture to fit.`), { status: 400 });
  const plan = planShare(target, duration, { width: probe.width, height: probe.height });
  const limit = plan.target_mb * 1_000_000;
  const outRel = relative.replace(/\.mp4$/i, "") + (target.preset ? `-${target.preset}.mp4` : `-${plan.target_mb}MB.mp4`);
  const out = await resolveNewProjectPath(root, outRel);
  const work = await mkdtemp(path.join(os.tmpdir(), "valryn-fit-"));
  let video_kbps = plan.video_kbps;
  let size: number;
  try {
    const made = path.join(work, "out.mp4");
    await encode(source, made, plan, video_kbps, work);
    size = (await stat(made)).size;
    if (size > limit) {
      video_kbps = Math.floor(video_kbps * 0.95);
      await encode(source, made, plan, video_kbps, work);
      size = (await stat(made)).size;
      if (size > limit)
        throw new Error(`The share copy came out at ${(size / 1e6).toFixed(1)} MB, over ${plan.target_mb} MB, even at 95% of its rate.`);
    }
    // Placed under its own name only once it is whole; an existing copy of the same target is never replaced.
    createWholeSync(out, (temporary) => copyFileSync(made, temporary));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const sidecarRel = outRel.replace(/\.mp4$/i, ".json");
  const original = await readFile(await resolveProjectPath(root, relative.replace(/\.mp4$/i, ".json")), "utf8")
    .then(JSON.parse)
    .catch(() => ({}));
  createJsonSync(await resolveNewProjectPath(root, sidecarRel), {
    ...original,
    // Its own id: one shared with the export would name neither file.
    id: randomUUID(),
    created_at: new Date().toISOString(),
    delivery: {
      source: relative,
      ...(target.preset ? { preset: target.preset } : {}),
      target_mb: plan.target_mb,
      ...(target.max_height ? { max_height: target.max_height } : {}),
      width: plan.width,
      height: plan.height,
      video_kbps,
      audio_kbps: plan.audio_kbps,
      size_bytes: size,
    },
  });
  return { path: outRel, size_bytes: size, video_kbps, width: plan.width, height: plan.height };
}
