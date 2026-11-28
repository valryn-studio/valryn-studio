import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { probeVideoAsync } from '../media/probe';
import { heardSegments } from '../media/transcript';
import { ffmpegPath } from '../media/ffmpeg';
import { compositionFolders, compositionRenders, renderIsStale, scanComposition } from '../motion/composition';
import { refused } from '../errors';
import { CUT_FILE, resolveCut, type Timeline, type TimelineItem } from './cut';
import { syncReport } from './sync';
import { findFolderAsset } from './folder-inputs';
import { resolveNewProjectPath, resolveProjectPath } from './paths';
import { currentTake, effectiveFavorite, findScannedShot, scanProject, type ProjectMedia, type ScannedProject } from './scan';
import { transcriptOf } from './transcripts';

/*
  A QA bundle: one read-only look at the film for a reviewer that watches and
  listens (an external QA agent, or the film agent's own review). It resolves
  everything a reviewer would otherwise guess: which export, which take each
  item plays and which part of it, every level as get_cut measured it, how each
  cue ends, layer clips past the film, and stale exports and renders. Frames,
  grids and clips go to a fresh folder under .valryn/qa/, disposable like
  previews; nothing in the project, its sidecars or cut.json is written, and
  nothing is queued or sent to a provider. Every path it names is
  project-relative and checked to exist.
*/

const run = promisify(execFile);

/** Frames on an item's grid, at most: five across, two down. */
export const QA_GRID_COLUMNS = 5;
export const QA_GRID_MAX_FRAMES = 10;
/** Grid frames per second of an item, by default. */
export const QA_DEFAULT_FPS_GRID = 2.5;
/** How long two times may differ and still count as the same moment. */
const SAME_S = 0.05;
const GRID_FRAME_EDGE = 384;

export interface QaOptions {
  /** A scene id, to bundle only its items. */
  scene?: string;
  /** Shots by id or folder, to bundle only their items. */
  shots?: string[];
  fps_grid?: number;
  /** A project-relative export; default the newest .mp4 in exports/. */
  export?: string;
  /** Cut each item's stretch out of the export as its own short clip, picture and finished mix. */
  clips?: boolean;
  /** The version to review, in a film with more than one language; default the main one. */
  language?: string;
}

const round = (value: number, places = 3) => Math.round(value * 10 ** places) / 10 ** places;

/** Film time as m:ss.s, as a reviewer quotes it. */
export function filmTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`;
}

async function mtime(root: string, relative: string): Promise<number | null> {
  try { return (await stat(await resolveProjectPath(root, relative))).mtimeMs; } catch { return null; }
}

/** The newest .mp4 in exports/, as get_cut names the last render. */
async function newestExport(root: string): Promise<string | null> {
  const dir = await resolveNewProjectPath(root, 'exports');
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => /\.mp4$/i.test(name));
  const dated = await Promise.all(names.map(async (name) => ({ name, modified: (await stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? -1 })));
  const newest = dated.filter((entry) => entry.modified >= 0).sort((a, b) => b.modified - a.modified)[0];
  return newest ? `exports/${newest.name}` : null;
}

/** An export (the newest without `named`) beside the cut: what of the cut changed after it was made, and whether their lengths differ. Null when there is none. */
export async function exportBesideCut(root: string, timeline: Timeline, named?: string) {
  const relative = named ?? await newestExport(root);
  if (!relative) return null;
  const file = await resolveProjectPath(root, relative).catch(() => { throw refused(`${relative} is not a file in this project.`); });
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw refused(`${relative} is not a file in this project.`);
  const probe = await probeVideoAsync(file);
  const inputs = [
    CUT_FILE, ...timeline.items.map((item) => item.path), ...timeline.cues.map((cue) => cue.path),
    ...timeline.layers.flatMap((layer) => layer.clips.map((clip) => clip.path)), timeline.subtitles?.path,
  ].filter((entry): entry is string => !!entry);
  const newer: string[] = [];
  for (const input of [...new Set(inputs)]) if (((await mtime(root, input)) ?? 0) > info.mtimeMs) newer.push(input);
  const lengthOff = probe.duration_s !== null && Math.abs(probe.duration_s - timeline.total_s) > 0.1;
  return { path: relative, file, info, probe, newer, lengthOff };
}

/** One frame of a video at a time, as PNG bytes, read from FFmpeg's output without a temp file. `relative` names the file in the error. */
async function frameAt(file: string, time: number, relative: string): Promise<Buffer> {
  const { stdout } = await run(ffmpegPath(), ['-v', 'error', '-ss', String(Math.max(0, time)), '-i', file, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'],
    { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 20_000 });
  if (!stdout.length) throw new Error(`No frame at ${time}s in ${relative}.`);
  return stdout;
}

/** Frames in a grid, five across, each labelled with its film time, as one JPEG. */
async function gridSheet(frames: Buffer[], labels: string[], aspect: number): Promise<Buffer> {
  const width = Math.round(aspect >= 1 ? GRID_FRAME_EDGE : GRID_FRAME_EDGE * aspect);
  const height = Math.round(width / aspect);
  const columns = Math.min(QA_GRID_COLUMNS, frames.length);
  const rows = Math.ceil(frames.length / columns);
  const gap = 4;
  const tiles = await Promise.all(frames.map(async (frame, index) => {
    const label = Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="${height - 26}" width="${Math.min(width, 12 + labels[index].length * 9)}" height="26" fill="black" fill-opacity="0.65"/><text x="6" y="${height - 8}" font-family="Arial, Helvetica, sans-serif" font-size="16" fill="white">${labels[index]}</text></svg>`);
    return {
      input: await sharp(frame).resize(width, height, { fit: 'cover' }).composite([{ input: label }]).toBuffer(),
      left: (index % columns) * (width + gap), top: Math.floor(index / columns) * (height + gap),
    };
  }));
  return sharp({ create: { width: columns * width + gap * (columns - 1), height: rows * height + gap * (rows - 1), channels: 3, background: { r: 0, g: 0, b: 0 } } })
    .composite(tiles).jpeg({ quality: 85 }).toBuffer();
}

/**
 * Film offsets into an item for its grid: one every 1/fps_grid seconds,
 * spread evenly instead when that would be more than the grid holds, and
 * never fewer than two.
 */
export function gridOffsets(duration: number, fpsGrid: number): number[] {
  const last = Math.max(0, duration - 1 / 24);
  const count = Math.max(2, Math.min(QA_GRID_MAX_FRAMES, Math.ceil(duration * fpsGrid)));
  return Array.from({ length: count }, (_, index) => round((index * last) / (count - 1)));
}

/**
 * Where in its take a shot item is at a film offset: from in_s, at its speed,
 * holding the last moving frame through freeze_s.
 */
export function sourceTime(item: Pick<TimelineItem, 'duration_s' | 'source_s' | 'edit'>, offset: number): number {
  const edit = item.edit as { in_s?: number; speed?: number; freeze_s?: number };
  const moving = Math.max(0, item.duration_s - (edit.freeze_s ?? 0));
  const time = (edit.in_s ?? 0) + Math.min(offset, Math.max(0, moving - 1 / 24)) * (edit.speed ?? 1);
  return round(Math.min(time, Math.max(0, (item.source_s ?? time) - 1 / 24)));
}

/** How a cue stops: its file runs out, it fades early, or it is cut off. */
export function cueEnding(cue: Timeline['cues'][number], filmEnd: number) {
  const available = cue.file_duration_s === null ? null : cue.file_duration_s - (cue.in_s ?? 0);
  const end = cue.start_s + cue.play_s;
  const stopped_by = Math.abs(end - filmEnd) <= SAME_S ? 'film_end' : cue.duration_s !== undefined ? 'its_duration' : cue.kind === 'music' ? 'next_music' : null;
  const ends = available === null ? 'unknown' : cue.play_s >= available - SAME_S ? 'own' : cue.mix.fade_out_s > 0 ? 'faded' : 'cut';
  return { end_s: round(end), available_s: available === null ? null : round(available), ends, stopped_by: ends === 'own' ? null : stopped_by, cut_off: ends === 'cut' };
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'item';
}

/** A fresh folder for one bundle, named by the time it was made. */
async function bundleFolder(root: string): Promise<{ relative: string; dir: string }> {
  const now = new Date();
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
  const relative = `.valryn/qa/${stamp}`;
  const dir = await resolveNewProjectPath(root, relative);
  await mkdir(dir, { recursive: true });
  return { relative, dir };
}

/** The items a scope names: all of them, a scene's, or listed shots'. */
function scopedItems(scan: ScannedProject, timeline: Timeline, options: QaOptions): TimelineItem[] {
  if (options.scene && options.shots?.length) throw refused('Pass scene or shots, not both.');
  if (options.scene) {
    if (!scan.scenes.some((scene) => scene.data.id === options.scene)) throw refused('No scene with that id. Pass the `id` from its scene.json.');
    return timeline.items.filter((item) => item.scene_id === options.scene);
  }
  if (options.shots?.length) {
    const ids = options.shots.map((key) => {
      const found = findScannedShot(scan, key);
      if (!found) throw refused(`No shot ${key} in this project.`);
      return found.shot.data.id;
    });
    return timeline.items.filter((item) => item.shot_id !== null && ids.includes(item.shot_id));
  }
  return timeline.items;
}

/** A file's own sound as transcribe heard it, from its sidecar; null where it was never transcribed. */
function heard(media: ProjectMedia | undefined) {
  const transcript = media ? transcriptOf(media) : null;
  if (!transcript) return null;
  return { has_speech: transcript.has_speech, text: transcript.text, segments: heardSegments(transcript), non_speech_notes: transcript.non_speech_notes };
}

async function pool<T, R>(values: T[], size: number, work: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, values.length) }, async () => {
    while (next < values.length) { const index = next++; out[index] = await work(values[index], index); }
  }));
  return out;
}

/** Every path a manifest names, so the bundle can say which do not exist (there should be none). */
function namedPaths(value: unknown, key = '', out: string[] = []): string[] {
  if (typeof value === 'string' && /(^|_)paths?$/.test(key) && !/absolute/.test(key)) out.push(value);
  else if (Array.isArray(value)) for (const entry of value) namedPaths(entry, /(^|_)paths$/.test(key) ? key : '', out);
  else if (value && typeof value === 'object') for (const [name, entry] of Object.entries(value)) namedPaths(entry, name, out);
  return out;
}

async function qaManifest(root: string, options: QaOptions) {
  const fpsGrid = options.fps_grid ?? QA_DEFAULT_FPS_GRID;
  const scan = await scanProject(root);
  if (!scan.project) throw refused('valryn.json is missing or invalid. Run validate_project.');
  const timeline = await resolveCut(root, undefined, { language: options.language });
  const items = scopedItems(scan, timeline, options);
  const sync = syncReport(timeline, scan);
  const out = await bundleFolder(root);
  const allMedia = [...scan.scenes.flatMap((scene) => [...scene.media, ...scene.shots.flatMap((shot) => shot.media)]), ...scan.cut, ...scan.overlays, ...scan.unassigned, ...scan.exports];
  const mediaAt = (relative: string) => allMedia.find((media) => media.path === relative);

  // The export, and what changed after it was made.
  const found = await exportBesideCut(root, timeline, options.export);
  const exportPath = found?.path ?? null;
  let exported: null | Record<string, unknown> = null;
  let exportFile: string | null = null;
  let exportMs = 0;
  if (found) {
    const { info, probe, newer, lengthOff } = found;
    exportFile = found.file;
    exportMs = info.mtimeMs;
    exported = {
      path: found.path, duration_s: probe.duration_s, width: probe.width, height: probe.height, has_audio: probe.has_audio,
      size_bytes: info.size, modified_at: new Date(exportMs).toISOString(),
      stale: newer.length > 0 || lengthOff, newer_than_export: newer,
      ...(lengthOff ? { length_differs: `The export runs ${probe.duration_s} s; the cut runs ${timeline.total_s} s.` } : {}),
      heard: heard(mediaAt(found.path)),
    };
  }

  const shotsById = new Map(scan.scenes.flatMap((scene) => scene.shots.map((shot) => [shot.data.id, shot] as const)));
  const itemsDir = path.join(out.dir, 'items');
  await mkdir(itemsDir, { recursive: true });

  const bundled = await pool(items, 3, async (item) => {
    const number = String(item.index + 1).padStart(2, '0');
    const name = `${number}-${slug(item.label)}`;
    const edit = item.edit as { in_s?: number; out_s?: number; speed?: number; freeze_s?: number; mute?: boolean; gain_db?: number };
    const shot = item.shot_id ? shotsById.get(item.shot_id) : undefined;
    const end = item.start_s + item.duration_s;
    const frameErrors: Array<{ path: string; message: string }> = [];
    // A file FFmpeg cannot read where the cut asks is this item's problem, not the bundle's: it is flagged and the rest is still written.
    const framesOf = async (relative: string, work: () => Promise<void>) => {
      try { await work(); } catch (error) { frameErrors.push({ path: relative, message: error instanceof Error ? error.message : String(error) }); }
    };
    const entry: Record<string, unknown> = {
      item_id: item.item_id, index: item.index, kind: item.kind, label: item.label,
      film_start_s: round(item.start_s), film_end_s: round(end), film_start: filmTime(item.start_s), film_end: filmTime(end), duration_s: round(item.duration_s),
      path: item.path, in_s: edit.in_s ?? (item.kind === 'shot' ? 0 : null), out_s: edit.out_s ?? item.source_s, source_s: item.source_s,
      dissolve_s: item.dissolve_s, speed: edit.speed ?? 1, freeze_s: edit.freeze_s ?? 0, mute: edit.mute ?? false, gain_db: edit.gain_db ?? 0,
      sound: item.sound ? { bus: item.sound.bus, path: item.sound.path, measured_lufs: item.sound.measured_lufs, level_db: item.sound.level_db, applied_gain_db: item.sound.gain_db, short_by_db: item.sound.short_by_db } : null,
      issues: timeline.issues.filter((issue) => issue.item_id === item.item_id).map((issue) => issue.message),
    };
    if (shot) {
      const current = currentTake(shot);
      const take = item.path ? mediaAt(item.path) : undefined;
      const takeFile = item.path ? await resolveProjectPath(root, item.path) : null;
      Object.assign(entry, {
        shot_path: shot.path, current_take_path: current?.path ?? null, plays_current_take: current?.path === item.path, pinned: !!shot.data.pinned_take,
        take_model: take?.sidecar?.model ?? null,
        shot: {
          description: shot.data.description ?? null, action: shot.data.action ?? null, video_prompt: shot.data.video_prompt ?? null,
          dialogue: shot.data.dialogue ?? [], soundscape: shot.data.soundscape ?? null, music: shot.data.music ?? null, avoid: shot.data.avoid ?? null,
        },
        storyboard_paths: shot.media.filter((media) => media.kind === 'image' && media.path.startsWith(`${shot.path}/storyboards/`)).map((media) => media.path).sort(),
        cast: [...(shot.data.cast?.characters ?? []), ...(shot.data.cast?.locations ?? []), ...(shot.data.cast?.objects ?? [])].map((key) => {
          const found = findFolderAsset(scan, key);
          return found ? { kind: found.kind, name: found.entity.data.name, folder_path: found.entity.path, favorite_path: effectiveFavorite(found.entity)?.path ?? null } : { name: key, missing: true };
        }),
        take_audio: takeFile ? { has_audio: (await probeVideoAsync(takeFile)).has_audio, heard: heard(take) } : null,
      });
      if (takeFile) await framesOf(item.path!, async () => {
        const probe = await probeVideoAsync(takeFile);
        const aspect = probe.width && probe.height ? probe.width / probe.height : 16 / 9;
        const offsets = gridOffsets(item.duration_s, fpsGrid);
        const times = offsets.map((offset) => sourceTime(item, offset));
        const frames = await Promise.all(times.map((time) => frameAt(takeFile, time, item.path!)));
        await writeFile(path.join(itemsDir, `${name}-grid.jpg`), await gridSheet(frames, offsets.map((offset) => filmTime(item.start_s + offset)), aspect));
        const first = sourceTime(item, 0);
        const last = sourceTime(item, item.duration_s);
        await writeFile(path.join(itemsDir, `${name}-in.jpg`), await sharp(await frameAt(takeFile, first, item.path!)).jpeg({ quality: 90 }).toBuffer());
        await writeFile(path.join(itemsDir, `${name}-out.jpg`), await sharp(await frameAt(takeFile, last, item.path!)).jpeg({ quality: 90 }).toBuffer());
        Object.assign(entry, {
          grid_path: `${out.relative}/items/${name}-grid.jpg`,
          grid: offsets.map((offset, index) => ({ film_s: round(item.start_s + offset), film: filmTime(item.start_s + offset), take_s: times[index] })),
          in_frame_path: `${out.relative}/items/${name}-in.jpg`, in_frame_take_s: first,
          out_frame_path: `${out.relative}/items/${name}-out.jpg`, out_frame_take_s: last,
        });
      });
    } else if (exportFile) await framesOf(exportPath!, async () => {
      // A title or still has no take: its grid is what the film shows there.
      const offsets = gridOffsets(item.duration_s, fpsGrid);
      const probe = await probeVideoAsync(exportFile!);
      const aspect = probe.width && probe.height ? probe.width / probe.height : 16 / 9;
      const frames = await Promise.all(offsets.map((offset) => frameAt(exportFile!, item.start_s + offset, exportPath!)));
      await writeFile(path.join(itemsDir, `${name}-grid.jpg`), await gridSheet(frames, offsets.map((offset) => filmTime(item.start_s + offset)), aspect));
      Object.assign(entry, { grid_path: `${out.relative}/items/${name}-grid.jpg`, grid_from: 'export', grid: offsets.map((offset) => ({ film_s: round(item.start_s + offset), film: filmTime(item.start_s + offset) })) });
    });
    if (exportFile && options.clips !== false) await framesOf(exportPath!, async () => {
      await run(ffmpegPath(), ['-v', 'error', '-y', '-ss', String(item.start_s), '-t', String(item.duration_s), '-i', exportFile!,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', path.join(itemsDir, `${name}-clip.mp4`)], { timeout: 120_000 });
      entry.export_clip_path = `${out.relative}/items/${name}-clip.mp4`;
    });
    if (frameErrors.length) entry.frame_errors = frameErrors;
    return entry;
  });

  const cues = timeline.cues.map((cue) => ({
    cue_id: cue.id, kind: cue.kind, path: cue.path, note: cue.note ?? null, start_s: cue.start_s, start: filmTime(cue.start_s), play_s: round(cue.play_s),
    file_s: cue.file_duration_s, in_s: cue.in_s ?? 0, ...cueEnding(cue, timeline.total_s),
    fade_in_s: cue.mix.fade_in_s, fade_out_s: cue.mix.fade_out_s, measured_lufs: cue.sound.measured_lufs, level_db: cue.sound.level_db, applied_gain_db: cue.sound.gain_db, short_by_db: cue.sound.short_by_db,
    heard: heard(mediaAt(cue.path)),
    issues: timeline.issues.filter((issue) => issue.cue_id === cue.id).map((issue) => issue.message),
  }));

  const layers = timeline.layers.flatMap((layer) => layer.clips.map((clip) => {
    const available = clip.file_duration_s === null ? null : clip.file_duration_s - (clip.in_s ?? 0);
    const asked = clip.duration_s ?? available;
    return {
      clip_id: clip.id, track: layer.id, kind: clip.kind, path: clip.path, start_s: clip.start_s, play_s: round(clip.play_s), end_s: round(clip.start_s + clip.play_s),
      file_s: clip.file_duration_s, has_alpha: clip.has_alpha,
      past_film_end: asked !== null && clip.start_s + asked > timeline.total_s + SAME_S,
      longer_than_file: clip.duration_s !== undefined && available !== null && clip.duration_s > available + SAME_S,
      issues: timeline.issues.filter((issue) => issue.clip_id === clip.id).map((issue) => issue.message),
    };
  }));

  const renders = await compositionRenders(root);
  const used = new Set([...timeline.items.map((item) => item.path), ...timeline.layers.flatMap((layer) => layer.clips.map((clip) => clip.path))]);
  const motion = await Promise.all((await compositionFolders(root)).map(async (folder) => {
    const composition = await scanComposition(root, folder);
    const sourceTimes = await Promise.all([...composition.files, ...composition.external].map((file) => mtime(root, file.path)));
    const sourceMs = Math.max(0, ...sourceTimes.map((time) => time ?? 0));
    const made = renders.filter((render) => render.composition === folder).sort((a, b) => b.modifiedMs - a.modifiedMs);
    const html = await readFile(await resolveProjectPath(root, `${folder}/index.html`), 'utf8').catch(() => '');
    const width = /data-width="(\d+)"/.exec(html)?.[1];
    const height = /data-height="(\d+)"/.exec(html)?.[1];
    return {
      composition_path: folder, canvas: width && height ? { width: Number(width), height: Number(height) } : null,
      source_modified_at: sourceMs ? new Date(sourceMs).toISOString() : null,
      render_paths: made.map((render) => render.path), newest_render_path: made[0]?.path ?? null,
      in_cut: made.some((render) => used.has(render.path)),
      stale: !made[0] || sourceMs > made[0].modifiedMs || renderIsStale(made[0], composition) === true, problems: composition.problems,
    };
  }));

  const references: Record<string, unknown> = {};
  for (const file of ['script.md', 'look.md']) if (await mtime(root, file) !== null) references[`${file.replace('.md', '')}_path`] = file;
  const notes = (await readdir(await resolveNewProjectPath(root, 'notes')).catch(() => [] as string[])).filter((name) => name.endsWith('.md')).sort().map((name) => `notes/${name}`);
  references.notes_paths = notes;

  const manifest = {
    project: { id: scan.project.id, name: scan.project.name, aspect_ratio: scan.project.aspect_ratio },
    bundle_path: out.relative, made_at: new Date().toISOString(), fps_grid: fpsGrid,
    scope: options.scene ? { scene: options.scene } : options.shots?.length ? { shots: options.shots } : 'cut',
    export: exported, film: { total_s: timeline.total_s, total: filmTime(timeline.total_s), fps: timeline.fps, mix: { lufs: timeline.mix.lufs, true_peak_dbtp: timeline.mix.true_peak_dbtp, buses: timeline.mix.buses, bus_targets: timeline.mix.bus_targets } },
    references, items: bundled, cues, layers, motion,
    subtitles: timeline.subtitles ? { path: timeline.subtitles.path, burn: timeline.subtitles.burn, lines: timeline.subtitles.lines.length, issues: timeline.subtitles.issues } : null,
    sync,
    missing_shots: timeline.missing_shots,
    cut_issues: timeline.issues,
    flags: {
      stale_export: exported ? exported.stale : null,
      no_export: !exported,
      not_current_take: bundled.filter((entry) => entry.plays_current_take === false).map((entry) => entry.item_id),
      frame_errors: bundled.filter((entry) => entry.frame_errors).map((entry) => ({ item_id: entry.item_id, label: entry.label, errors: entry.frame_errors as Array<{ path: string; message: string }> })),
      cut_off_cues: cues.filter((cue) => cue.cut_off).map((cue) => cue.cue_id),
      layer_overruns: layers.filter((clip) => clip.past_film_end || clip.longer_than_file).map((clip) => clip.clip_id),
      stale_motion: motion.filter((entry) => entry.stale).map((entry) => entry.composition_path),
      motion_problems: motion.filter((entry) => entry.problems.length).map((entry) => entry.composition_path),
      cuts_off_voice: sync.cuts.map((entry) => entry.item_id),
      subtitle_sync: sync.subtitles.map((entry) => entry.index),
    },
    missing_paths: [] as string[],
  };
  const missing: string[] = [];
  for (const named of [...new Set(namedPaths(manifest))]) if (await mtime(root, named) === null) missing.push(named);
  manifest.missing_paths = missing;

  return { manifest, dir: out.dir };
}

type Manifest = Awaited<ReturnType<typeof qaManifest>>['manifest'];

/** Make a QA bundle: its frames, grids and clips, manifest.json and index.md, in a fresh folder under .valryn/qa/. */
export async function buildQaBundle(root: string, options: QaOptions = {}) {
  const { manifest, dir } = await qaManifest(root, options);
  await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeFile(path.join(dir, 'index.md'), indexMarkdown(manifest), 'utf8');
  return { ...manifest, manifest_path: `${manifest.bundle_path}/manifest.json`, index_path: `${manifest.bundle_path}/index.md`, absolute_path: dir, disposable: true };
}

/** The manifest as Markdown, for a reviewer that reads files: links are relative to the bundle folder. */
function indexMarkdown(manifest: Manifest): string {
  const fromBundle = (relative: string) => `${'../'.repeat(manifest.bundle_path.split('/').length)}${relative}`;
  const inBundle = (relative: string) => relative.slice(manifest.bundle_path.length + 1);
  const exported = manifest.export as { path: string; stale: boolean; newer_than_export: string[]; duration_s: number | null } | null;
  const lines = [
    `# QA bundle: ${manifest.project.name}`, '',
    `Made ${manifest.made_at}. Film ${manifest.film.total} (${manifest.film.total_s} s) at ${manifest.film.mix.lufs} LUFS. Full data: [manifest.json](manifest.json).`, '',
    exported ? `Export: [${exported.path}](${fromBundle(exported.path)})${exported.stale ? ` - **stale**: newer than it: ${exported.newer_than_export.join(', ') || 'its length differs from the cut'}` : ''}` : 'Export: **none** in exports/.', '',
    'References: ' + [manifest.references.script_path, manifest.references.look_path, ...(manifest.references.notes_paths as string[])].filter(Boolean).map((file) => `[${file}](${fromBundle(file as string)})`).join(', '), '',
    '## Picture', '',
  ];
  for (const item of manifest.items as Array<Record<string, any>>) {
    lines.push(`### ${item.index + 1}. ${item.label} (${item.film_start}-${item.film_end})`, '');
    if (item.path) lines.push(`- Plays [${item.path}](${fromBundle(item.path)}) from ${item.in_s ?? 0} s${item.speed !== 1 ? ` at ${item.speed}x` : ''}${item.freeze_s ? `, holds ${item.freeze_s} s` : ''}${item.dissolve_s ? `, dissolves in over ${item.dissolve_s} s` : ''}${item.plays_current_take === false ? ` - **not the current take** (${item.current_take_path})` : ''}`);
    if (item.shot?.action) lines.push(`- Action: ${item.shot.action}`);
    if (item.sound) lines.push(`- Own sound: ${item.mute ? 'muted' : `${item.sound.measured_lufs ?? 'unmeasured'} LUFS, ${item.sound.applied_gain_db} dB applied`}`);
    if (item.grid_path) lines.push(`- Grid: [${inBundle(item.grid_path)}](${inBundle(item.grid_path)})${item.in_frame_path ? `, [in](${inBundle(item.in_frame_path)}), [out](${inBundle(item.out_frame_path)})` : ''}`);
    if (item.export_clip_path) lines.push(`- In the film: [${inBundle(item.export_clip_path)}](${inBundle(item.export_clip_path)})`);
    for (const member of item.cast ?? []) if (member.favorite_path) lines.push(`- ${member.kind} ${member.name}: [sheet](${fromBundle(member.favorite_path)})`);
    for (const issue of item.issues ?? []) lines.push(`- Issue: ${issue}`);
    for (const error of item.frame_errors ?? []) lines.push(`- **Frames missing** from [${error.path}](${fromBundle(error.path)}): ${error.message}`);
    lines.push('');
  }
  lines.push('## Sound', '');
  for (const cue of manifest.cues) lines.push(`- ${cue.kind} [${cue.path}](${fromBundle(cue.path)}) ${cue.start}, plays ${cue.play_s} s of ${cue.available_s ?? '?'} s: ends ${cue.ends}${cue.stopped_by ? ` (${cue.stopped_by})` : ''}; ${cue.measured_lufs ?? 'unmeasured'} LUFS, ${cue.applied_gain_db} dB applied`);
  if (manifest.layers.length) {
    lines.push('', '## Layers', '');
    for (const clip of manifest.layers) lines.push(`- ${clip.track} [${clip.path}](${fromBundle(clip.path)}) ${filmTime(clip.start_s)}-${filmTime(clip.end_s)}${clip.past_film_end ? ' - **runs past the film**' : ''}${clip.longer_than_file ? ' - **longer than its file**' : ''}`);
  }
  if (manifest.motion.length) {
    lines.push('', '## Motion', '');
    for (const entry of manifest.motion) lines.push(`- ${entry.composition_path}: ${entry.newest_render_path ?? 'never rendered'}${entry.stale ? ' - **source newer than its render**' : ''}${entry.problems.length ? ` - ${entry.problems.length} problem(s)` : ''}`);
  }
  lines.push('', '## Sync', '', manifest.sync.clean ? '- Every cut under speech sits on a pause; no subtitle crosses a cut or breaks badly.' : '');
  for (const entry of manifest.sync.cuts) lines.push(`- Cut ${filmTime(entry.at_s)} (${entry.kinds.join(', ')}): ${entry.message}`);
  for (const entry of manifest.sync.subtitles) lines.push(`- Subtitle ${entry.index + 1} (${entry.kind}): ${entry.message}`);
  if (manifest.sync.untranscribed.length) lines.push(`- Not transcribed, so not checked: ${manifest.sync.untranscribed.map((entry) => entry.path).join(', ')}`);
  if (manifest.missing_paths.length) lines.push('', `Missing paths: ${manifest.missing_paths.join(', ')}`);
  return `${lines.join('\n')}\n`;
}
