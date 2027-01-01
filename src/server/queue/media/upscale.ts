import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { probeVideoAsync } from "../../media/probe";
import { streamLength } from "../../project-fs/assembly/ffmpeg";
import { resolveClipUpscaleDimensions, resolveUpscaleDimensions, UPSCALE_TARGETS, type UpscaleTarget } from "../../../media/dims";
import { buildRtxVsrGraph, rtxVsrSize } from "../../comfy/graphs/rtx_vsr";
import { buildSeedVR2Graph, detailPadding } from "../../comfy/graphs/seedvr2";
import { storedFolderMediaPath } from "../../media/paths";
import { landFolderMedia } from "../../project-fs/land";
import { resolveNewProjectPath, resolveProjectPath } from "../../project-fs/paths";
import { assembleCut, exportCutStems } from "../../project-fs/cut";
import { scanProject } from "../../project-fs/scan";
import { allMedia } from "../../project-fs/model";
import { findReusableUpscale, isUpscaledMedia, needsUpscale } from "../../project-fs/export-plan";
import { fitExportToSize } from "../../project-fs/fit-size";
import type { ItemFit } from "../../project-fs/format";
import { besideSource, inStaging, runTool, type MediaJobHandler, type MediaJobHooks, type MediaJobResult } from "../media-job-kit";
import { ffmpegPath, ffprobePath } from "../../media/ffmpeg";
import {
  proteusArgs,
  starlightArgs,
  topazEnv,
  topazFfmpeg,
  topazNeuroserver,
  topazNeuroserverEnv,
  TOPAZ_MISSING,
  TOPAZ_STARLIGHT_MISSING,
} from "../../media/topaz";
import { resolveDetail } from "../../media/upscalers";
import {
  PROTEUS_MODEL,
  RTX_VSR_MODEL,
  SEEDVR2_MODEL,
  STARLIGHT_MODEL,
  UPSCALERS,
  type Detailer,
  type Upscaler,
} from "../../../providers/fixtures";
import { hashFileAsync } from "../../media/file-hash";

export { needsUpscale };

/*
  Upscaling (upscale, upscale_film): a video is cut into segments, each
  upscaled on its own on this computer, by Topaz Video's Proteus through the
  Topaz app's ffmpeg or by NVIDIA RTX Video Super Resolution in Local
  ComfyUI (the upscaler the job was queued with, never another), with
  `detail` first given detail at its own size by SeedVR2 7B in Local
  ComfyUI, and fitted to the target frame exactly, then joined. Each segment
  is sent with up to LEAD_IN_FRAMES of the frames before it, trimmed after,
  so no model starts cold at a join and no seam shows there. Segments meet at the film's cuts when there are any, so a
  segment boundary never shows mid-shot; title cards are scaled, never sent
  to the model. Every finished segment is kept in the project's
  `.valryn/upscale/<key>/` (disposable, like previews), so a canceled or
  failed upscale queued again picks up after the last finished segment
  instead of paying for it twice. Sound never goes to the model: a take's
  own track is muxed back untouched; a film's is mixed after. The fit to the
  frame is the only thing done to the upscaler's picture: no sharpening, no
  grain.
*/

/** The longest segment, in frames (4 s at 24 fps): small enough to cancel and resume cheaply, and to hold in RAM at 4K. */
export const SEGMENT_MAX_FRAMES = 96;
/** Cuts closer together than this are merged into one segment rather than sent alone. */
export const SEGMENT_MIN_FRAMES = 24;
/** Frames before a segment sent with it and trimmed after, so the model is warm at the segment's first frame. */
export const LEAD_IN_FRAMES = 12;

/**
 * The most bytes one segment's frames may take as float32 RGB at the output
 * size (12 bytes a pixel), the bound set when segments were held in ComfyUI's
 * RAM and kept so segment plans, and the resume folders named after them, stay
 * the same: 11 GB keeps a 2160p segment, lead-in included, to 108 frames.
 * Segments go through one at a time and Node holds only their file paths, so
 * memory stays the same whatever the video's length.
 */
export const SEGMENT_MAX_BYTES = 11e9;

/** The longest segment for an output frame: its frames and lead-in within SEGMENT_MAX_BYTES, at most SEGMENT_MAX_FRAMES. */
export function segmentMaxFrames(frame: { width: number; height: number }): number {
  const fit = Math.floor(SEGMENT_MAX_BYTES / (frame.width * frame.height * 12)) - LEAD_IN_FRAMES;
  return Math.min(SEGMENT_MAX_FRAMES, Math.max(1, fit));
}

export interface Segment {
  from: number;
  to: number;
  plain: boolean;
}

/**
 * Segments covering frames [0, frames) exactly once, in order: split at cuts
 * where possible, never longer than `max`, and with any `plain` ranges (title
 * cards) as segments of their own that are scaled, not upscaled.
 */
export function planSegments(
  frames: number,
  cuts: number[],
  plain: Array<{ from: number; to: number }> = [],
  max = SEGMENT_MAX_FRAMES,
  min = SEGMENT_MIN_FRAMES,
): Segment[] {
  const edges = new Set<number>([0, frames]);
  for (const range of plain) {
    edges.add(Math.max(0, range.from));
    edges.add(Math.min(frames, range.to));
  }
  const isPlain = (from: number, to: number) => plain.some((range) => from >= range.from && to <= range.to);
  const hard = [...edges].filter((edge) => edge >= 0 && edge <= frames).sort((a, b) => a - b);
  const segments: Segment[] = [];
  for (let index = 0; index + 1 < hard.length; index++) {
    const [start, end] = [hard[index], hard[index + 1]];
    if (end <= start) continue;
    if (isPlain(start, end)) {
      segments.push({ from: start, to: end, plain: true });
      continue;
    }
    // Inside a stretch to upscale: end each segment at the farthest cut within reach, else at the longest a segment may be.
    const inner = cuts.filter((cut) => cut > start && cut < end).sort((a, b) => a - b);
    let from = start;
    while (from < end) {
      const reach = Math.min(end, from + max);
      const atCut = inner.filter((cut) => cut - from >= min && cut <= reach).pop();
      const to = reach === end ? end : (atCut ?? reach);
      segments.push({ from, to, plain: false });
      from = to;
    }
  }
  // A sliver shorter than min joins the segment before it when both are upscaled and the two fit in
  // max; otherwise the two share their frames evenly. Never past max: max is what fits in RAM.
  for (let index = segments.length - 1; index > 0; index--) {
    const [before, current] = [segments[index - 1], segments[index]];
    if (current.plain || before.plain || current.to - current.from >= min) continue;
    if (current.to - before.from <= max) {
      before.to = current.to;
      segments.splice(index, 1);
    } else {
      before.to = current.from = before.from + Math.ceil((current.to - before.from) / 2);
    }
  }
  return segments;
}

export interface UpscaleOptions {
  /** The source video, absolute. */
  source: string;
  frame: { width: number; height: number };
  target: UpscaleTarget;
  upscaler: Upscaler;
  /** Give each segment detail at its own size before it is upscaled (SeedVR2 7B or Topaz Starlight 2.6). */
  detail: Detailer | false;
  /** Names the resume folder: the same source and settings find their finished segments. */
  key: string;
  cuts?: number[];
  plain?: Array<{ from: number; to: number }>;
  frames?: number;
  /** Progress from `start` to `end` of the job as segments finish. */
  span?: [number, number];
  /** A cut's picture: its folder is marked so the next cut's upscale can clear it (`clearSupersededFilms`). */
  film?: boolean;
  /** How non-matching aspect ratios are fitted: cover (default, centre-crop) or letterbox (black bars). */
  fit?: ItemFit;
}

/** Marks a resume folder that holds a cut's picture rather than one video's. */
const FILM_MARKER = "film.json";

/** The resume folder a job's segments are kept in: the caller's key and the segment plan's limit, which changes the segments. */
function resumeFolder(key: string, maxFrames: number): string {
  return `.valryn/upscale/${key}-${maxFrames}`;
}

/**
 * Remove a resume folder once what it was kept for has landed. The segments
 * exist so a failed or canceled upscale resumes; after the output file and its
 * sidecar exist they are only disk, at a near-lossless bitrate.
 */
async function clearResumeFolder(root: string, relative: string): Promise<void> {
  await fs.promises.rm(await resolveNewProjectPath(root, relative), { recursive: true, force: true });
}

/**
 * After a cut's upscaled render lands, clear the folders of earlier cuts. The
 * current cut's stays, so the Export zip of the same cut (or the film after a
 * zip) reuses its segments; an older cut's picture is never rendered again.
 */
async function clearSupersededFilms(root: string, keep: Set<string>): Promise<void> {
  const base = await resolveNewProjectPath(root, ".valryn/upscale");
  for (const name of await fs.promises.readdir(base).catch(() => [] as string[])) {
    if (keep.has(`.valryn/upscale/${name}`)) continue;
    const dir = path.join(base, name);
    const isFilm = await fs.promises.stat(path.join(dir, FILM_MARKER)).then(
      () => true,
      () => false,
    );
    if (isFilm) await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/** The first video ComfyUI saved. */
async function comfyVideo(hooks: MediaJobHooks, graph: Record<string, any>, work: string): Promise<string> {
  const files = await hooks.comfy(graph, work);
  const video = files.find((file) => /\.(mp4|webm|mov)$/i.test(file));
  if (!video) throw new Error("ComfyUI saved no video.");
  return video;
}

const execFileAsync = promisify(execFile);

/** Frame count of a video's first picture stream, or null if unreadable. */
async function videoFrameCount(file: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      ffprobePath(),
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", file],
      { timeout: 30_000 },
    );
    const count = Number(stdout.trim());
    return Number.isInteger(count) && count > 0 ? count : null;
  } catch {
    return null;
  }
}

/**
 * Frames [from, from + frames) of a video, re-encoded near-losslessly, no sound.
 * Selects by presentation time (`t`) rather than the filter's `n` counter: if
 * FFmpeg reconfigures the filtergraph mid-stream (e.g. mixed colour tags or a
 * parameter change in an external clip), `n` resets to 0 while `t` stays on the
 * stream's clock.
 */
async function cutFrames(hooks: MediaJobHooks, input: string, output: string, from: number, frames: number, fps: number) {
  const start = (from - 0.5) / fps;
  const end = (from + frames - 0.5) / fps;
  await runTool(hooks, ffmpegPath(), [
    "-v",
    "error",
    "-y",
    "-i",
    input,
    "-an",
    "-vf",
    `select=between(t\\,${start}\\,${end}),setpts=N/${fps}/TB`,
    "-frames:v",
    String(frames),
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "10",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(fps),
    output,
  ]);
}

/**
 * SeedVR2 7B on one clip of `frames` at its own size: padded with mirrored
 * warm-up and tail frames to 4n+1, run, and trimmed back to the clip's
 * frames. Returns a project-relative path the next model can read.
 */
async function detailClip(
  hooks: MediaJobHooks,
  inputRelative: string,
  frames: number,
  size: { width: number; height: number },
  fps: number,
  work: string,
): Promise<string> {
  const input = await resolveNewProjectPath(hooks.root, inputRelative);
  const { head, tail } = detailPadding(frames);
  const mirrored = Math.min(tail, frames - 1);
  const paddedRelative = inputRelative.replace(/-in\.mp4$/, "-pad.mp4");
  const padded = await resolveNewProjectPath(hooks.root, paddedRelative);
  const parts = [
    `[0:v]split=3[a][b][c]`,
    head ? `[a]trim=start_frame=1:end_frame=${1 + head},setpts=PTS-STARTPTS,reverse[h]` : `[a]trim=end_frame=0[h]`,
    mirrored
      ? `[c]trim=start_frame=${frames - 1 - mirrored}:end_frame=${frames - 1},setpts=PTS-STARTPTS,reverse,tpad=stop_mode=clone:stop=${tail - mirrored}[t]`
      : `[c]trim=start_frame=${frames - 1},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=${tail - 1}[t]`,
    `[h][b][t]concat=n=3:v=1:a=0,fps=${fps}[v]`,
  ];
  await runTool(hooks, ffmpegPath(), [
    "-v",
    "error",
    "-y",
    "-i",
    input,
    "-filter_complex",
    parts.join(";"),
    "-map",
    "[v]",
    "-an",
    "-frames:v",
    String(head + frames + tail),
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "8",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(fps),
    padded,
  ]);
  const raw = await comfyVideo(
    hooks,
    buildSeedVR2Graph({
      video: storedFolderMediaPath(hooks.job.project_id, paddedRelative),
      ...size,
      prefix: `valryn/detail_${hooks.job.id.slice(0, 8)}`,
    }),
    work,
  );
  hooks.assertLive();
  const detailedRelative = inputRelative.replace(/-in\.mp4$/, "-detail.mp4");
  await cutFrames(hooks, raw, await resolveNewProjectPath(hooks.root, detailedRelative), head, frames, fps);
  await fs.promises.rm(padded, { force: true });
  return detailedRelative;
}

/**
 * Topaz Starlight Precise 2.6 (`slp-26`) on one clip at its own size through
 * Topaz's neuroserver CLI (`--once`), returning a project-relative path the
 * upscaler (Proteus or RTX VSR) can read.
 */
async function starlightDetailClip(
  hooks: MediaJobHooks,
  inputRelative: string,
  size: { width: number; height: number },
  fps: number,
): Promise<string> {
  const neuroserver = topazNeuroserver();
  if (!neuroserver) throw new Error(TOPAZ_STARLIGHT_MISSING);
  const input = await resolveNewProjectPath(hooks.root, inputRelative);
  const detailedRelative = inputRelative.replace(/-in\.mp4$/, "-detail.mp4");
  const output = await resolveNewProjectPath(hooks.root, detailedRelative);
  await runTool(
    hooks,
    neuroserver,
    starlightArgs(input, output, size, fps),
    1_800_000,
    topazNeuroserverEnv(),
    path.dirname(neuroserver),
    true,
  );
  hooks.assertLive();
  return detailedRelative;
}

/**
 * One segment (with its lead-in) through the models: the detail pass when
 * asked, then the job's upscaler to cover the frame. Returns the clip to fit,
 * lead-in included.
 */
async function upscaleSegment(
  hooks: MediaJobHooks,
  inputRelative: string,
  frames: number,
  sourceFrame: { width: number; height: number },
  options: UpscaleOptions,
  fps: number,
  work: string,
): Promise<string> {
  let relative = inputRelative;
  const even = (value: number) => Math.ceil(value / 2) * 2;
  const detailSize = { width: even(sourceFrame.width), height: even(sourceFrame.height) };
  if (options.detail === SEEDVR2_MODEL) relative = await detailClip(hooks, inputRelative, frames, detailSize, fps, work);
  else if (options.detail === STARLIGHT_MODEL) relative = await starlightDetailClip(hooks, inputRelative, detailSize, fps);
  const input = await resolveNewProjectPath(hooks.root, relative);
  // A source that already covers the frame has nothing to upscale: the last fit only scales it.
  const size = rtxVsrSize(sourceFrame, options.frame);
  if (!size) return input;
  if (options.upscaler === PROTEUS_MODEL) {
    const ffmpeg = topazFfmpeg();
    if (!ffmpeg) throw new Error(TOPAZ_MISSING);
    const output = path.join(work, `${path.basename(relative, ".mp4")}-proteus.mp4`);
    await runTool(hooks, ffmpeg, proteusArgs(input, output, options.frame), undefined, topazEnv());
    return output;
  }
  return comfyVideo(
    hooks,
    buildRtxVsrGraph({
      video: storedFolderMediaPath(hooks.job.project_id, relative),
      ...size,
      prefix: `valryn/upscale_${hooks.job.id.slice(0, 8)}`,
    }),
    work,
  );
}

/** Fit a video to the frame (covering it, centred; or letterboxed when asked) at exactly `frames` frames, after skipping its first `skip`. */
async function fitExactly(
  hooks: MediaJobHooks,
  input: string,
  output: string,
  frame: { width: number; height: number },
  frames: number,
  fps: number,
  skip = 0,
  fit: ItemFit = "cover",
) {
  const scaleAndFit =
    fit === "letterbox"
      ? `scale=${frame.width}:${frame.height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${frame.width}:${frame.height}:(ow-iw)/2:(oh-ih)/2`
      : `scale=${frame.width}:${frame.height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${frame.width}:${frame.height}`;
  await runTool(hooks, ffmpegPath(), [
    "-v",
    "error",
    "-y",
    "-i",
    input,
    "-an",
    "-vf",
    `${skip ? `trim=start_frame=${skip},setpts=PTS-STARTPTS,` : ""}${scaleAndFit},setsar=1,fps=${fps},tpad=stop_mode=clone:stop_duration=2`,
    "-frames:v",
    String(frames),
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "14",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(fps),
    output,
  ]);
}

/**
 * The frames before a segment sent with it: up to LEAD_IN_FRAMES of the
 * segment before, when that one is upscaled too and the two meet mid-shot
 * (across a cut or after a title card there is no motion to carry on).
 */
export function leadInFrames(segments: Segment[], index: number, cuts: number[] = []): number {
  const [before, segment] = [segments[index - 1], segments[index]];
  if (!before || before.plain || segment.plain || cuts.includes(segment.from)) return 0;
  return Math.min(LEAD_IN_FRAMES, before.to - before.from);
}

/** Upscale a video segment by segment, resuming from its kept segments; returns the silent upscaled picture and its length. */
export async function upscaleVideo(
  hooks: MediaJobHooks,
  options: UpscaleOptions & { onFolder?: (relative: string) => void },
  work: string,
): Promise<UpscaledPicture> {
  const probe = await probeVideoAsync(options.source);
  const fps = probe.fps || 24;
  // The picture's own length: the file is as long as its sound when that runs past the picture. WebM states none per stream.
  const pictureS = await streamLength(options.source, "v:0");
  const frames = options.frames ?? Math.round((pictureS || probe.duration_s || 0) * fps);
  if (!(frames > 0)) throw new Error("The video has no frames to upscale.");
  if (!probe.width || !probe.height) throw new Error("The video has no picture size to upscale from.");
  const sourceFrame = { width: probe.width, height: probe.height };
  // A segment must fit this computer's RAM.
  const max = segmentMaxFrames(options.frame);
  const segments = planSegments(frames, options.cuts ?? [], options.plain ?? [], max, Math.min(SEGMENT_MIN_FRAMES, Math.floor(max / 4)));
  const keep = resumeFolder(options.key, max);
  const keepDir = await resolveNewProjectPath(hooks.root, keep);
  await fs.promises.mkdir(keepDir, { recursive: true });
  if (options.film) await fs.promises.writeFile(path.join(keepDir, FILM_MARKER), "{}");
  options.onFolder?.(keep);
  const outputs: string[] = [];
  const [start, end] = options.span ?? [0.05, 0.9];
  for (const [index, segment] of segments.entries()) {
    const name = `seg-${String(index + 1).padStart(3, "0")}-${segment.from}-${segment.to}`;
    const done = path.join(keepDir, `${name}.mp4`);
    const count = segment.to - segment.from;
    const hasDone = Boolean((await fs.promises.stat(done).catch(() => null))?.size) && (await videoFrameCount(done)) === count;
    if (!hasDone) {
      // Frame-exact input: the segment's own frames and its lead-in, re-encoded near-losslessly, no sound.
      const lead = leadInFrames(segments, index, options.cuts);
      const inputRelative = `${keep}/${name}-in.mp4`;
      const input = await resolveNewProjectPath(hooks.root, inputRelative);
      await cutFrames(hooks, options.source, input, segment.from - lead, count + lead, fps);
      const raw = segment.plain ? input : await upscaleSegment(hooks, inputRelative, count + lead, sourceFrame, options, fps, work);
      hooks.assertLive();
      const partial = `${done}.part.mp4`;
      await fitExactly(hooks, raw, partial, options.frame, count, fps, lead, options.fit);
      const actual = await videoFrameCount(partial);
      if (actual !== count) {
        await fs.promises.rm(partial, { force: true });
        throw new Error(
          `Upscale segment ${name} of ${path.basename(options.source)} came out ${actual ?? 0} frames long, not the planned ${count}.`,
        );
      }
      await fs.promises.rename(partial, done);
      await fs.promises.rm(input, { force: true });
      await fs.promises.rm(input.replace(/-in\.mp4$/, "-detail.mp4"), { force: true });
    }
    outputs.push(done);
    hooks.progress(start + ((end - start) * (index + 1)) / segments.length);
  }
  const list = path.join(work, "segments.txt");
  await fs.promises.writeFile(list, outputs.map((file) => `file '${file.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`).join("\n"));
  const joined = path.join(work, "upscaled.mp4");
  await runTool(hooks, ffmpegPath(), ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", joined]);
  return { file: joined, frames, fps };
}

interface UpscaledPicture {
  file: string;
  frames: number;
  fps: number;
}

/**
 * Lay the source's own sound, untouched, under its upscaled picture. The
 * picture sets the length: a take's sound may end before it or run past it.
 * Refused when a frame is missing, before the finished segments are cleared.
 */
export async function addSourceSound(hooks: MediaJobHooks, picture: UpscaledPicture, source: string, output: string): Promise<void> {
  await runTool(hooks, ffmpegPath(), [
    ...["-v", "error", "-y", "-i", picture.file, "-i", source],
    ...["-map", "0:v:0", "-map", "1:a?", "-c", "copy"],
    ...["-t", String(picture.frames / picture.fps), "-movflags", "+faststart", output],
  ]);
  const actual = await videoFrameCount(output);
  if (actual !== picture.frames) {
    throw new Error(
      `The upscale of ${path.basename(source)} came out ${actual ?? 0} frames long, not the planned ${picture.frames}. Its finished segments are kept: queue it again.`,
    );
  }
}

/** What the job is called in the resume folder: the source's identity and every setting that changes the result. */
function resumeKey(source: string, stat: fs.Stats, settings: Record<string, unknown>): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([source, stat.size, stat.mtimeMs, settings]))
    .digest("hex")
    .slice(0, 24);
}

/** How an upscale's sidecar prompt names its upscaler. */
const UPSCALER_NAMES: Record<Upscaler, string> = { [PROTEUS_MODEL]: "Topaz Proteus", [RTX_VSR_MODEL]: "RTX Video Super Resolution" };

export const videoUpscale: MediaJobHandler = {
  async run(hooks): Promise<MediaJobResult> {
    const { params, root } = hooks;
    const target = params.target as UpscaleTarget;
    if (!UPSCALE_TARGETS[target]) throw new Error(`Unknown upscale target ${target}.`);
    const scan = await scanProject(root);
    const frame = resolveUpscaleDimensions(scan.project!.aspect_ratio, target);
    // The upscaler the job was queued with, never another: a Proteus job without Topaz fails rather than render with RTX VSR.
    const upscaler = params.upscaler as Upscaler;
    if (!(UPSCALERS as readonly string[]).includes(upscaler)) throw new Error(`Unknown upscaler ${String(params.upscaler)}.`);
    const detail = resolveDetail(params.detail);
    const settings = { target, upscaler, detail, provider: params.routing.provider, width: frame.width, height: frame.height };
    // Resume folders were keyed with detail: true for SeedVR2 before Starlight; keep that key so unfinished SeedVR2 work resumes.
    const keySettings = { ...settings, detail: detail === SEEDVR2_MODEL ? true : detail };
    let folder: string | null = null;
    if (params.mode === "film") {
      // Each take below target (and not already an upscale) is upscaled ONCE and saved as a reusable upscale take beside its source BEFORE grading.
      const usedFolders = new Set<string>();
      const sourceHashes = new Map<string, string>();
      const landedByKey = new Map<string, string>();
      const upscaledTakes: string[] = [];
      const reusedUpscales: string[] = [];
      const mediaByPath = new Map(allMedia(scan).map((entry) => [entry.path, entry]));
      const explicitUpscaler = Boolean(params.explicit_upscaler);
      const explicitDetail = Boolean(params.explicit_detail);

      const upscaleOpt = {
        frame,
        settings,
        upscaleItem: async ({
          takePath,
          source,
          fit,
        }: {
          takePath: string;
          source: string;
          start: number;
          span: number;
          fps: number;
          work: string;
          fit: ItemFit;
        }) => {
          // Never upscale a take that is already an upscale.
          if (isUpscaledMedia(mediaByPath.get(takePath))) return null;
          const probe = await probeVideoAsync(source);
          // A clip at or above the target is used as it is (scaled down if bigger).
          if (probe.width && probe.height && !needsUpscale({ width: probe.width, height: probe.height }, frame)) return null;

          let hash = sourceHashes.get(source);
          if (!hash) {
            const computed = await hashFileAsync(source);
            if (!computed) throw new Error(`Could not read ${takePath} to upscale.`);
            hash = computed;
            sourceHashes.set(source, hash);
          }

          // Reuse an existing matching upscale take beside the source if present.
          const existingChild = findReusableUpscale(scan, takePath, target, {
            upscaler,
            detail,
            explicitUpscaler,
            explicitDetail,
            sourceHash: hash,
            fit,
            frame,
          });
          if (existingChild) {
            const childAbs = await resolveProjectPath(root, existingChild.path).catch(() => null);
            if (childAbs && (await fs.promises.stat(childAbs).catch(() => null))?.size) {
              if (!reusedUpscales.includes(existingChild.path)) reusedUpscales.push(existingChild.path);
              return { file: childAbs, trimmed: false };
            }
          }

          // Deduplicate within the same film render (e.g. a split take).
          const dedupeKey = `${takePath}::${fit}`;
          const alreadyLanded = landedByKey.get(dedupeKey);
          if (alreadyLanded) return { file: alreadyLanded, trimmed: false };

          // Only require Topaz/Starlight when an item actually needs GPU upscaling.
          if (upscaler === PROTEUS_MODEL && !topazFfmpeg()) throw new Error(TOPAZ_MISSING);
          if (detail === STARLIGHT_MODEL && !topazNeuroserver()) throw new Error(TOPAZ_STARLIGHT_MISSING);

          // Upscale the whole take and save it beside the source as a reusable upscale take.
          const fitSettings = fit === "letterbox" ? { ...settings, fit } : settings;
          const fitKeySettings = fit === "letterbox" ? { ...keySettings, fit } : keySettings;
          const landedAbs = await inStaging(async (stageWork) => {
            const key = resumeKey(takePath, await fs.promises.stat(source), fitKeySettings);
            let itemFolder: string | null = null;
            const upscaled = await upscaleVideo(
              hooks,
              {
                source,
                frame,
                target,
                upscaler,
                detail,
                key,
                span: [0.1, 0.85],
                film: true,
                fit,
                onFolder: (relative) => {
                  itemFolder = relative;
                  usedFolders.add(relative);
                },
              },
              stageWork,
            );
            const output = path.join(stageWork, `${crypto.randomUUID()}.mp4`);
            await addSourceSound(hooks, upscaled, source, output);
            hooks.assertLive();
            const shotSource = /^scenes\/[^/]+\/shots\/[^/]+\/takes\//.test(takePath);
            const landed = landFolderMedia(root, besideSource(root, takePath, shotSource ? "takes" : "videos", "take"), output, {
              kind: "video",
              job_id: hooks.job.id,
              provider: params.routing.provider,
              model: params.routing.model_id,
              parent: takePath,
              prompt_mode: "upscale",
              has_audio: probe.has_audio,
              prompt: `Upscaled ${takePath} to ${frame.width}x${frame.height} with ${UPSCALER_NAMES[upscaler]}${detail === STARLIGHT_MODEL ? " after Topaz Starlight 2.6 detail" : detail === SEEDVR2_MODEL ? " after SeedVR2 7B detail" : ""}`,
              settings: { ...fitSettings, duration_s: probe.duration_s ?? null, source: takePath, source_sha256: hash },
              cost: { usd: 0, basis: "measured" as const },
            });
            if (itemFolder) await clearResumeFolder(root, itemFolder);
            upscaledTakes.push(landed.path);
            return resolveProjectPath(root, landed.path);
          });
          landedByKey.set(dedupeKey, landedAbs);
          return { file: landedAbs, trimmed: false };
        },
      };
      const which = { language: params.language, versions: params.versions };
      const film = params.zip ? await exportCutStems(root, upscaleOpt, which, frame) : await assembleCut(root, upscaleOpt, which, frame);
      if (usedFolders.size) await clearSupersededFilms(root, usedFolders);
      const result: Record<string, unknown> = {
        path: film.path,
        resolution: `${frame.width}x${frame.height}`,
        loudness: "loudness" in film ? (film.loudness ?? null) : null,
        ...("exports" in film && film.exports ? { exports: film.exports } : {}),
        ...("fps_conversions" in film && film.fps_conversions ? { fps_conversions: film.fps_conversions } : {}),
        ...(upscaledTakes.length ? { upscaled_takes: upscaledTakes } : {}),
        ...(reusedUpscales.length ? { reused_upscales: reusedUpscales } : {}),
      };
      if (params.delivery && !params.zip) {
        result.delivery = await fitExportToSize(root, film.path, params.delivery);
        const files = "exports" in film ? film.exports : undefined;
        for (const file of files?.slice(1) ?? [])
          Object.assign(file, { delivery: await fitExportToSize(root, file.path, params.delivery) });
      }
      return { output_path: film.path, result };
    }
    if (upscaler === PROTEUS_MODEL && !topazFfmpeg()) throw new Error(TOPAZ_MISSING);
    if (detail === STARLIGHT_MODEL && !topazNeuroserver()) throw new Error(TOPAZ_STARLIGHT_MISSING);
    const sourceMedia = allMedia(scan).find((entry) => entry.path === params.source);
    if (isUpscaledMedia(sourceMedia)) throw new Error(`${params.source} is already an upscale. Upscale its original source instead.`);
    const source = await resolveProjectPath(root, params.source);
    const probe = await probeVideoAsync(source);
    if (!probe.width || !probe.height) throw new Error("The video has no picture size to upscale from.");
    const clipFrame = resolveClipUpscaleDimensions({ width: probe.width, height: probe.height }, target);
    const clipSettings = {
      target,
      upscaler,
      detail,
      provider: params.routing.provider,
      width: clipFrame.width,
      height: clipFrame.height,
      fit: "source" as const,
    };
    const clipKeySettings = {
      target,
      upscaler,
      detail: detail === SEEDVR2_MODEL ? true : detail,
      provider: params.routing.provider,
      width: clipFrame.width,
      height: clipFrame.height,
    };
    const sourceHash = await hashFileAsync(source);
    return inStaging(async (work) => {
      const key = resumeKey(params.source, await fs.promises.stat(source), clipKeySettings);
      const upscaled = await upscaleVideo(
        hooks,
        {
          source,
          frame: clipFrame,
          target,
          upscaler,
          detail,
          key,
          onFolder: (relative) => {
            folder = relative;
          },
        },
        work,
      );
      // The source's own sound, copied back untouched.
      const output = path.join(work, `${crypto.randomUUID()}.mp4`);
      await addSourceSound(hooks, upscaled, source, output);
      hooks.assertLive();
      const shotSource = /^scenes\/[^/]+\/shots\/[^/]+\/takes\//.test(params.source);
      const landed = landFolderMedia(root, besideSource(root, params.source, shotSource ? "takes" : "videos", "take"), output, {
        kind: "video",
        job_id: hooks.job.id,
        provider: params.routing.provider,
        model: params.routing.model_id,
        parent: params.source,
        prompt_mode: "upscale",
        has_audio: probe.has_audio,
        prompt: `Upscaled ${params.source} to ${clipFrame.width}x${clipFrame.height} with ${UPSCALER_NAMES[upscaler]}${detail === STARLIGHT_MODEL ? " after Topaz Starlight 2.6 detail" : detail === SEEDVR2_MODEL ? " after SeedVR2 7B detail" : ""}`,
        settings: {
          ...clipSettings,
          duration_s: probe.duration_s ?? null,
          source: params.source,
          ...(sourceHash ? { source_sha256: sourceHash } : {}),
        },
        cost: { usd: 0, basis: "measured" as const },
      });
      // The upscaled video and its sidecar exist, and the same video is never upscaled again at this target.
      if (folder) await clearResumeFolder(root, folder);
      return { output_path: landed.path, result: { path: landed.path, resolution: `${clipFrame.width}x${clipFrame.height}` } };
    });
  },
  async recover() {
    throw new Error("An upscale is not recovered after a restart; queue it again and it continues from its finished segments.");
  },
};
