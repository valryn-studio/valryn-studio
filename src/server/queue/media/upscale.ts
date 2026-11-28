import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { probeVideoAsync } from '../../media/probe';
import { resolveUpscaleDimensions, UPSCALE_TARGETS, type UpscaleTarget } from '../../comfy/dims';
import { buildRtxVsrGraph, rtxVsrSize } from '../../comfy/graphs/rtx_vsr';
import { buildSeedVR2Graph, detailPadding } from '../../comfy/graphs/seedvr2';
import { storedFolderMediaPath } from '../../media/paths';
import { landFolderMedia } from '../../project-fs/land';
import { resolveNewProjectPath, resolveProjectPath } from '../../project-fs/paths';
import { assembleCut, exportCutStems } from '../../project-fs/cut';
import { scanProject } from '../../project-fs/scan';
import { besideSource, inStaging, runTool, type MediaJobHandler, type MediaJobHooks, type MediaJobResult } from '../media-job-kit';
import { ffmpegPath } from "../../media/ffmpeg";
import { proteusArgs, topazEnv, topazFfmpeg, TOPAZ_MISSING } from "../../media/topaz";
import { PROTEUS_MODEL, RTX_VSR_MODEL, UPSCALERS, type Upscaler } from "../../providers/fixtures";
import { hashFileAsync } from "../../media/file-hash";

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

export interface Segment { from: number; to: number; plain: boolean }

/**
 * Segments covering frames [0, frames) exactly once, in order: split at cuts
 * where possible, never longer than `max`, and with any `plain` ranges (title
 * cards) as segments of their own that are scaled, not upscaled.
 */
export function planSegments(frames: number, cuts: number[], plain: Array<{ from: number; to: number }> = [], max = SEGMENT_MAX_FRAMES, min = SEGMENT_MIN_FRAMES): Segment[] {
  const edges = new Set<number>([0, frames]);
  for (const range of plain) { edges.add(Math.max(0, range.from)); edges.add(Math.min(frames, range.to)); }
  const isPlain = (from: number, to: number) => plain.some((range) => from >= range.from && to <= range.to);
  const hard = [...edges].filter((edge) => edge >= 0 && edge <= frames).sort((a, b) => a - b);
  const segments: Segment[] = [];
  for (let index = 0; index + 1 < hard.length; index++) {
    const [start, end] = [hard[index], hard[index + 1]];
    if (end <= start) continue;
    if (isPlain(start, end)) { segments.push({ from: start, to: end, plain: true }); continue; }
    // Inside a stretch to upscale: end each segment at the farthest cut within reach, else at the longest a segment may be.
    const inner = cuts.filter((cut) => cut > start && cut < end).sort((a, b) => a - b);
    let from = start;
    while (from < end) {
      const reach = Math.min(end, from + max);
      const atCut = inner.filter((cut) => cut - from >= min && cut <= reach).pop();
      const to = reach === end ? end : atCut ?? reach;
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
  /** Give each segment detail at its own size with SeedVR2 7B before it is upscaled. */
  detail: boolean;
  /** Names the resume folder: the same source and settings find their finished segments. */
  key: string;
  cuts?: number[];
  plain?: Array<{ from: number; to: number }>;
  frames?: number;
  /** Progress from `start` to `end` of the job as segments finish. */
  span?: [number, number];
  /** A cut's picture: its folder is marked so the next cut's upscale can clear it (`clearSupersededFilms`). */
  film?: boolean;
}

/** Marks a resume folder that holds a cut's picture rather than one video's. */
const FILM_MARKER = 'film.json';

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
async function clearSupersededFilms(root: string, keep: string): Promise<void> {
  const base = await resolveNewProjectPath(root, '.valryn/upscale');
  for (const name of await fs.promises.readdir(base).catch(() => [] as string[])) {
    if (`.valryn/upscale/${name}` === keep) continue;
    const dir = path.join(base, name);
    const isFilm = await fs.promises.stat(path.join(dir, FILM_MARKER)).then(() => true, () => false);
    if (isFilm) await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/** The first video ComfyUI saved. */
async function comfyVideo(hooks: MediaJobHooks, graph: Record<string, any>, work: string): Promise<string> {
  const files = await hooks.comfy(graph, work);
  const video = files.find((file) => /\.(mp4|webm|mov)$/i.test(file));
  if (!video) throw new Error('ComfyUI saved no video.');
  return video;
}

/** Frames [from, from + frames) of a video, re-encoded near-losslessly, no sound. */
async function cutFrames(hooks: MediaJobHooks, input: string, output: string, from: number, frames: number, fps: number) {
  await runTool(hooks, ffmpegPath(), ['-v', 'error', '-y', '-i', input, '-an', '-vf', `select=between(n\\,${from}\\,${from + frames - 1}),setpts=N/${fps}/TB`,
    '-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'medium', '-crf', '10', '-pix_fmt', 'yuv420p', '-r', String(fps), output]);
}

/** Whether a `source` frame is smaller than `frame` on either side, so there is something to upscale. */
export function needsUpscale(source: { width: number; height: number }, frame: { width: number; height: number }): boolean {
  return Math.max(frame.width / source.width, frame.height / source.height) > 1;
}

/**
 * SeedVR2 7B on one clip of `frames` at its own size: padded with mirrored
 * warm-up and tail frames to 4n+1, run, and trimmed back to the clip's
 * frames. Returns a project-relative path the next model can read.
 */
async function detailClip(hooks: MediaJobHooks, inputRelative: string, frames: number, size: { width: number; height: number }, fps: number, work: string): Promise<string> {
  const input = await resolveNewProjectPath(hooks.root, inputRelative);
  const { head, tail } = detailPadding(frames);
  const mirrored = Math.min(tail, frames - 1);
  const paddedRelative = inputRelative.replace(/-in\.mp4$/, '-pad.mp4');
  const padded = await resolveNewProjectPath(hooks.root, paddedRelative);
  const parts = [`[0:v]split=3[a][b][c]`,
    head ? `[a]trim=start_frame=1:end_frame=${1 + head},setpts=PTS-STARTPTS,reverse[h]` : `[a]trim=end_frame=0[h]`,
    mirrored ? `[c]trim=start_frame=${frames - 1 - mirrored}:end_frame=${frames - 1},setpts=PTS-STARTPTS,reverse,tpad=stop_mode=clone:stop=${tail - mirrored}[t]`
      : `[c]trim=start_frame=${frames - 1},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=${tail - 1}[t]`,
    `[h][b][t]concat=n=3:v=1:a=0,fps=${fps}[v]`];
  await runTool(hooks, ffmpegPath(), ['-v', 'error', '-y', '-i', input, '-filter_complex', parts.join(';'), '-map', '[v]', '-an',
    '-frames:v', String(head + frames + tail), '-c:v', 'libx264', '-preset', 'medium', '-crf', '8', '-pix_fmt', 'yuv420p', '-r', String(fps), padded]);
  const raw = await comfyVideo(hooks, buildSeedVR2Graph({ video: storedFolderMediaPath(hooks.job.project_id, paddedRelative), ...size,
    prefix: `valryn/detail_${hooks.job.id.slice(0, 8)}` }), work);
  hooks.assertLive();
  const detailedRelative = inputRelative.replace(/-in\.mp4$/, '-detail.mp4');
  await cutFrames(hooks, raw, await resolveNewProjectPath(hooks.root, detailedRelative), head, frames, fps);
  await fs.promises.rm(padded, { force: true });
  return detailedRelative;
}

/**
 * One segment (with its lead-in) through the models: the detail pass when
 * asked, then the job's upscaler to cover the frame. Returns the clip to fit,
 * lead-in included.
 */
async function upscaleSegment(hooks: MediaJobHooks, inputRelative: string, frames: number, sourceFrame: { width: number; height: number }, options: UpscaleOptions, fps: number, work: string): Promise<string> {
  let relative = inputRelative;
  const even = (value: number) => Math.ceil(value / 2) * 2;
  if (options.detail) relative = await detailClip(hooks, inputRelative, frames, { width: even(sourceFrame.width), height: even(sourceFrame.height) }, fps, work);
  const input = await resolveNewProjectPath(hooks.root, relative);
  // A source that already covers the frame has nothing to upscale: the last fit only scales it.
  const size = rtxVsrSize(sourceFrame, options.frame);
  if (!size) return input;
  if (options.upscaler === PROTEUS_MODEL) {
    const ffmpeg = topazFfmpeg();
    if (!ffmpeg) throw new Error(TOPAZ_MISSING);
    const output = path.join(work, `${path.basename(relative, '.mp4')}-proteus.mp4`);
    await runTool(hooks, ffmpeg, proteusArgs(input, output, options.frame), undefined, topazEnv());
    return output;
  }
  return comfyVideo(hooks, buildRtxVsrGraph({ video: storedFolderMediaPath(hooks.job.project_id, relative), ...size,
    prefix: `valryn/upscale_${hooks.job.id.slice(0, 8)}` }), work);
}

/** Fit a video to the frame (covering it, centred) at exactly `frames` frames, after skipping its first `skip`. */
async function fitExactly(hooks: MediaJobHooks, input: string, output: string, frame: { width: number; height: number }, frames: number, fps: number, skip = 0) {
  await runTool(hooks, ffmpegPath(), ['-v', 'error', '-y', '-i', input, '-an', '-vf',
    `${skip ? `trim=start_frame=${skip},setpts=PTS-STARTPTS,` : ''}scale=${frame.width}:${frame.height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${frame.width}:${frame.height},setsar=1,fps=${fps},tpad=stop_mode=clone:stop_duration=2`,
    '-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', '-pix_fmt', 'yuv420p', '-r', String(fps), output]);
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

/** Upscale a video segment by segment, resuming from its kept segments; returns the silent upscaled picture. */
export async function upscaleVideo(hooks: MediaJobHooks, options: UpscaleOptions & { onFolder?: (relative: string) => void }, work: string): Promise<string> {
  const probe = await probeVideoAsync(options.source);
  const fps = probe.fps || 24;
  const frames = options.frames ?? Math.round((probe.duration_s ?? 0) * fps);
  if (!(frames > 0)) throw new Error('The video has no frames to upscale.');
  if (!probe.width || !probe.height) throw new Error('The video has no picture size to upscale from.');
  const sourceFrame = { width: probe.width, height: probe.height };
  // A segment must fit this computer's RAM.
  const max = segmentMaxFrames(options.frame);
  const segments = planSegments(frames, options.cuts ?? [], options.plain ?? [], max, Math.min(SEGMENT_MIN_FRAMES, Math.floor(max / 4)));
  const keep = resumeFolder(options.key, max);
  const keepDir = await resolveNewProjectPath(hooks.root, keep);
  await fs.promises.mkdir(keepDir, { recursive: true });
  if (options.film) await fs.promises.writeFile(path.join(keepDir, FILM_MARKER), '{}');
  options.onFolder?.(keep);
  const outputs: string[] = [];
  const [start, end] = options.span ?? [0.05, 0.9];
  for (const [index, segment] of segments.entries()) {
    const name = `seg-${String(index + 1).padStart(3, '0')}-${segment.from}-${segment.to}`;
    const done = path.join(keepDir, `${name}.mp4`);
    const count = segment.to - segment.from;
    if (!(await fs.promises.stat(done).catch(() => null))?.size) {
      // Frame-exact input: the segment's own frames and its lead-in, re-encoded near-losslessly, no sound.
      const lead = leadInFrames(segments, index, options.cuts);
      const inputRelative = `${keep}/${name}-in.mp4`;
      const input = await resolveNewProjectPath(hooks.root, inputRelative);
      await cutFrames(hooks, options.source, input, segment.from - lead, count + lead, fps);
      const raw = segment.plain ? input : await upscaleSegment(hooks, inputRelative, count + lead, sourceFrame, options, fps, work);
      hooks.assertLive();
      const partial = `${done}.part.mp4`;
      await fitExactly(hooks, raw, partial, options.frame, count, fps, lead);
      await fs.promises.rename(partial, done);
      await fs.promises.rm(input, { force: true });
      await fs.promises.rm(input.replace(/-in\.mp4$/, '-detail.mp4'), { force: true });
    }
    outputs.push(done);
    hooks.progress(start + ((end - start) * (index + 1)) / segments.length);
  }
  const list = path.join(work, 'segments.txt');
  await fs.promises.writeFile(list, outputs.map((file) => `file '${file.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`).join('\n'));
  const joined = path.join(work, 'upscaled.mp4');
  await runTool(hooks, ffmpegPath(), ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined]);
  return joined;
}

/** What the job is called in the resume folder: the source's identity and every setting that changes the result. */
function resumeKey(source: string, stat: fs.Stats, settings: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify([source, stat.size, stat.mtimeMs, settings])).digest('hex').slice(0, 24);
}

/** How an upscale's sidecar prompt names its upscaler. */
const UPSCALER_NAMES: Record<Upscaler, string> = { [PROTEUS_MODEL]: 'Topaz Proteus', [RTX_VSR_MODEL]: 'RTX Video Super Resolution' };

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
    const detail = params.detail === true;
    if (upscaler === PROTEUS_MODEL && !topazFfmpeg()) throw new Error(TOPAZ_MISSING);
    const settings = { target, upscaler, detail, provider: params.routing.provider, width: frame.width, height: frame.height };
    let folder: string | null = null;
    if (params.mode === 'film') {
      // The cut rendered in stages, the picture upscaled between them (sprint decision D10).
      // The Export zip upscales the same picture, so it shares the film's finished segments.
      const render = params.zip ? exportCutStems : assembleCut;
      const film = await render(root, {
        frame, settings,
        run: async (picture, cuts, frames, plain) => inStaging(async (work) => {
          const kept = path.join(work, 'picture.mp4');
          await fs.promises.copyFile(picture, kept);
          // The picture is rendered afresh each time, so its bytes name it, not its file time.
          // Streamed: the picture can be gigabytes, and Node holds only file paths.
          const hash = await hashFileAsync(kept);
          if (!hash) throw new Error('The rendered picture could not be read to upscale.');
          const key = crypto.createHash('sha256').update(JSON.stringify([`film:${hash}`, settings])).digest('hex').slice(0, 24);
          const upscaled = await upscaleVideo(hooks, { source: kept, frame, target, upscaler, detail, key, cuts, plain, frames, span: [0.1, 0.85], film: true, onFolder: (relative) => { folder = relative; } }, work);
          const out = path.join(path.dirname(picture), 'upscaled-picture.mp4');
          await fs.promises.copyFile(upscaled, out);
          return out;
        }),
      }, { language: params.language, versions: params.versions });
      // The export and its sidecar exist: earlier cuts' segments are no longer anyone's to resume.
      if (folder) await clearSupersededFilms(root, folder);
      return { output_path: film.path, result: { path: film.path, resolution: `${frame.width}x${frame.height}`, loudness: 'loudness' in film ? film.loudness ?? null : null, ...('exports' in film && film.exports ? { exports: film.exports } : {}) } };
    }
    const source = await resolveProjectPath(root, params.source);
    const probe = await probeVideoAsync(source);
    return inStaging(async (work) => {
      const key = resumeKey(params.source, await fs.promises.stat(source), settings);
      const upscaled = await upscaleVideo(hooks, { source, frame, target, upscaler, detail, key, onFolder: (relative) => { folder = relative; } }, work);
      // The source's own sound, copied back untouched.
      const output = path.join(work, `${crypto.randomUUID()}.mp4`);
      await runTool(hooks, ffmpegPath(), ['-v', 'error', '-y', '-i', upscaled, '-i', source, '-map', '0:v:0', '-map', '1:a?', '-c', 'copy', '-shortest', '-movflags', '+faststart', output]);
      hooks.assertLive();
      const shotSource = /^scenes\/[^/]+\/shots\/[^/]+\/takes\//.test(params.source);
      const landed = landFolderMedia(root, besideSource(root, params.source, shotSource ? 'takes' : 'videos', 'take'), output, {
        kind: 'video', job_id: hooks.job.id, provider: params.routing.provider, model: params.routing.model_id, parent: params.source, prompt_mode: 'upscale', has_audio: probe.has_audio,
        prompt: `Upscaled ${params.source} to ${frame.width}x${frame.height} with ${UPSCALER_NAMES[upscaler]}${detail ? ' after SeedVR2 7B detail' : ''}`,
        settings: { ...settings, duration_s: probe.duration_s ?? null, source: params.source },
        cost: { usd: 0, basis: 'measured' as const },
      });
      // The upscaled video and its sidecar exist, and the same video is never upscaled again at this target.
      if (folder) await clearResumeFolder(root, folder);
      return { output_path: landed.path, result: { path: landed.path, resolution: `${frame.width}x${frame.height}` } };
    });
  },
  async recover() {
    throw new Error('An upscale is not recovered after a restart; queue it again and it continues from its finished segments.');
  },
};

