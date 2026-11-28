import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import yazl from 'yazl';
import { resolveVideoDimensions } from '../comfy/dims';
import { FFMPEG_TIMEOUT_MS } from '../assemble';
import { probeAudioAsync, probeVideoAsync } from '../media/probe';
import { busLoudness, duckFilter, measureNow, momentaryLoudness, TRUE_PEAK_CEILING_DBTP, type BusLoudness, type Loudness } from '../media/loudness';
import { SUBTITLE_STYLE_DEFAULTS, type CutGrade, type SidecarFile, type SubtitleStyle } from './format';
import { mediaId } from './model';
import { resolveNewProjectPath, resolveProjectPath } from './paths';
import { createJsonSync, createTextSync } from './atomic-write';
import { currentSpeech, currentTake, findScannedShot, scanProject, SHOT_NOT_FOUND, type ScannedProject } from './scan';
import { shotCues, srtText, type Cue } from './media-helpers';
import { nextExportPath } from './export-name';
import type { PlacedItem } from './drafts';
import { ffmpegPath, ffprobePath } from "../media/ffmpeg";

const run = promisify(execFile);
/** The film's frame rate: every item is cut to whole frames of it. */
export const FILM_FPS = 24;
const FPS = FILM_FPS;

/** One entry of an edit list. `dissolve_s` cross-fades from the entry before it. */
export type EditItem =
  | { shot?: string; take?: string; in_s?: number; out_s?: number; speed?: number; freeze_s?: number; dissolve_s?: number; gain_db?: number; mute?: boolean; muted_on?: string; voice?: 'original' | 'clean' | 'effects'; grade?: CutGrade;
      backdrop?: { color: string } | { image: string } }
  | { image: string; duration_s: number; dissolve_s?: number; grade?: CutGrade }
  | { title: string; subtitle?: string; duration_s: number; dissolve_s?: number };

export interface EditOptions {
  scene_id?: string;
  allow_partial?: boolean;
  edit?: EditItem[];
  /** Mix each shot's current speech under its take, from the shot's first frame. */
  speech?: boolean;
  music?: { path: string; gain_db?: number; start_s?: number; duck?: boolean };
  /** Burn shot dialogue into the picture, timed as export_srt times it. */
  subtitles?: boolean;
  /**
   * An SRT file's cues on the film's clock (a cut's subtitles): burned into the
   * film, or written to the zip, in place of shot dialogue.
   */
  subtitle_file?: {
    path: string; cues: Cue[];
    /** How they look when burned (defaults from format.ts); `burn` false leaves the picture clean, `soft` adds a subtitle stream. */
    style?: SubtitleStyle & { size: number; color: string; outline: number; position: 'bottom' | 'top'; margin_v: number };
    burn?: boolean;
    soft?: boolean;
  };
  /** Sounds laid over the film at film times, as `resolveCut` places a cut's cues. */
  cues?: SoundCue[];
  /**
   * The film's versions, in place of `cues` and `subtitle_file`: one picture,
   * each with its own sounds and subtitles. A file each, named for its
   * language, or with `tracks` one file with a sound track per version and
   * each one's subtitles as a stream, none burned in.
   */
  versions?: FilmVersion[];
  tracks?: boolean;
  /** Pictures laid over the film, bottom first, as `resolveCut` places a cut's layer clips. */
  layers?: OverlayClip[];
  /** Duck music cues under the film's sound and speech cues (default true). */
  duck?: boolean;
  /** Normalise the finished mix to this integrated loudness; null or absent leaves it. */
  loudness_lufs?: number | null;
  /** The true-peak ceiling the levelled mix is limited under (default TRUE_PEAK_CEILING_DBTP). */
  true_peak_dbtp?: number;
  /**
   * Upscale the joined, graded picture before layers and subtitles go on:
   * `run` gets the silent picture, the frames where items start, and the
   * frame count, and returns the upscaled picture at `frame`, frame for frame.
   */
  upscale?: { frame: { width: number; height: number }; run: (picture: string, cuts: number[], frames: number, plain: Array<{ from: number; to: number }>) => Promise<string>; settings?: Record<string, unknown> };
  /** Where the cut places each edit item, by index: recorded in the export's sidecar so a moment of it finds its item again (`drafts.ts`). */
  placed?: PlacedItem[];
  /** Each edit item's compiled grade (a .cube file, `media/grade.ts`), by index; null or absent leaves it ungraded. */
  item_luts?: Array<string | null>;
  /**
   * Each edit item's sound, by index: the file to play in place of the take's
   * own track (its clean version, aligned with the take) and the gain to play
   * it at, replacing the item's `gain_db`. Null or absent keeps the take's track.
   */
  item_sounds?: Array<{ path: string; gain_db: number } | null>;
  /**
   * Write a zip for another editor instead of a mixed film: the silent picture,
   * one WAV stem per kind of sound, the dialogue as SRT, and a README.
   */
  stems?: boolean;
  /**
   * Film-time spans where the takes' own sound is a spoken line (shots with
   * dialogue): with speech cues, the voice the export's bus loudness is
   * measured from. Absent counts none of the takes' sound as voice.
   */
  speech_spans?: Array<{ from_s: number; to_s: number }>;
}

/** One language's version of a film: its sounds and subtitles over the shared picture. `language` null is a film that names none. */
export interface FilmVersion {
  language: string | null;
  cues?: SoundCue[];
  subtitle_file?: EditOptions['subtitle_file'];
}

/** The three-letter codes MP4 tags a track with, for the languages whose short tag differs; others are tagged undetermined and named in words. */
const MP4_LANGUAGES: Record<string, string> = { en: 'eng', zh: 'zho', ja: 'jpn', ko: 'kor', es: 'spa', fr: 'fra', de: 'deu', it: 'ita', pt: 'por', ru: 'rus', ar: 'ara', hi: 'hin', vi: 'vie', th: 'tha', id: 'ind', tr: 'tur', nl: 'nld', pl: 'pol', uk: 'ukr' };
const mp4Language = (tag: string) => { const base = tag.split('-')[0]; return MP4_LANGUAGES[base] ?? (base.length === 3 ? base : 'und'); };
const languageName = (tag: string) => new Intl.DisplayNames(['en'], { type: 'language' }).of(tag) ?? tag;

/** A sound placed on the film's clock: it plays `play_s` from `trim_in_s` into its file, starting at `start_s`. */
export interface SoundCue {
  kind: 'music' | 'narration' | 'dialogue' | 'effects';
  path: string;
  start_s: number;
  play_s: number;
  trim_in_s?: number;
  gain_db?: number;
  fade_in_s?: number;
  fade_out_s?: number;
}

/**
 * A picture over the film: a video from `in_s` or an image, playing `play_s`
 * from `start_s`, fitted inside the frame, scaled, centred at `x`, `y`
 * (fractions of the frame), at `opacity`, with fades. Transparency is kept.
 */
export interface OverlayClip {
  path: string;
  kind: 'video' | 'image';
  has_alpha: boolean;
  start_s: number;
  play_s: number;
  in_s?: number;
  x?: number;
  y?: number;
  scale?: number;
  /** contain fits it inside the frame; cover fills the frame, cropping what is over. */
  fit?: 'contain' | 'cover';
  opacity?: number;
  fade_in_s?: number;
  fade_out_s?: number;
}

/**
 * The shot and take an edit item names: a shot alone is its current take; a
 * take is its media id, its project-relative path, or its path inside the
 * shot (`takes/take-02.mp4`), with or without the shot beside it. Errors say
 * which of these failed, so a cut can be fixed from the message.
 */
export function findTake(scan: ScannedProject, item: { shot?: string; take?: string }, label: string) {
  if (!scan.project) throw new Error('Invalid project folder.');
  const projectId = scan.project.id;
  const shots = scan.scenes.flatMap((entry) => entry.shots);
  if (!item.shot && !item.take) throw new Error(`${label} names a shot, a take, an image or a title.`);
  const shot = item.shot ? findScannedShot(scan, item.shot)?.shot : undefined;
  if (item.shot && !shot) throw new Error(`${label}: shot ${item.shot} is not in this project. ${SHOT_NOT_FOUND.slice(SHOT_NOT_FOUND.indexOf('Name'))}`);
  if (!item.take) {
    const take = currentTake(shot!);
    if (!take) throw new Error(`${label}: the shot has no take.`);
    return { shot: shot!, take };
  }
  const named = item.take;
  // A path inside a shot names a take only beside its shot; alone it would match the first shot with that file.
  const matches = (owner: (typeof shots)[number], media: (typeof shots)[number]['media'][number]) => media.kind === 'video' &&
    (media.path === named || (!!shot && media.path === `${owner.path}/${named}`) || mediaId(projectId, media) === named);
  for (const owner of shot ? [shot] : shots) {
    const take = owner.media.find((media) => matches(owner, media));
    if (take) return { shot: owner, take };
  }
  throw new Error(shot
    ? `${label}: ${named} is not a take of this shot (give its id, its path in the project, or its path in the shot such as takes/take-01.mp4).`
    : `${label}: ${named} is not a take in this project (give its id or its path in the project, or name its shot to use a path in the shot).`);
}

/** True when the call asks for more than joining whole current takes. */
export function needsEditAssembly(options: EditOptions): boolean {
  return !!(options.edit || options.speech || options.music || options.subtitles || options.subtitle_file || options.versions || options.cues?.length || options.layers?.length || options.loudness_lufs != null);
}

/**
 * One item rendered on its own: exactly `frames` frames of picture and a WAV of
 * exactly `frames * FRAME_SAMPLES` samples, so joining items never rounds.
 */
type Segment = { file: string; audio: string; frames: number; duration: number; dissolve: number; cues: Cue[] };

/*
  Items are joined at 48 kHz, where a 24 fps frame is exactly 2000 samples, so
  every cut and dissolve falls on a whole frame and a whole sample at once.
*/
const JOIN_RATE = 48000;
const FRAME_SAMPLES = JOIN_RATE / 24;
/*
  A sound that starts or stops mid-waveform clicks. Every hard edge, a take's
  sound at a cut or before a freeze and a cue's ends, rises or falls over
  10 ms, too short to hear as a fade.
*/
const EDGE_FADE_S = 0.01;

/*
  Windows FFmpeg bundles often have no fontconfig setup, so text is drawn from
  a named font file; Microsoft YaHei covers Chinese and Latin. Elsewhere,
  fontconfig picks a CJK font by name.
*/
const WINDOWS_FONTS = 'C\\:/Windows/Fonts';
const drawFont = process.platform === 'win32' ? `fontfile='${WINDOWS_FONTS}/msyh.ttc'` : `font='Noto Sans CJK SC'`;
const DEFAULT_SUBTITLE_FONT = process.platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC';

/** The subtitles filter's font and style options: libass reads the SRT and draws it as this style says. */
function subtitleStyle(style: Partial<NonNullable<EditOptions['subtitle_file']>['style']> = {}) {
  const resolved = { ...SUBTITLE_STYLE_DEFAULTS, ...style };
  // libass colours are &HAABBGGRR, and an SRT's style takes SSA's alignment numbers (2 bottom centre, 6 top centre).
  const [r, g, b] = [1, 3, 5].map((at) => resolved.color.slice(at, at + 2));
  const force = [`FontName=${style.font ?? DEFAULT_SUBTITLE_FONT}`, `FontSize=${resolved.size}`, `PrimaryColour=&H00${b}${g}${r}`,
    `Outline=${resolved.outline}`, `MarginV=${resolved.margin_v}`, `Alignment=${resolved.position === 'top' ? 6 : 2}`].join(',');
  return `${process.platform === 'win32' ? `fontsdir='${WINDOWS_FONTS}':` : ''}force_style='${force}'`;
}

/** A picture fitted to the frame; `lut` (a .cube in the work folder) grades it before the bars are added, so they stay black. */
/** FFmpeg's atempo takes 0.5 to 2 in one step, so other speeds chain steps; empty at normal speed. */
export function atempo(speed: number): string {
  if (speed === 1) return '';
  const steps: number[] = [];
  let left = speed;
  while (left > 2) { steps.push(2); left /= 2; }
  while (left < 0.5) { steps.push(0.5); left /= 0.5; }
  steps.push(left);
  return steps.map((step) => `,atempo=${+step.toFixed(6)}`).join('');
}

function picture(frame: { width: number; height: number }, duration: number, lut?: string) {
  return `setpts=PTS-STARTPTS,fps=${FPS},scale=${frame.width}:${frame.height}:force_original_aspect_ratio=decrease,` +
    (lut ? `lut3d=file=${lut}:interp=tetrahedral,` : '') +
    `pad=${frame.width}:${frame.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=${duration}`;
}

/** Copy an item's compiled LUT into the work folder under a plain name, so the filter needs no path escaping. */
async function stageLut(work: string, index: number, file: string | null | undefined): Promise<string | undefined> {
  if (!file) return undefined;
  const name = `grade-${index}.cube`;
  await copyFile(file, path.join(work, name));
  return name;
}

const VIDEO_CODEC = ['-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-video_track_timescale', '24000'];
const WAV_CODEC = ['-c:a', 'pcm_s24le', '-ar', String(JOIN_RATE), '-ac', '2'];

/** A stream's own length in seconds, which can differ from the container's. */
async function streamLength(file: string, stream: 'v:0' | 'a:0'): Promise<number> {
  const { stdout } = await run(ffprobePath(), ['-v', 'error', '-select_streams', stream, '-show_entries', 'stream=duration', '-of', 'csv=p=0', file],
    { timeout: FFMPEG_TIMEOUT_MS });
  return Number(stdout.trim());
}

/**
 * Seconds of sound a file's audio stream actually holds, counted from its AAC
 * frames of 1024 samples. Its stated duration spans any gap in its timestamps.
 */
async function heldSound(file: string, track = 0): Promise<number> {
  const { stdout } = await run(ffprobePath(), ['-v', 'error', '-select_streams', `a:${track}`, '-show_entries', 'stream=nb_frames,sample_rate', '-of', 'csv=p=0', file],
    { timeout: FFMPEG_TIMEOUT_MS });
  const [rate, frames] = stdout.trim().split(',').map(Number);
  return frames * 1024 / rate;
}

/** True when a sound file is digital silence throughout. */
async function isSilent(file: string): Promise<boolean> {
  const { stderr } = await run(ffmpegPath(), ['-v', 'info', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { timeout: FFMPEG_TIMEOUT_MS });
  const peak = /max_volume: (-?[\d.]+|-inf) dB/.exec(stderr)?.[1];
  return peak === undefined || peak === '-inf' || Number(peak) < -90;
}

/** Join files of one kind end to end without re-encoding. */
async function concatFiles(work: string, name: string, files: string[], output: string) {
  const manifest = path.join(work, `${name}.txt`);
  await writeFile(manifest, files.map((file) => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
  await run(ffmpegPath(), ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', manifest, '-c', 'copy', output], { timeout: FFMPEG_TIMEOUT_MS });
}

/*
  A long cut's graph and inputs would pass Windows' 32,767-character command
  line (a 15-minute cut with 139 cues failed with spawn ENAMETOOLONG), so the
  passes that grow with the cut read their graph from a file in the work
  folder, and their sound files are named from the project root they run in.
*/

/** The arguments that read a filter graph from a file in the work folder (FFmpeg 7's `-/` option prefix). */
async function graphFile(work: string, name: string, filters: string[]): Promise<string[]> {
  const file = path.join(work, `${name}-graph.txt`);
  await writeFile(file, filters.join(';\n'), 'utf8');
  return ['-/filter_complex', file];
}

/** A project file as an input of a pass run from the project root; `file:` keeps a colon in its name from reading as a protocol. */
function fromRoot(root: string, file: string): string {
  return `file:${path.relative(root, file).replace(/\\/g, '/')}`;
}

/**
 * Assemble from an edit list (or the current takes in story order), optionally
 * mixing shot speech and a music bed and burning in dialogue subtitles. Every
 * input is a file already in the project; nothing is generated.
 */
export async function assembleEdit(root: string, options: EditOptions) {
  const scan = await scanProject(root);
  if (!scan.project) throw new Error('Invalid project folder.');
  const projectName = scan.project.name;
  const scene = options.scene_id ? scan.scenes.find((entry) => entry.data.id === options.scene_id) : undefined;
  if (options.scene_id && !scene) throw new Error('Scene not found in this project.');
  const frame = resolveVideoDimensions(scan.project.aspect_ratio, scan.project.video_quality);

  // Without an edit list, the edit is every current take in story order, as assemble has always cut it.
  const missingShots: Array<{ scene_name: string; shot_name: string; shot_id: string }> = [];
  let items: EditItem[] = options.edit ?? [];
  if (!options.edit) {
    for (const entry of scan.scenes) {
      if (scene && entry !== scene) continue;
      for (const shot of entry.shots) {
        if (currentTake(shot)) items.push({ shot: shot.data.id });
        else missingShots.push({ scene_name: entry.data.name, shot_name: shot.data.description || path.basename(shot.path), shot_id: shot.data.id });
      }
    }
    if (missingShots.length && !options.allow_partial) return { assembled: false, missing_shots: missingShots };
  }
  if (!items.length) throw new Error('No takes available to assemble.');

  const resolveTake = (item: { shot?: string; take?: string }, index: number) => findTake(scan, item, `Item ${index + 1}`);

  // Every item's length first, so each is cut to whole frames on the film's own clock.
  type Planned = { item: EditItem; duration: number; dissolve: number;
    take?: ReturnType<typeof resolveTake> & { source: string; start: number; length: number; hasAudio: boolean; span: number; speed: number } };
  const planned: Planned[] = [];
  for (const [index, item] of items.entries()) {
    const dissolve = Math.max(0, item.dissolve_s ?? 0);
    if ('title' in item || 'image' in item) {
      if (!(item.duration_s > 0 && item.duration_s <= 60)) throw new Error(`Item ${index + 1}: duration_s must be more than 0 and at most 60.`);
      if ('image' in item && !/\.(png|jpe?g|webp)$/i.test(await resolveProjectPath(root, item.image))) throw new Error(`Item ${index + 1}: ${item.image} is not an image.`);
      planned.push({ item, duration: item.duration_s, dissolve });
      continue;
    }
    const resolved = resolveTake(item, index);
    const source = await resolveProjectPath(root, resolved.take.path);
    const probe = await probeVideoAsync(source);
    const length = probe.duration_s || resolved.shot.data.duration_s;
    const start = item.in_s ?? 0;
    const end = item.out_s ?? length;
    if (!(start >= 0 && end > start && end <= length + 0.05)) {
      throw new Error(`Item ${index + 1}: in_s and out_s must lie within the take's ${length.toFixed(2)} s, with out_s after in_s.`);
    }
    // A retimed item plays its span at its speed, then holds its last frame for freeze_s.
    const speed = item.speed ?? 1;
    planned.push({ item, duration: (end - start) / speed + (item.freeze_s ?? 0), dissolve,
      take: { ...resolved, source, start, length, hasAudio: !!probe.has_audio, span: end - start, speed } });
  }
  if (planned[0].dissolve) throw new Error('The first item has nothing to dissolve from.');
  for (const [index, entry] of planned.entries()) {
    if (index && entry.dissolve >= Math.min(entry.duration, planned[index - 1].duration)) {
      throw new Error(`Item ${index + 1}: dissolve_s must be shorter than it and the item before it.`);
    }
  }

  // Where each item starts on the film's clock, after the dissolves before it.
  const starts: number[] = [];
  let clock = 0;
  for (const [index, entry] of planned.entries()) {
    clock -= entry.dissolve;
    starts[index] = clock;
    clock += entry.duration;
  }
  /*
    Each item's first and last frame are rounded from its place on that clock,
    never from its own length, so rounding cannot build up along a long film:
    the picture ends within half a frame of the plan however many items it has.
  */
  const bounds = planned.map((entry, index) => ({ first: Math.round(starts[index] * FPS), last: Math.round((starts[index] + entry.duration) * FPS) }));
  const frames = bounds.map((bound) => bound.last - bound.first);
  const overlap = bounds.map((bound, index) => index ? bounds[index - 1].last - bound.first : 0);
  for (const [index, count] of frames.entries()) {
    if (overlap[index] + (overlap[index + 1] ?? 0) > count) throw new Error(`Item ${index + 1} is shorter than the dissolves into and out of it.`);
  }
  const totalFrames = bounds[bounds.length - 1].last;
  const total = totalFrames / FPS;
  /*
    Where an item plays on from the very sample the item before it stopped at
    (a split take), its sound runs on unbroken; every other edge is faded.
  */
  const soundOf = (index: number) => JSON.stringify([options.item_sounds?.[index] ?? null, (items[index] as { gain_db?: number; mute?: boolean }).gain_db,
    (items[index] as { mute?: boolean }).mute]);
  const runsOn = (index: number) => {
    const [before, after] = [planned[index - 1]?.take, planned[index]?.take];
    return !!before && !!after && !planned[index].dissolve && !(items[index - 1] as { freeze_s?: number }).freeze_s
      && before.source === after.source && before.speed === after.speed && Math.abs(before.start + before.span - after.start) < 0.001
      && soundOf(index - 1) === soundOf(index);
  };

  const work = await mkdtemp(path.join(os.tmpdir(), 'valryn-edit-'));
  try {
    const segments: Segment[] = [];
    for (const [index, entry] of planned.entries()) {
      const file = path.join(work, `${index}.mp4`);
      const audio = path.join(work, `${index}.wav`);
      const count = frames[index];
      const outputs = ['-map', '[v]', '-frames:v', String(count), '-an', ...VIDEO_CODEC, file, '-map', '[a]', '-vn', ...WAV_CODEC, audio];
      const fit = `apad,atrim=end_sample=${count * FRAME_SAMPLES}`;
      if (!entry.take) {
        const item = entry.item as Exclude<EditItem, { shot?: string }>;
        let inputs: string[];
        let visual: string;
        if ('title' in item) {
          // Text goes through files so no character needs filter escaping; each line is centred on its own.
          const unit = Math.min(frame.width, frame.height);
          await writeFile(path.join(work, `${index}-title.txt`), item.title, 'utf8');
          const lines = [`drawtext=${drawFont}:textfile=${index}-title.txt:expansion=none:fontcolor=white:fontsize=${Math.round(unit / 12)}:x=(w-tw)/2:` +
            (item.subtitle ? `y=h/2-th-${Math.round(unit / 60)}` : 'y=(h-th)/2')];
          if (item.subtitle) {
            await writeFile(path.join(work, `${index}-subtitle.txt`), item.subtitle, 'utf8');
            lines.push(`drawtext=${drawFont}:textfile=${index}-subtitle.txt:expansion=none:fontcolor=0xCCCCCC:fontsize=${Math.round(unit / 20)}:x=(w-tw)/2:y=h/2+${Math.round(unit / 40)}`);
          }
          inputs = ['-f', 'lavfi', '-i', `color=c=black:s=${frame.width}x${frame.height}:r=${FPS}`];
          visual = `${lines.join(',')},format=yuv420p`;
        } else {
          inputs = ['-loop', '1', '-i', await resolveProjectPath(root, item.image)];
          visual = picture(frame, entry.duration, await stageLut(work, index, options.item_luts?.[index]));
        }
        await run(ffmpegPath(), ['-v', 'error', '-y', ...inputs, '-f', 'lavfi', '-i', `anullsrc=r=${JOIN_RATE}:cl=stereo`,
          '-filter_complex', `[0:v:0]${visual}[v];[1:a:0]${fit}[a]`, ...outputs], { timeout: FFMPEG_TIMEOUT_MS, cwd: work });
        segments.push({ file, audio, frames: count, duration: entry.duration, dissolve: entry.dissolve, cues: [] });
        continue;
      }

      const { shot, source, start, length, hasAudio, span, speed } = entry.take;
      const duration = entry.duration;
      const speech = options.speech ? currentSpeech(shot) : null;
      const inputs = ['-ss', String(start), '-t', String(span), '-i', source];
      const tempo = atempo(speed);
      // The take's sound, and speech trimmed with it, ends at span / speed, before any freeze.
      const edges = (head: boolean) => (head && !runsOn(index) ? `,afade=t=in:d=${EDGE_FADE_S}` : '')
        + (runsOn(index + 1) ? '' : `,afade=t=out:st=${Math.max(0, span / speed - EDGE_FADE_S)}:d=${EDGE_FADE_S}`);
      const sound: string[] = [];
      // The take's own sound (or its clean version), raised, lowered or silenced in this cut only; speech mixed with it keeps its level.
      const item = entry.item as { gain_db?: number; mute?: boolean };
      const given = options.item_sounds?.[index] ?? null;
      const gain = given ? given.gain_db : item.gain_db;
      const level = item.mute ? ',volume=0' : gain ? `,volume=${gain}dB` : '';
      const replaced = given && given.path !== entry.take.take.path ? await resolveProjectPath(root, given.path) : null;
      if (replaced) {
        inputs.push('-ss', String(start), '-t', String(span), '-i', replaced);
        sound.push(`[1:a:0]asetpts=PTS-STARTPTS${tempo},aresample=${JOIN_RATE},aformat=channel_layouts=stereo${level}${edges(true)},apad[take]`);
      } else if (hasAudio) sound.push(`[0:a:0]asetpts=PTS-STARTPTS${tempo},aresample=${JOIN_RATE}${level}${edges(true)},apad[take]`);
      else { inputs.push('-f', 'lavfi', '-i', `anullsrc=r=${JOIN_RATE}:cl=stereo`); sound.push('[1:a:0]anull[take]'); }
      if (speech) {
        // Speech starts on the shot's first frame, so trimming the head trims the speech with it.
        const at = inputs.filter((value) => value === '-i').length;
        inputs.push('-i', await resolveProjectPath(root, speech.path));
        sound.push(`[${at}:a:0]atrim=start=${start}:duration=${span},asetpts=PTS-STARTPTS${tempo},aresample=${JOIN_RATE}${edges(start > 0)},apad[speech]`,`[take][speech]amix=inputs=2:normalize=0,${fit}[a]`);
      } else sound.push(`[take]${fit}[a]`);
      const lut = await stageLut(work, index, options.item_luts?.[index]);
      // A backdrop stands in for the take's picture; its sound plays on.
      const backdrop = (entry.item as { backdrop?: { color: string } | { image: string } }).backdrop;
      let pictureInput = '0:v:0';
      if (backdrop) {
        pictureInput = `${inputs.filter((value) => value === '-i').length}:v:0`;
        if ('color' in backdrop) inputs.push('-f', 'lavfi', '-i', `color=c=0x${backdrop.color.slice(1)}:s=${frame.width}x${frame.height}:r=${FPS}`);
        else inputs.push('-loop', '1', '-i', await resolveProjectPath(root, backdrop.image));
      }
      await run(ffmpegPath(), ['-v', 'error', '-y', ...inputs, '-filter_complex', [`[${pictureInput}]${speed !== 1 && !backdrop ? `setpts=(PTS-STARTPTS)/${speed},` : ''}${picture(frame, duration, lut)}[v]`, ...sound].join(';'), ...outputs],
        { timeout: FFMPEG_TIMEOUT_MS, cwd: work });
      const cues = (options.subtitles || options.stems) && !options.subtitle_file && !options.versions?.some((version) => version.subtitle_file) ? (await shotCues(root, shot, length, entry.take.take))
        .map((cue) => ({ ...cue, start: Math.max(0, (cue.start - start) / speed), end: Math.min(span / speed, (cue.end - start) / speed) }))
        .filter((cue) => cue.end > cue.start) : [];
      segments.push({ file, audio, frames: count, duration, dissolve: entry.dissolve, cues });
    }

    /*
      The film is a list of pieces joined without re-encoding: each item's body,
      and each dissolve as its own short clip made from just the two items it
      joins. One long graph of crossfades lost time on long films; pieces of
      known frame and sample counts cannot.
    */
    const pieces: Array<{ video: string; audio: string }> = [];
    const part = async (index: number, from: number, to: number) => {
      const segment = segments[index];
      if (from === 0 && to === segment.frames) return { video: segment.file, audio: segment.audio };
      const video = path.join(work, `${index}-body.mp4`);
      const audio = path.join(work, `${index}-body.wav`);
      await run(ffmpegPath(), ['-v', 'error', '-y', '-i', segment.file, '-i', segment.audio, '-filter_complex',
        `[0:v:0]trim=start_frame=${from}:end_frame=${to},setpts=PTS-STARTPTS[v];` +
        `[1:a:0]atrim=start_sample=${from * FRAME_SAMPLES}:end_sample=${to * FRAME_SAMPLES},asetpts=PTS-STARTPTS[a]`,
        '-map', '[v]', '-frames:v', String(to - from), '-an', ...VIDEO_CODEC, video, '-map', '[a]', '-vn', ...WAV_CODEC, audio], { timeout: FFMPEG_TIMEOUT_MS });
      return { video, audio };
    };
    for (const [index, segment] of segments.entries()) {
      const into = overlap[index];
      if (into) {
        const before = segments[index - 1];
        const video = path.join(work, `${index}-dissolve.mp4`);
        const audio = path.join(work, `${index}-dissolve.wav`);
        await run(ffmpegPath(), ['-v', 'error', '-y', '-i', before.file, '-i', before.audio, '-i', segment.file, '-i', segment.audio, '-filter_complex', [
          `[0:v:0]trim=start_frame=${before.frames - into}:end_frame=${before.frames},setpts=PTS-STARTPTS,settb=AVTB,fps=${FPS},format=yuv420p,setsar=1[out]`,
          `[2:v:0]trim=end_frame=${into},setpts=PTS-STARTPTS,settb=AVTB,fps=${FPS},format=yuv420p,setsar=1[in]`,
          `[out][in]xfade=transition=fade:duration=${into / FPS}:offset=0[v]`,
          `[1:a:0]atrim=start_sample=${(before.frames - into) * FRAME_SAMPLES}:end_sample=${before.frames * FRAME_SAMPLES},asetpts=PTS-STARTPTS[fade]`,
          `[3:a:0]atrim=end_sample=${into * FRAME_SAMPLES},asetpts=PTS-STARTPTS[rise]`,
          `[fade][rise]acrossfade=ns=${into * FRAME_SAMPLES},apad,atrim=end_sample=${into * FRAME_SAMPLES}[a]`,
        ].join(';'), '-map', '[v]', '-frames:v', String(into), '-an', ...VIDEO_CODEC, video, '-map', '[a]', '-vn', ...WAV_CODEC, audio], { timeout: FFMPEG_TIMEOUT_MS });
        pieces.push({ video, audio });
      }
      const to = segment.frames - (overlap[index + 1] ?? 0);
      if (to > into) pieces.push(await part(index, into, to));
    }
    const picturePath = path.join(work, 'picture.mp4');
    const takeSound = path.join(work, 'take-sound.wav');
    await concatFiles(work, 'picture', pieces.map((piece) => piece.video), picturePath);
    await concatFiles(work, 'sound', pieces.map((piece) => piece.audio), takeSound);
    let joined = path.join(work, 'joined.mp4');
    await run(ffmpegPath(), ['-v', 'error', '-y', '-i', picturePath, '-i', takeSound, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
      '-c:a', 'aac', '-ar', String(JOIN_RATE), '-ac', '2', '-movflags', '+faststart', joined], { timeout: FFMPEG_TIMEOUT_MS });
    /** A render whose picture is not the planned length is refused, never exported. */
    const checkLength = async (file: string) => {
      const measured = await streamLength(file, 'v:0');
      if (!(Math.abs(measured - total) <= 1.5 / FPS)) {
        throw new Error(`The picture came out ${measured.toFixed(2)} s long, not the planned ${total.toFixed(2)} s; nothing was exported.`);
      }
    };
    await checkLength(joined);
    /*
      The stages, in order (sprint decision D10): the graded picture, then the
      upscale, then layers, subtitles and sound at the delivered size, so the
      diffusion model never sees text or a cutout's edge.
    */
    const stages = ['picture'];
    let delivered: { width: number; height: number } = frame;
    if (options.upscale) {
      // Cut points are where segments may join without a visible seam.
      // Title cards are text drawn by FFmpeg: they are scaled, never sent through the model.
      const titles = planned.flatMap((entry, index) => ('title' in entry.item ? [{ from: bounds[index].first, to: bounds[index].last }] : []));
      const upscaled = await options.upscale.run(picturePath, bounds.map((bound) => bound.first).filter((first) => first > 0), totalFrames, titles);
      joined = path.join(work, 'joined-upscaled.mp4');
      await run(ffmpegPath(), ['-v', 'error', '-y', '-i', upscaled, '-i', takeSound, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
        '-c:a', 'aac', '-ar', String(JOIN_RATE), '-ac', '2', '-movflags', '+faststart', joined], { timeout: FFMPEG_TIMEOUT_MS });
      await checkLength(joined);
      delivered = options.upscale.frame;
      stages.push('upscale');
    }

    const overlays = (options.layers ?? []).filter((clip) => clip.play_s > 0 && clip.start_s < total);
    if (overlays.length) {
      joined = await overlayLayers(root, work, joined, overlays, delivered, total);
      await checkLength(joined);
      stages.push('layers');
    }

    const versions: FilmVersion[] = options.versions ?? [{ language: null, cues: options.cues, subtitle_file: options.subtitle_file }];
    const linesOf = (version: FilmVersion): Cue[] => version.subtitle_file
      ? version.subtitle_file.cues.filter((cue) => cue.start < total).map((cue) => ({ ...cue, end: Math.min(cue.end, total) }))
      : segments.flatMap((segment, index) => segment.cues.map((cue) => ({ ...cue, start: cue.start + starts[index], end: cue.end + starts[index] })));
    // The one music bed of the older call is a cue like any other.
    const soundsOf = (version: FilmVersion): Array<SoundCue & { duck: boolean }> => [
      ...(options.music ? [{ kind: 'music' as const, path: options.music.path, start_s: Math.max(0, options.music.start_s ?? 0),
        play_s: total - Math.max(0, options.music.start_s ?? 0), gain_db: options.music.gain_db, duck: !!options.music.duck }] : []),
      ...(version.cues ?? []).map((cue) => ({ ...cue, duck: cue.kind === 'music' && options.duck !== false })),
    ].filter((sound) => sound.play_s > 0 && sound.start_s < total);
    /** One sound trimmed, faded, levelled and placed at its film time, padded to the film's length. */
    const placeSound = (sound: SoundCue, input: number, out: string) => {
      const play = Math.min(sound.play_s, total - sound.start_s);
      const fadeIn = Math.min(Math.max(EDGE_FADE_S, sound.fade_in_s ?? 0), play / 2);
      const fadeOut = Math.min(Math.max(EDGE_FADE_S, sound.fade_out_s ?? 0), play / 2);
      const chain = [`atrim=start=${Math.max(0, sound.trim_in_s ?? 0)}:duration=${play}`, 'asetpts=PTS-STARTPTS', `aresample=${JOIN_RATE}`,
        ...(fadeIn ? [`afade=t=in:d=${fadeIn}`] : []), ...(fadeOut ? [`afade=t=out:st=${play - fadeOut}:d=${fadeOut}`] : []),
        `volume=${sound.gain_db ?? 0}dB`, `adelay=${Math.round(sound.start_s * 1000)}:all=1`,
        // adelay stamps a trimmed sound's lead-in wrongly, so the closing trim would drop the delay; count samples afresh.
        'asetpts=N/SR/TB', 'apad', `atrim=end=${total}`,
        /*
          Even frames, the samples unchanged. Cues at the mix's own rate reach it
          in apad's and atrim's uneven frames, and FFmpeg 7 then ended the ducked
          music's tap up to a second early, at random.
        */
        'asetnsamples=n=1024:p=0'];
      return `[${input}:a:0]${chain.join(',')}[${out}]`;
    };
    if (options.stems) {
      return await writeStems({ root, work, joined, takeSound, total, sounds: soundsOf(versions[0]), placeSound, subtitles: linesOf(versions[0]), subtitleFile: versions[0].subtitle_file?.path, items, scene,
        projectName: versions[0].language ? `${scan.project.name}-${versions[0].language}` : scan.project.name });
    }
    /**
     * One version's finished sound, levelled: its file (null when the film's
     * own sound is all there is and stays as it is), the voice and the music
     * before and after ducking tapped from the mix, and the mix's own loudness
     * before mastering.
     */
    const mixVersion = async (version: FilmVersion, at: number) => {
      const sounds = soundsOf(version);
      const tag = at ? `-${at + 1}` : '';
      // Levelling digital silence divides by zero and stops the encoder, so a film with no sound at all is left as it is.
      const loudness = options.loudness_lufs != null && (sounds.length || !(await isSilent(takeSound))) ? options.loudness_lufs : null;
      let busTaps: { voice: string; dry: string; wet: string } | null = null;
      let mixLufs: number | null = null;
      const inputs = ['-i', joined];
      const filters: string[] = [];
      let audioMap = '0:a:0';
      if (sounds.length || loudness !== null) {
        /*
          With music in a levelled film, the graph also taps the voice and the
          music before and after ducking, for the sidecar's bus loudness.
          asplit copies samples exactly, so the delivered mix is unchanged.
        */
        const analyse = loudness !== null && sounds.some((sound) => sound.kind === 'music');
        const taps = { voice: [] as string[], dry: [] as string[], wet: [] as string[] };
        const placed: Array<{ label: string; kind: SoundCue['kind']; duck: boolean }> = [];
        for (const [index, sound] of sounds.entries()) {
          const file = await resolveProjectPath(root, sound.path);
          await probeAudioAsync(file);
          inputs.push('-i', fromRoot(root, file));
          const split = !analyse ? []
            : sound.kind === 'music' ? [`d${index}`, ...(sound.duck ? [] : [`w${index}`])]
            : sound.kind === 'narration' || sound.kind === 'dialogue' ? [`v${index}`] : [];
          filters.push(placeSound(sound, index + 1, split.length ? `r${index}` : `s${index}`));
          if (split.length) filters.push(`[r${index}]asplit=${split.length + 1}[s${index}]${split.map((tap) => `[${tap}]`).join('')}`);
          for (const tap of split) taps[tap[0] === 'v' ? 'voice' : tap[0] === 'd' ? 'dry' : 'wet'].push(tap);
          placed.push({ label: `s${index}`, kind: sound.kind, duck: sound.duck });
        }
        const mixOf = (labels: string[], out: string) => filters.push(labels.length === 1
          ? `[${labels[0]}]anull[${out}]`
          : `${labels.map((label) => `[${label}]`).join('')}amix=inputs=${labels.length}:normalize=0:duration=first[${out}]`);
        // Speech keys the music down: narration, and a take's dialogue separated from its picture.
        const voices = placed.filter((sound) => sound.kind === 'narration' || sound.kind === 'dialogue').map((sound) => sound.label);
        const ducked = placed.filter((sound) => sound.duck).map((sound) => sound.label);
        const plain = placed.filter((sound) => sound.kind !== 'narration' && sound.kind !== 'dialogue' && !sound.duck).map((sound) => sound.label);
        const layers = ['film'];
        if (ducked.length) {
          // Dialogue keys the music down: the film's own sound, and any speech laid over it.
          filters.push(analyse ? '[0:a:0]asplit=3[film][filmkey][filmtap]' : '[0:a:0]asplit=2[film][filmkey]');
          let key = 'filmkey';
          if (voices.length) {
            mixOf(voices, 'voice');
            filters.push('[voice]asplit=2[voicemix][voicekey]', '[filmkey][voicekey]amix=inputs=2:normalize=0:duration=first[key]');
            key = 'key';
            layers.push('voicemix');
          }
          mixOf(ducked, 'bed');
          filters.push(duckFilter('bed', key, analyse ? 'duckedraw' : 'ducked'));
          if (analyse) { filters.push('[duckedraw]asplit=2[ducked][wducked]'); taps.wet.unshift('wducked'); }
          layers.push('ducked');
        } else {
          filters.push(analyse ? '[0:a:0]asplit=2[film][filmtap]' : '[0:a:0]anull[film]');
          if (voices.length) { mixOf(voices, 'voicemix'); layers.push('voicemix'); }
        }
        layers.push(...plain);
        mixOf(layers, 'mix');
        audioMap = '[mix]';
        if (analyse) {
          // The takes' own sound is voice only inside shots with a spoken line.
          filters.push(`[filmtap]volume='${spanGate(options.speech_spans ?? [])}':eval=frame[filmvoice]`);
          mixOf(['filmvoice', ...taps.voice], 'voicetap');
          mixOf(taps.dry, 'drytap');
          mixOf(taps.wet, 'wettap');
          busTaps = { voice: path.join(work, `tap-voice${tag}.wav`), dry: path.join(work, `tap-music-dry${tag}.wav`), wet: path.join(work, `tap-music-wet${tag}.wav`) };
        }
      }
      /*
        The mix is rendered on its own first. Mixed in the same run as the
        subtitle burn-in, FFmpeg dropped seconds of sound near the start and
        left a gap in the audio timestamps, which players heard as the sound
        slipping out of place.
      */
      let file: string | null = null;
      if (audioMap !== '0:a:0') {
        const mixed = path.join(work, `mix${tag}.wav`);
        const wav = ['-c:a', 'pcm_s24le', '-ar', String(MIX_RATE), '-ac', '2', '-t', String(total)];
        const tapOutputs = busTaps ? ([['voicetap', busTaps.voice], ['drytap', busTaps.dry], ['wettap', busTaps.wet]] as const)
          .flatMap(([label, file]) => ['-map', `[${label}]`, ...wav, file]) : [];
        await run(ffmpegPath(), ['-v', 'error', '-y', ...inputs, ...await graphFile(work, `mix${tag}`, filters), '-map', audioMap,
          ...wav, mixed, ...tapOutputs], { timeout: FFMPEG_TIMEOUT_MS, cwd: root });
        file = mixed;
        if (loudness !== null) {
          const mastered = await master(work, mixed, loudness, options.true_peak_dbtp ?? TRUE_PEAK_CEILING_DBTP, total, tag);
          file = mastered.path;
          mixLufs = mastered.input_lufs;
        }
      }
      return { sounds, loudness, file, busTaps: busTaps as { voice: string; dry: string; wet: string } | null, mixLufs };
    };

    /** One file in exports/: one version, or several as tracks of one film. */
    const deliver = async (group: FilmVersion[]) => {
      const tracks = group.length > 1;
      const [first] = group;
      const lines = group.map(linesOf);
      const subtitleLines = lines[0];
      // A cut's subtitles burn unless it says not to; shot dialogue burns when asked for. Either can also ship as a stream, as every version's does in tracks.
      const cues = tracks || first.subtitle_file?.burn === false ? [] : subtitleLines;
      const soft = group.map((version, index) => ({ language: version.language, lines: tracks || version.subtitle_file?.soft ? lines[index] : [] })).filter((entry) => entry.lines.length);
      const mixes: Array<Awaited<ReturnType<typeof mixVersion>>> = [];
      for (const version of group) mixes.push(await mixVersion(version, versions.indexOf(version)));
      const { sounds, loudness, busTaps, mixLufs } = mixes[0];
      let finished = joined;
      if (tracks || sounds.length || cues.length || soft.length || loudness !== null) {
        finished = path.join(work, `finished-${versions.indexOf(first) + 1}.mp4`);
        const film = ['-i', joined];
        const sound: string[] = [];
        for (const [index, { file }] of mixes.entries()) {
          const codec = (name: string) => tracks ? `${name}:a:${index}` : name === '-c' ? '-c:a' : `${name}:a`;
          if (file) {
            film.push('-i', file);
            sound.push('-map', `${film.length / 2 - 1}:a:0`, codec('-c'), 'aac', codec('-b'), '256k', ...(tracks ? [`-ar:a:${index}`, String(MIX_RATE), `-ac:a:${index}`, '2'] : ['-ar', String(MIX_RATE), '-ac', '2']));
          } else sound.push('-map', '0:a:0', codec('-c'), 'copy');
          const language = group[index].language;
          if (language) sound.push(`-metadata:s:a:${index}`, `language=${mp4Language(language)}`, `-metadata:s:a:${index}`, `handler_name=${languageName(language)}`, `-metadata:s:a:${index}`, `title=${languageName(language)}`, `-disposition:a:${index}`, index ? '0' : 'default');
        }
        const softMaps: string[] = [];
        for (const [index, entry] of soft.entries()) {
          const name = `soft-${index + 1}.srt`;
          await writeFile(path.join(work, name), srtText(entry.lines), 'utf8');
          film.push('-i', name);
          // A soft subtitle stream is one more input, mapped as mov_text after the picture and sound.
          softMaps.push('-map', `${film.length / 2 - 1}:s:0`, `-c:s:${index}`, 'mov_text', `-metadata:s:s:${index}`, `title=${entry.language ? languageName(entry.language) : 'Subtitles'}`,
            ...(entry.language ? [`-metadata:s:s:${index}`, `language=${mp4Language(entry.language)}`, `-metadata:s:s:${index}`, `handler_name=${languageName(entry.language)}`] : []));
        }
        if (cues.length) await writeFile(path.join(work, 'subtitles.srt'), srtText(subtitleLines), 'utf8');
        await run(ffmpegPath(), ['-v', 'error', '-y', ...film,
          ...(cues.length ? ['-filter_complex', `[0:v:0]subtitles=subtitles.srt:${subtitleStyle(first.subtitle_file?.style)}[sub]`, '-map', '[sub]',
            '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p'] : ['-map', '0:v:0', '-c:v', 'copy']),
          ...sound, ...softMaps, '-t', String(total), '-movflags', '+faststart', finished], { timeout: FFMPEG_TIMEOUT_MS, cwd: work });
        await checkLength(finished);
        for (const index of group.keys()) {
          const held = await heldSound(finished, index);
          if (!(held >= total - 0.1)) throw new Error(`The ${group[index].language ? `${group[index].language} ` : ''}sound came out holding ${held.toFixed(2)} s of the planned ${total.toFixed(2)} s; it was not exported.`);
        }
      }
      // The export's own sound, measured as delivered: what its sidecar records.
      const levels: Array<Loudness | null> = [];
      for (const [index, entry] of mixes.entries()) levels.push(entry.loudness !== null ? await measureNow(finished, undefined, tracks ? index : undefined) : null);
      const measured = levels[0];
      // Voice against music at the delivered level: the taps moved by the gain mastering gave the mix, as measured.
      let buses: BusLoudness | null = null;
      if (busTaps && measured?.integrated_lufs != null && mixLufs !== null) {
        const [voice, dry, wet] = await Promise.all([busTaps.voice, busTaps.dry, busTaps.wet].map((file) => momentaryLoudness(file)));
        buses = busLoudness(voice, dry.moments, wet.moments, measured.integrated_lufs - mixLufs);
      }

      const exportsDir = await resolveNewProjectPath(root, 'exports');
      await mkdir(exportsDir, { recursive: true });
      const outRel = await nextExportPath(root, [projectName, ...(tracks ? group.map((version) => version.language) : [first.language])].filter(Boolean).join('-'), 'mp4', scene?.path);
      const sidecarRel = outRel.replace(/\.mp4$/i, '.json');
      await copyFile(finished, await resolveNewProjectPath(root, outRel), constants.COPYFILE_EXCL);
      const probe = await probeVideoAsync(await resolveNewProjectPath(root, outRel));
      const sidecar: SidecarFile = {
        id: randomUUID(), kind: 'video', role: 'export', origin: 'valryn', created_at: new Date().toISOString(),
        prompt: `Assembled ${scene ? `scene "${scene.data.name}"` : 'film'} from ${items.length} edit item${items.length === 1 ? '' : 's'}`,
        settings: { ...(scene ? { scene_id: scene.data.id } : {}), edit: items, speech: !!options.speech,
          music: options.music ?? null, subtitles: first.subtitle_file?.path ?? !!options.subtitles,
          ...(first.subtitle_file ? { subtitles_burned: cues.length > 0, subtitles_soft: soft.length > 0 } : {}),
          ...(first.cues?.length ? { cues: first.cues, duck: options.duck !== false } : {}),
          ...(first.language ? { language: first.language } : {}),
          ...(tracks ? { tracks: group.map((version, index) => ({ language: version.language, subtitles: version.subtitle_file?.path ?? null, cues: version.cues ?? [], loudness: levels[index] })) } : {}),
          ...(overlays.length ? { layers: overlays } : {}),
          ...(options.item_sounds?.some(Boolean) ? { item_sounds: options.item_sounds } : {}),
          ...(options.item_luts?.some(Boolean) ? { graded_items: options.item_luts.map((lut) => !!lut) } : {}),
          ...(options.placed ? { placed: options.placed } : {}),
          ...(options.upscale ? { upscale: options.upscale.settings ?? true } : {}),
          stages: [...stages, ...(cues.length ? ['subtitles'] : []), ...(loudness !== null || sounds.length ? ['mix'] : [])],
          ...(loudness !== null ? { loudness_lufs: loudness, true_peak_ceiling_dbtp: options.true_peak_dbtp ?? TRUE_PEAK_CEILING_DBTP } : {}) },
        ...(measured ? { loudness: { ...measured, basis: 'measured', ...(buses ? { buses } : {}) } } : {}),
        duration_s: probe.duration_s || total,
        resolution: `${probe.width || frame.width}x${probe.height || frame.height}`,
      };
      createJsonSync(await resolveNewProjectPath(root, sidecarRel), sidecar);
      // The cut's subtitles travel beside the film as an .srt of the same name, on the film's clock.
      const srtPaths: string[] = [];
      for (const [index, version] of group.entries()) {
        if (!version.subtitle_file || !lines[index].length) continue;
        // One film with several tracks has a file per language beside it, as players look for them: film.en.srt.
        const srtRel = outRel.replace(/\.mp4$/i, tracks ? `.${version.language}.srt` : '.srt');
        createTextSync(await resolveNewProjectPath(root, srtRel), srtText(lines[index]));
        srtPaths.push(srtRel);
      }
      return {
        assembled: true, path: outRel, sidecar_path: sidecarRel, duration_s: probe.duration_s || total, items: items.length, srt_path: srtPaths[0] ?? null,
        srt_paths: tracks ? srtPaths : undefined, languages: group.flatMap((version) => version.language ?? []),
        missing_shots: missingShots, subtitle_cues: cues.length,
        loudness: measured && buses ? { ...measured, buses } : measured,
        audio_policy: `Take audio kept${options.speech ? ', current speech mixed from each shot\'s first frame' : ''}${options.music ? `, music bed mixed${options.music.duck ? ' and ducked under the film\'s sound' : ''}` : ''}${first.cues?.length ? `, ${first.cues.length} cue${first.cues.length === 1 ? '' : 's'} laid over${options.duck !== false && first.cues.some((cue) => cue.kind === 'music') ? ', music ducked under dialogue and speech' : ''}` : ''}${loudness !== null ? `, normalised to ${loudness} LUFS` : ''}.`,
      };
    };
    const groups = options.tracks ? [versions] : versions.map((version) => [version]);
    const files: Array<Awaited<ReturnType<typeof deliver>>> = [];
    for (const group of groups) files.push(await deliver(group));
    const [main] = files;
    return {
      assembled: main.assembled, path: main.path, sidecar_path: main.sidecar_path, duration_s: main.duration_s, items: main.items, srt_path: main.srt_path, srt_paths: main.srt_paths,
      languages: main.languages, missing_shots: main.missing_shots, subtitle_cues: main.subtitle_cues, loudness: main.loudness, audio_policy: main.audio_policy,
      // A film per language: what each one is.
      exports: files.length > 1 ? files.map((file) => ({ language: file.languages[0], path: file.path, sidecar_path: file.sidecar_path, srt_path: file.srt_path,
        duration_s: file.duration_s, subtitle_cues: file.subtitle_cues, loudness: file.loudness })) : undefined,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** The finished mix's sample rate. */
const MIX_RATE = 48000;

/**
 * Bring a mix to its delivery loudness and hold it under the true-peak
 * ceiling: loudnorm measures it in one pass and applies one linear gain in a
 * second (dynamic only when the ceiling forces it), then a limiter running at
 * loudnorm's 192 kHz (so it limits true peaks, not just samples) catches what
 * is left, half a dB under the ceiling to leave room for the AAC encoder.
 */
async function master(work: string, mixed: string, lufs: number, ceiling: number, total: number, tag = ''): Promise<{ path: string; input_lufs: number | null }> {
  const target = `I=${lufs}:TP=${ceiling - 0.5}:LRA=11`;
  const { stderr } = await run(ffmpegPath(), ['-hide_banner', '-nostats', '-i', mixed, '-af', `loudnorm=${target}:print_format=json`, '-f', 'null', '-'],
    { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  const json = JSON.parse(stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1)) as Record<string, string>;
  const measured = `measured_I=${json.input_i}:measured_TP=${json.input_tp}:measured_LRA=${json.input_lra}:measured_thresh=${json.input_thresh}:offset=${json.target_offset}`;
  const limit = Math.pow(10, (ceiling - 0.5) / 20).toFixed(4);
  const output = path.join(work, `mastered${tag}.wav`);
  /*
    loudnorm resamples to 192 kHz internally; the mix's rate is restored after
    the limiter. It can also leave holes in its timestamps without dropping a
    sample, so the sound is restamped end to end from the first sample.
  */
  await run(ffmpegPath(), ['-v', 'error', '-y', '-i', mixed, '-af',
    `loudnorm=${target}:${measured}:linear=true,alimiter=limit=${limit}:level=false:attack=1:release=50,aresample=${MIX_RATE},asetpts=N/SR/TB`,
    '-c:a', 'pcm_s24le', '-ar', String(MIX_RATE), '-ac', '2', '-t', String(total), output], { timeout: FFMPEG_TIMEOUT_MS });
  // The mix's integrated loudness before mastering, as loudnorm measured it.
  const input = Number(json.input_i);
  return { path: output, input_lufs: Number.isFinite(input) ? input : null };
}

/** A volume expression that is 1 inside the spans and 0 elsewhere, touching spans merged. */
export function spanGate(spans: Array<{ from_s: number; to_s: number }>): string {
  const merged: Array<{ from_s: number; to_s: number }> = [];
  for (const span of [...spans].filter((entry) => entry.to_s > entry.from_s).sort((a, b) => a.from_s - b.from_s)) {
    const last = merged[merged.length - 1];
    if (last && span.from_s <= last.to_s + 0.001) last.to_s = Math.max(last.to_s, span.to_s);
    else merged.push({ ...span });
  }
  return merged.length ? merged.map((span) => `between(t,${span.from_s.toFixed(3)},${span.to_s.toFixed(3)})`).join('+') : '0';
}

/*
  The layers, in one pass over the joined film. Each clip is decoded with its
  alpha (a VP9 WebM keeps it only through libvpx), fitted inside the frame (or,
  with fit cover, filling it and cropped) and scaled, faded and made translucent through its alpha, then shifted to its
  film time and laid over the picture; the film's sound is copied untouched.
  Clips are read by movie sources inside the graph, not as inputs of their
  own: FFmpeg 7's input scheduler can stall for good when two clip inputs wait
  far apart on the film (a cut that rendered in 48 s hung at 13 s after its
  cutaways moved). Each clip is first put in the work folder, as the
  subtitles are, so no project path needs escaping inside the graph: a still
  as it is, a video cut to what plays as lossless FFV1 (a movie source cannot
  choose libvpx, and FFV1 keeps the alpha with FFmpeg's own decoder).
*/
async function overlayLayers(root: string, work: string, film: string, clips: OverlayClip[], frame: { width: number; height: number }, total: number) {
  const filters: string[] = [];
  let below = '0:v:0';
  for (const [index, clip] of clips.entries()) {
    const name = `layer-${String(index).padStart(2, '0')}`;
    const file = await resolveProjectPath(root, clip.path);
    const play = Math.min(clip.play_s, total - clip.start_s);
    let source: string;
    if (clip.kind === 'image') {
      const local = `${name}${path.extname(clip.path).toLowerCase()}`;
      await copyFile(file, path.join(work, local));
      source = `movie=${local},loop=loop=-1:size=1,trim=duration=${play}`;
    } else {
      await run(ffmpegPath(), ['-v', 'error', '-y', ...(clip.has_alpha && /\.webm$/i.test(clip.path) ? ['-c:v', 'libvpx-vp9'] : []),
        '-ss', String(clip.in_s ?? 0), '-t', String(play), '-i', file, '-map', '0:v:0', '-an', '-c:v', 'ffv1', `${name}.mkv`],
      { timeout: FFMPEG_TIMEOUT_MS, cwd: work });
      source = `movie=${name}.mkv`;
    }
    const scale = clip.scale ?? 1;
    const box = { width: Math.round(frame.width * scale), height: Math.round(frame.height * scale) };
    const fadeIn = Math.min(clip.fade_in_s ?? 0, play / 2);
    const fadeOut = Math.min(clip.fade_out_s ?? 0, play / 2);
    const chain = [
      source, 'setpts=PTS-STARTPTS', `fps=${FPS}`,
      ...(clip.fit === 'cover'
        ? [`scale=w=${box.width}:h=${box.height}:force_original_aspect_ratio=increase`, `crop=${box.width}:${box.height}`]
        : [`scale=w=${box.width}:h=${box.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`]),
      'format=yuva420p',
      ...(fadeIn ? [`fade=t=in:st=0:d=${fadeIn}:alpha=1`] : []),
      ...(fadeOut ? [`fade=t=out:st=${play - fadeOut}:d=${fadeOut}:alpha=1`] : []),
      ...(clip.opacity !== undefined && clip.opacity < 1 ? [`colorchannelmixer=aa=${clip.opacity}`] : []),
      `setpts=PTS+${clip.start_s}/TB`,
    ];
    filters.push(`${chain.join(',')}[o${index}]`);
    const x = `${frame.width}*${clip.x ?? 0.5}-w/2`;
    const y = `${frame.height}*${clip.y ?? 0.5}-h/2`;
    filters.push(`[${below}][o${index}]overlay=x='${x}':y='${y}':eof_action=pass:enable='between(t,${clip.start_s},${clip.start_s + play})'[l${index}]`);
    below = `l${index}`;
  }
  const out = path.join(work, 'layered.mp4');
  await run(ffmpegPath(), ['-v', 'error', '-y', '-i', film, ...await graphFile(work, 'layers', filters), '-map', `[${below}]`, '-map', '0:a:0',
    ...VIDEO_CODEC, '-c:a', 'copy', '-t', String(total), '-movflags', '+faststart', out], { timeout: FFMPEG_TIMEOUT_MS, cwd: work });
  return out;
}

const STEM_LABELS: Record<'film' | 'narration' | 'music', string> = {
  film: 'Take sound: each take\'s own audio, its dialogue and effects',
  narration: 'Narration: narration cues laid over the film',
  music: 'Music: music cues, faded and ducked under dialogue and speech as in the preview',
};

/**
 * The cut for another editor, as one zip in exports/: the silent picture, a
 * full-length WAV stem for the takes' own sound and for each kind of cue the
 * cut has, the subtitles as SRT (the cut's own, else shot dialogue), and a README. Every file starts at 0:00, so
 * laying them all at the start of a timeline lines them up. Stems are placed
 * and ducked exactly as the preview mixes them, before its loudness levelling.
 */
async function writeStems({ root, work, joined, takeSound, total, sounds, placeSound, subtitles, subtitleFile, items, scene, projectName }: {
  root: string; work: string; joined: string; takeSound: string; total: number;
  sounds: Array<SoundCue & { duck: boolean }>;
  placeSound: (sound: SoundCue, input: number, out: string) => string;
  subtitles: Cue[]; subtitleFile?: string; items: EditItem[]; scene?: { path: string; data: { name: string } }; projectName: string;
}) {
  const out = path.join(work, 'stems');
  await mkdir(out);
  await run(ffmpegPath(), ['-v', 'error', '-y', '-i', joined, '-map', '0:v:0', '-an', '-c:v', 'copy', '-movflags', '+faststart',
    path.join(out, 'picture.mp4')], { timeout: FFMPEG_TIMEOUT_MS });

  /*
    The takes' sound is the joined WAV itself, not the film's AAC: each AAC
    piece keeps its encoder priming, which players skip by timestamp but a WAV
    would keep, slipping the stem behind the picture at every cut.
  */
  const inputs = ['-i', takeSound];
  // Even frames like a placed cue's: the takes' sound is the ducked music's key, and uneven frames can end that tap early.
  const filters = [`[0:a:0]apad,atrim=end=${total},asetnsamples=n=1024:p=0[taken]`];
  const placed: Array<{ label: string; kind: SoundCue['kind']; duck: boolean }> = [];
  for (const [index, sound] of sounds.entries()) {
    const file = await resolveProjectPath(root, sound.path);
    await probeAudioAsync(file);
    inputs.push('-i', fromRoot(root, file));
    filters.push(placeSound(sound, 1 + index, `s${index}`));
    placed.push({ label: `s${index}`, kind: sound.kind, duck: sound.duck });
  }
  const mixOf = (labels: string[], name: string) => filters.push(labels.length === 1
    ? `[${labels[0]}]anull[${name}]`
    : `${labels.map((label) => `[${label}]`).join('')}amix=inputs=${labels.length}:normalize=0:duration=first[${name}]`);
  // A take's sound separated from its picture is still the takes' sound: it goes in that stem.
  mixOf(['taken', ...placed.filter((sound) => sound.kind === 'dialogue' || sound.kind === 'effects').map((sound) => sound.label)], 'takes');
  const voices = placed.filter((sound) => sound.kind === 'narration').map((sound) => sound.label);
  const music = placed.filter((sound) => sound.kind === 'music');
  const stems: Array<{ kind: keyof typeof STEM_LABELS; label: string }> = [{ kind: 'film', label: 'film' }];
  const ducked = music.filter((sound) => sound.duck).map((sound) => sound.label);
  if (ducked.length) {
    // The same key as the preview: the takes' sound, plus any narration laid over it.
    filters.push('[takes]asplit=2[film][filmkey]');
    let key = 'filmkey';
    if (voices.length) {
      mixOf(voices, 'voicemix');
      filters.push('[voicemix]asplit=2[narration][voicekey]', '[filmkey][voicekey]amix=inputs=2:normalize=0:duration=first[key]');
      key = 'key';
    }
    mixOf(ducked, 'bed');
    filters.push(duckFilter('bed', key, 'ducked'));
    const plain = music.filter((sound) => !sound.duck).map((sound) => sound.label);
    mixOf(['ducked', ...plain], 'music');
  } else {
    filters.push('[takes]anull[film]');
    if (voices.length) mixOf(voices, 'narration');
    if (music.length) mixOf(music.map((sound) => sound.label), 'music');
  }
  if (voices.length) stems.push({ kind: 'narration', label: 'narration' });
  if (music.length) stems.push({ kind: 'music', label: 'music' });
  const names = stems.map((stem, index) => `${index + 1}-${stem.kind === 'film' ? 'take-sound' : stem.kind}.wav`);
  await run(ffmpegPath(), ['-v', 'error', '-y', ...inputs, ...await graphFile(work, 'stems', filters),
    ...stems.flatMap((stem, index) => ['-map', `[${stem.label}]`, '-c:a', 'pcm_s24le', '-ar', '48000', '-ac', '2', '-t', String(total), path.join(out, names[index])])],
    { timeout: FFMPEG_TIMEOUT_MS, cwd: root });

  const files = ['picture.mp4', ...names];
  if (subtitles.length) {
    await writeFile(path.join(out, 'subtitles.srt'), srtText(subtitles), 'utf8');
    files.push('subtitles.srt');
  }
  const minutes = `${Math.floor(total / 60)}:${String(Math.floor(total % 60)).padStart(2, '0')}`;
  await writeFile(path.join(out, 'README.txt'), [
    `${scene ? `Scene "${scene.data.name}"` : 'Film'}, ${minutes}, ${items.length} edit item${items.length === 1 ? '' : 's'}, exported by Valryn Studio ${new Date().toISOString()}.`,
    '',
    'Every file starts at 0:00 and runs the whole film. Put each on its own track at the start of the timeline and they line up.',
    '',
    'picture.mp4  The cut, picture only, 24 fps.',
    ...stems.map((stem, index) => `${names[index]}  ${STEM_LABELS[stem.kind]}.`),
    ...(subtitles.length ? [subtitleFile
      ? `subtitles.srt  The cut's subtitles, from ${subtitleFile}, on the film's clock.`
      : 'subtitles.srt  Shot dialogue, timed by rule from each shot\'s speech, not measured.'] : []),
    '',
    'Audio is 48 kHz 24-bit WAV, at the levels the preview places it, before the preview\'s loudness levelling.',
    '',
  ].join('\r\n'), 'utf8');
  files.push('README.txt');

  const exportsDir = await resolveNewProjectPath(root, 'exports');
  await mkdir(exportsDir, { recursive: true });
  const outRel = await nextExportPath(root, projectName, 'zip', scene?.path);
  const filename = path.posix.basename(outRel);
  const folder = filename.replace(/\.zip$/i, '');
  const zipped = path.join(work, filename);
  await new Promise<void>((resolve, reject) => {
    const zip = new yazl.ZipFile();
    // Media is already compressed and WAV barely shrinks; storing keeps a long film quick to export.
    for (const name of files) zip.addFile(path.join(out, name), `${folder}/${name}`, { compress: name.endsWith('.txt') || name.endsWith('.srt') });
    zip.outputStream.pipe(createWriteStream(zipped)).on('close', resolve).on('error', reject);
    zip.end();
  });
  await copyFile(zipped, await resolveNewProjectPath(root, outRel), constants.COPYFILE_EXCL);
  return {
    assembled: true, path: outRel, sidecar_path: null, duration_s: total, items: items.length,
    missing_shots: [], subtitle_cues: subtitles.length, files,
    audio_policy: `Stems: ${stems.map((stem) => stem.kind === 'film' ? 'take sound' : stem.kind).join(', ')}; placed and ducked as the preview mixes them, not levelled.`,
  };
}
