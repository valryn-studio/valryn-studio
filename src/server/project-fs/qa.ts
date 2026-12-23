import { execFile } from "node:child_process";
import { link, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { probeVideoAsync } from "../media/probe";
import { cachedProbe } from "../media/probe-cache";
import { heardSegments } from "../media/transcript";
import { ffmpegPath } from "../media/ffmpeg";
import { compositionFolders, compositionRenders, renderIsStale, scanComposition } from "../motion/composition";
import { refused } from "../errors";
import { CUT_FILE, pictureCuts, resolveCut, sceneRenders, type Timeline, type TimelineItem } from "./cut";
import { filmFrame } from "./assembly/clock";
import { FILM_FPS } from "./film-fps";
import { syncReport } from "./sync";
import { findFolderAsset } from "./folder-inputs";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";
import { currentTake, effectiveFavorite, findScannedShot, scanProject, type ProjectMedia, type ScannedProject } from "./scan";
import { transcriptOf } from "./transcripts";
import { heardInProject, musicReused, MUSIC_GAP_DEFAULT_S, narrationWithoutMusic, voiceOverlaps, withoutMusic } from "./sound-timeline";

/*
  A QA bundle: one read-only look at the film for a reviewer that watches and
  listens (an external QA agent, or the film agent's own review). It resolves
  everything a reviewer would otherwise guess: a small copy of the export to
  watch straight through, in parts a multimodal reviewer can open, which take each
  item plays and which part of it, every level as get_cut measured it, how each
  cue ends, layer clips past the film, and stale exports and renders. Frames,
  grids and clips go to a fresh folder under .valryn/qa/, disposable like
  previews: a new bundle links the watch parts and clips of an earlier one
  made from the same export instead of encoding them again, and removes the
  bundles it supersedes (QA_KEEP_BUNDLES, QA_KEEP_RECENT_MS). Nothing in the project, its sidecars or cut.json is written, and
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
/** The watch copy: its shorter edge at most this, its picture bitrate held near WATCH_VIDEO_KBPS, so a part's size follows from its length. */
const WATCH_EDGE = 540;
const WATCH_VIDEO_KBPS = 900;
const WATCH_AUDIO_KBPS = 96;
/** An item whose grid frames average below this luma (0 black, 1 white) is flagged as nearly black. */
export const QA_DARK_LUMA = 0.05;
/**
 * Two items whose middle grid frames differ in at most this many bits of a
 * 256-bit difference hash look like the same picture. At 64 bits, two title
 * cards of one design with different words came 2 bits apart (Ep 1, #105b and
 * #157); at 256 they are 30 apart, and different live shots over 100.
 */
export const QA_SIMILAR_BITS = 16;
/**
 * A layer clip that stops this many film frames or fewer short of a picture
 * cut or of the next clip on its track (or starts that late after a cut) lets
 * the picture under it flash through: a gap no one means. Ep 1's overlays
 * flashed for 1 to 3 frames.
 */
export const QA_SLIVER_FRAMES = 6;
const HASH_SIDE = 16;
/** A frame whose luma varies less than this (standard deviation, 0 to 1) is flat: no fingerprint to compare. */
const QA_MIN_DETAIL = 0.02;
type Picture = { mean_luma: number; min_luma: number; hash: bigint | null };
/** Film seconds in one watch part, by default: about 30 MB, under the file limits multimodal reviewers have. */
export const QA_DEFAULT_WATCH_PART_S = 240;
/** Bundles a new one leaves in .valryn/qa/, itself included: the newest this many, and any made in the last QA_KEEP_RECENT_MS (a reviewer may still be reading them). Older ones are removed. */
export const QA_KEEP_BUNDLES = 2;
export const QA_KEEP_RECENT_MS = 60 * 60 * 1000;
const BUNDLE_NAME = /^\d{8}-\d{6}-\d{3}$/;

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
  /** Write a small copy of the export to watch straight through, in parts (default true). */
  watch?: boolean;
  /** Film seconds in one watch part. */
  watch_part_s?: number;
  /** The shortest stretch with no music that without_music lists. */
  music_gap_s?: number;
}

const round = (value: number, places = 3) => Math.round(value * 10 ** places) / 10 ** places;

/** Film time as m:ss.s, as a reviewer quotes it. */
export function filmTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
}

async function mtime(root: string, relative: string): Promise<number | null> {
  try {
    return (await stat(await resolveProjectPath(root, relative))).mtimeMs;
  } catch {
    return null;
  }
}

/** The newest .mp4 in exports/, as get_cut names the last render. */
async function newestExport(root: string): Promise<string | null> {
  const dir = await resolveNewProjectPath(root, "exports");
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => /\.mp4$/i.test(name));
  const dated = await Promise.all(
    names.map(async (name) => ({ name, modified: (await stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? -1 })),
  );
  const newest = dated.filter((entry) => entry.modified >= 0).sort((a, b) => b.modified - a.modified)[0];
  return newest ? `exports/${newest.name}` : null;
}

/**
 * An export beside the cut: `named`, else for a scope of some items the newest
 * scene render holding them all (current ones first), else the newest film in
 * exports/. For a film, what of the cut changed after it was made and whether
 * their lengths differ; for a scene render, whether its keys still match the
 * cut (`sceneRenders`), where it starts on the film (`offset_s`: film time is
 * export time plus it) and the film stretch it covers. Null when there is none.
 */
export async function exportBesideCut(root: string, timeline: Timeline, named?: string, scoped?: TimelineItem[]) {
  const renders =
    named?.startsWith("exports/scenes/") || (!named && scoped && scoped.length < timeline.items.length)
      ? await sceneRenders(root, timeline)
      : [];
  let render = named ? renders.find((entry) => entry.path === named) : undefined;
  if (!named && scoped?.length) {
    const [low, high] = [Math.min(...scoped.map((item) => item.index)), Math.max(...scoped.map((item) => item.index))];
    render = renders
      .filter((entry) => entry.window && entry.window.first <= low && entry.window.last >= high)
      .sort((a, b) => Number(b.current) - Number(a.current) || b.modifiedMs - a.modifiedMs)[0];
  }
  const relative = render?.path ?? named ?? (await newestExport(root));
  if (!relative) return null;
  const file = await resolveProjectPath(root, relative).catch(() => {
    throw refused(`${relative} is not a file in this project.`);
  });
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw refused(`${relative} is not a file in this project.`);
  const probe = await probeOf(file);
  if (render) {
    // A scene render whose first or last item left the cut cannot be placed on the film.
    if (!render.window)
      throw refused(
        `${relative} is a scene render of items no longer in the cut. Render the scene again with assemble({cut: true, scenes}).`,
      );
    const window = render.window;
    if (scoped?.some((item) => item.index < window.first || item.index > window.last))
      throw refused(`${relative} covers the film from ${filmTime(window.from_s)} to ${filmTime(window.to_s)}; the scope runs outside it.`);
    const lengthOff = probe.duration_s !== null && Math.abs(probe.duration_s - (window.to_s - window.from_s)) > 0.1;
    return {
      path: relative,
      file,
      info,
      probe,
      newer: [] as string[],
      lengthOff,
      stale: !render.current || lengthOff,
      offset_s: window.from_s,
      scene_render: { scenes: render.scenes, film_from_s: round(window.from_s), film_to_s: round(window.to_s), current: render.current },
    };
  }
  const inputs = [
    CUT_FILE,
    ...timeline.items.map((item) => item.path),
    ...timeline.cues.map((cue) => cue.path),
    ...timeline.layers.flatMap((layer) => layer.clips.map((clip) => clip.path)),
    timeline.subtitles?.path,
  ].filter((entry): entry is string => !!entry);
  const newer: string[] = [];
  for (const input of [...new Set(inputs)]) if (((await mtime(root, input)) ?? 0) > info.mtimeMs) newer.push(input);
  const lengthOff = probe.duration_s !== null && Math.abs(probe.duration_s - timeline.total_s) > 0.1;
  return { path: relative, file, info, probe, newer, lengthOff, stale: newer.length > 0 || lengthOff, offset_s: 0, scene_render: null };
}

/** A video's probe, once per file version: a bundle reads each take, and the export for every title and still, many times. */
const probeOf = (file: string) => cachedProbe("video", file, probeVideoAsync, (probe) => !!probe.duration_s);

/** One frame of a video at a time, as PNG bytes, read from FFmpeg's output without a temp file. `relative` names the file in the error. */
async function frameAt(file: string, time: number, relative: string): Promise<Buffer> {
  const { stdout } = await run(
    ffmpegPath(),
    ["-v", "error", "-ss", String(Math.max(0, time)), "-i", file, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 20_000 },
  );
  if (!stdout.length) throw new Error(`No frame at ${time}s in ${relative}.`);
  return stdout;
}

/** A frame's mean luma (0 black, 1 white) and a 256-bit difference hash of it. */
async function frameLook(frame: Buffer): Promise<{ luma: number; detail: number; hash: bigint }> {
  // stats() reads the input's own channels, before greyscale(), so luma is measured on the converted pixels themselves.
  const grey = await sharp(frame).resize(64, 36, { fit: "fill" }).greyscale().raw().toBuffer();
  const luma = grey.reduce((sum, value) => sum + value, 0) / grey.length / 255;
  const detail = Math.sqrt(grey.reduce((sum, value) => sum + (value / 255 - luma) ** 2, 0) / grey.length);
  const pixels = await sharp(frame)
    .greyscale()
    .resize(HASH_SIDE + 1, HASH_SIDE, { fit: "fill" })
    .raw()
    .toBuffer();
  let hash = 0n;
  for (let row = 0; row < HASH_SIDE; row++)
    for (let column = 0; column < HASH_SIDE; column++) {
      const at = row * (HASH_SIDE + 1) + column;
      hash = (hash << 1n) | (pixels[at] > pixels[at + 1] ? 1n : 0n);
    }
  return { luma, detail, hash };
}

function hashDistance(a: bigint, b: bigint): number {
  let bits = a ^ b;
  let count = 0;
  for (; bits; bits >>= 1n) count += Number(bits & 1n);
  return count;
}

/**
 * What the picture shows, measured on an item's grid frames: how bright it is
 * (mean and darkest frame) and, from its middle frame, a fingerprint to find
 * the same picture placed twice. Measured only; whether a dark shot is night
 * or a failed take, or a repeat a callback, is the reviewer's call.
 */
async function pictureOf(frames: Buffer[]): Promise<Picture> {
  const looks = await Promise.all(frames.map(frameLook));
  const lumas = looks.map((look) => look.luma);
  return {
    mean_luma: round(lumas.reduce((sum, luma) => sum + luma, 0) / lumas.length, 3),
    min_luma: round(Math.min(...lumas), 3),
    ...middle(looks),
  };
}

function middle(looks: Array<{ detail: number; hash: bigint }>) {
  const look = looks[Math.floor(looks.length / 2)];
  // A flat frame (a solid colour, a fade) hashes like every other flat frame, so it has no fingerprint.
  return { hash: look.detail >= QA_MIN_DETAIL ? look.hash : null };
}

/** Frames in a grid, five across, each labelled with its film time, as one JPEG. */
async function gridSheet(frames: Buffer[], labels: string[], aspect: number): Promise<Buffer> {
  const width = Math.round(aspect >= 1 ? GRID_FRAME_EDGE : GRID_FRAME_EDGE * aspect);
  const height = Math.round(width / aspect);
  const columns = Math.min(QA_GRID_COLUMNS, frames.length);
  const rows = Math.ceil(frames.length / columns);
  const gap = 4;
  const tiles = await Promise.all(
    frames.map(async (frame, index) => {
      const label = Buffer.from(
        `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="${height - 26}" width="${Math.min(width, 12 + labels[index].length * 9)}" height="26" fill="black" fill-opacity="0.65"/><text x="6" y="${height - 8}" font-family="Arial, Helvetica, sans-serif" font-size="16" fill="white">${labels[index]}</text></svg>`,
      );
      return {
        input: await sharp(frame)
          .resize(width, height, { fit: "cover" })
          .composite([{ input: label }])
          .toBuffer(),
        left: (index % columns) * (width + gap),
        top: Math.floor(index / columns) * (height + gap),
      };
    }),
  );
  return sharp({
    create: {
      width: columns * width + gap * (columns - 1),
      height: rows * height + gap * (rows - 1),
      channels: 3,
      background: { r: 0, g: 0, b: 0 },
    },
  })
    .composite(tiles)
    .jpeg({ quality: 85 })
    .toBuffer();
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
export function sourceTime(item: Pick<TimelineItem, "duration_s" | "source_s" | "edit">, offset: number): number {
  const edit = item.edit as { in_s?: number; speed?: number; freeze_s?: number };
  const moving = Math.max(0, item.duration_s - (edit.freeze_s ?? 0));
  const time = (edit.in_s ?? 0) + Math.min(offset, Math.max(0, moving - 1 / 24)) * (edit.speed ?? 1);
  return round(Math.min(time, Math.max(0, (item.source_s ?? time) - 1 / 24)));
}

/** How a cue stops: its file runs out, it fades early, or it is cut off. */
export function cueEnding(cue: Timeline["cues"][number], filmEnd: number) {
  const available = cue.file_duration_s === null ? null : cue.file_duration_s - (cue.in_s ?? 0);
  const end = cue.start_s + cue.play_s;
  const stopped_by =
    Math.abs(end - filmEnd) <= SAME_S
      ? "film_end"
      : cue.duration_s !== undefined
        ? "its_duration"
        : cue.kind === "music"
          ? "next_music"
          : null;
  const ends = available === null ? "unknown" : cue.play_s >= available - SAME_S ? "own" : cue.mix.fade_out_s > 0 ? "faded" : "cut";
  return {
    end_s: round(end),
    available_s: available === null ? null : round(available),
    ends,
    stopped_by: ends === "own" ? null : stopped_by,
    cut_off: ends === "cut",
  };
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 40)
      .replace(/^-+|-+$/g, "") || "item"
  );
}

/** A fresh folder for one bundle, named by the time it was made. */
async function bundleFolder(root: string): Promise<{ relative: string; dir: string }> {
  const now = new Date();
  const pad = (value: number, size = 2) => String(value).padStart(size, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
  const relative = `.valryn/qa/${stamp}`;
  const dir = await resolveNewProjectPath(root, relative);
  await mkdir(dir, { recursive: true });
  return { relative, dir };
}

/** The bundles in .valryn/qa/, newest first. */
async function bundleNames(root: string): Promise<string[]> {
  const dir = await resolveNewProjectPath(root, ".valryn/qa");
  return (await readdir(dir).catch(() => [] as string[]))
    .filter((name) => BUNDLE_NAME.test(name))
    .sort()
    .reverse();
}

/**
 * Encodes an earlier bundle made from this same export file already holds
 * (same path, size and modification time), by what each covers: `watch:<from>-<to>`
 * for a watch part and `clip:<from>-<length>` for an item's clip. A new bundle
 * hard-links them instead of encoding the same film again.
 */
async function earlierEncodes(
  root: string,
  exportPath: string,
  size: number,
  modifiedAt: string,
  current: string,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const name of await bundleNames(root)) {
    if (`.valryn/qa/${name}` === current) continue;
    // A bundle with no readable manifest (one cut short) offers nothing.
    const manifest = await resolveProjectPath(root, `.valryn/qa/${name}/manifest.json`)
      .then((file) => readFile(file, "utf8"))
      .then((text) => JSON.parse(text))
      .catch(() => null);
    const made = manifest?.export;
    if (!made || made.path !== exportPath || made.size_bytes !== size || made.modified_at !== modifiedAt) continue;
    const add = (key: string, relative: unknown) => {
      if (typeof relative === "string" && !found.has(key)) found.set(key, relative);
    };
    for (const part of manifest.watch?.parts ?? []) add(`watch:${part.film_start_s}-${part.film_end_s}`, part.path);
    for (const item of manifest.items ?? []) add(`clip:${item.film_start_s}-${item.duration_s}`, item.export_clip_path);
  }
  return found;
}

/** Hard-link an earlier bundle's encode to `target`; false when there is none or it cannot be linked, so the caller encodes. */
async function linkEarlier(root: string, earlier: Map<string, string>, key: string, target: string): Promise<boolean> {
  const relative = earlier.get(key);
  if (!relative) return false;
  try {
    await link(await resolveProjectPath(root, relative), target);
    return true;
  } catch {
    return false;
  }
}

/** Remove the bundles `kept` supersedes: all but the newest QA_KEEP_BUNDLES and those made in the last QA_KEEP_RECENT_MS. A folder that cannot be removed (a file open elsewhere) is left for the next bundle. */
async function pruneBundles(root: string, kept: string, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  const names = await bundleNames(root);
  for (const [index, name] of names.entries()) {
    const relative = `.valryn/qa/${name}`;
    if (relative === kept || index < QA_KEEP_BUNDLES) continue;
    const dir = await resolveProjectPath(root, relative).catch(() => null);
    const info = dir ? await stat(dir).catch(() => null) : null;
    if (!dir || !info?.isDirectory() || now - info.mtimeMs < QA_KEEP_RECENT_MS) continue;
    try {
      await rm(dir, { recursive: true });
      removed.push(relative);
    } catch {
      /* left for the next bundle */
    }
  }
  return removed;
}

/** The items a scope names: all of them, a scene's, or listed shots'. */
function scopedItems(scan: ScannedProject, timeline: Timeline, options: QaOptions): TimelineItem[] {
  if (options.scene && options.shots?.length) throw refused("Pass scene or shots, not both.");
  if (options.scene) {
    if (!scan.scenes.some((scene) => scene.data.id === options.scene))
      throw refused("No scene with that id. Pass the `id` from its scene.json.");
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
  return {
    has_speech: transcript.has_speech,
    text: transcript.text,
    segments: heardSegments(transcript),
    non_speech_notes: transcript.non_speech_notes,
  };
}

async function pool<T, R>(values: T[], size: number, work: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(values.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, values.length) }, async () => {
      while (next < values.length) {
        const index = next++;
        out[index] = await work(values[index], index);
      }
    }),
  );
  return out;
}

/** Every path a manifest names, so the bundle can say which do not exist (there should be none). */
function namedPaths(value: unknown, key = "", out: string[] = []): string[] {
  if (typeof value === "string" && /(^|_)paths?$/.test(key) && !/absolute/.test(key)) out.push(value);
  else if (Array.isArray(value)) for (const entry of value) namedPaths(entry, /(^|_)paths$/.test(key) ? key : "", out);
  else if (value && typeof value === "object") for (const [name, entry] of Object.entries(value)) namedPaths(entry, name, out);
  return out;
}

/** Film spans of at most `part_s` each, all the same length, so no part is a sliver. */
export function watchSpans(from: number, to: number, part_s: number): Array<[number, number]> {
  const count = Math.max(1, Math.ceil((to - from) / part_s - 1e-6));
  const length = (to - from) / count;
  return Array.from({ length: count }, (_, index): [number, number] => [
    round(from + index * length),
    index === count - 1 ? round(to) : round(from + (index + 1) * length),
  ]);
}

/** The watch copy of the export's stretch `from`-`to`: H.264 at no more than WATCH_EDGE on its shorter side, with the finished mix, cut into parts. */
async function writeWatch(
  root: string,
  earlier: Map<string, string>,
  file: string,
  probe: { width: number | null; height: number | null; has_audio: boolean },
  from: number,
  to: number,
  part_s: number,
  out: { relative: string; dir: string },
  offset = 0,
) {
  const dir = path.join(out.dir, "watch");
  await mkdir(dir, { recursive: true });
  const landscape = (probe.width ?? 16) >= (probe.height ?? 9);
  const shorter = Math.min(WATCH_EDGE, (landscape ? probe.height : probe.width) ?? WATCH_EDGE);
  const edge = shorter - (shorter % 2);
  const scale = landscape ? `scale=-2:${edge}` : `scale=${edge}:-2`;
  return pool(watchSpans(from, to, part_s), 2, async ([start, end], index) => {
    const name = `part-${String(index + 1).padStart(2, "0")}.mp4`;
    if (!(await linkEarlier(root, earlier, `watch:${start}-${end}`, path.join(dir, name))))
      await run(
        ffmpegPath(),
        [
          "-v",
          "error",
          "-y",
          "-ss",
          String(round(start - offset)),
          "-t",
          String(round(end - start)),
          "-i",
          file,
          "-map",
          "0:v:0",
          ...(probe.has_audio ? ["-map", "0:a:0"] : []),
          "-vf",
          scale,
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-b:v",
          `${WATCH_VIDEO_KBPS}k`,
          "-maxrate",
          `${WATCH_VIDEO_KBPS}k`,
          "-bufsize",
          `${WATCH_VIDEO_KBPS * 2}k`,
          "-pix_fmt",
          "yuv420p",
          ...(probe.has_audio ? ["-c:a", "aac", "-b:a", `${WATCH_AUDIO_KBPS}k`] : []),
          "-movflags",
          "+faststart",
          path.join(dir, name),
        ],
        { timeout: 900_000 },
      );
    return {
      path: `${out.relative}/watch/${name}`,
      film_start_s: start,
      film_end_s: end,
      film_start: filmTime(start),
      film_end: filmTime(end),
      size_bytes: (await stat(path.join(dir, name))).size,
    };
  });
}

async function qaManifest(root: string, options: QaOptions) {
  const fpsGrid = options.fps_grid ?? QA_DEFAULT_FPS_GRID;
  const scan = await scanProject(root);
  if (!scan.project) throw refused("valryn.json is missing or invalid. Run validate_project.");
  const timeline = await resolveCut(root, undefined, { language: options.language });
  const items = scopedItems(scan, timeline, options);
  const sync = syncReport(timeline, scan);
  const out = await bundleFolder(root);
  const allMedia = [
    ...scan.scenes.flatMap((scene) => [...scene.media, ...scene.shots.flatMap((shot) => shot.media)]),
    ...scan.cut,
    ...scan.overlays,
    ...scan.unassigned,
    ...scan.exports,
  ];
  const mediaAt = (relative: string) => allMedia.find((media) => media.path === relative);

  // The export, and what changed after it was made.
  const found = await exportBesideCut(root, timeline, options.export, options.scene || options.shots?.length ? items : undefined);
  const exportPath = found?.path ?? null;
  // Film time less this is the export's own time: a scene render starts where its stretch starts.
  const exportStart = found?.offset_s ?? 0;
  let exported: null | Record<string, unknown> = null;
  let exportFile: string | null = null;
  let exportMs = 0;
  if (found) {
    const { info, probe, newer, lengthOff } = found;
    exportFile = found.file;
    exportMs = info.mtimeMs;
    exported = {
      path: found.path,
      duration_s: probe.duration_s,
      width: probe.width,
      height: probe.height,
      has_audio: probe.has_audio,
      size_bytes: info.size,
      modified_at: new Date(exportMs).toISOString(),
      stale: found.stale,
      newer_than_export: newer,
      ...(found.scene_render ? { scene_render: found.scene_render } : {}),
      ...(found.scene_render && !found.scene_render.current
        ? {
            stale_reason:
              "The cut changed inside this scene render's stretch after it was made: render it again with assemble({cut: true, scenes}).",
          }
        : {}),
      ...(lengthOff
        ? {
            length_differs: `The export runs ${probe.duration_s} s; the ${found.scene_render ? "stretch" : "cut"} runs ${found.scene_render ? round(found.scene_render.film_to_s - found.scene_render.film_from_s) : timeline.total_s} s.`,
          }
        : {}),
      heard: heard(mediaAt(found.path)),
    };
  }
  const earlier = found
    ? await earlierEncodes(root, found.path, found.info.size, new Date(exportMs).toISOString(), out.relative)
    : new Map<string, string>();

  // The stretch of the film the scope covers, to watch straight through before anything else.
  let watch: null | { part_s: number; parts: Awaited<ReturnType<typeof writeWatch>> } = null;
  if (found && options.watch !== false && items.length) {
    const partS = options.watch_part_s ?? QA_DEFAULT_WATCH_PART_S;
    const start = Math.min(...items.map((item) => item.start_s));
    const end = Math.min(
      exportStart + (found.probe.duration_s ?? timeline.total_s),
      Math.max(...items.map((item) => item.start_s + item.duration_s)),
    );
    if (end > start)
      watch = { part_s: partS, parts: await writeWatch(root, earlier, found.file, found.probe, start, end, partS, out, exportStart) };
  }

  const shotsById = new Map(scan.scenes.flatMap((scene) => scene.shots.map((shot) => [shot.data.id, shot] as const)));
  const itemsDir = path.join(out.dir, "items");
  await mkdir(itemsDir, { recursive: true });

  const pictures = new Map<string, Picture>();
  const bundled = await pool(items, 3, async (item) => {
    const number = String(item.index + 1).padStart(2, "0");
    const name = `${number}-${slug(item.label)}`;
    const edit = item.edit as { in_s?: number; out_s?: number; speed?: number; freeze_s?: number; mute?: boolean; gain_db?: number };
    const shot = item.shot_id ? shotsById.get(item.shot_id) : undefined;
    const end = item.start_s + item.duration_s;
    const frameErrors: Array<{ path: string; message: string }> = [];
    // A file FFmpeg cannot read where the cut asks is this item's problem, not the bundle's: it is flagged and the rest is still written.
    const framesOf = async (relative: string, work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        frameErrors.push({ path: relative, message: error instanceof Error ? error.message : String(error) });
      }
    };
    const entry: Record<string, unknown> = {
      item_id: item.item_id,
      index: item.index,
      kind: item.kind,
      label: item.label,
      film_start_s: round(item.start_s),
      film_end_s: round(end),
      film_start: filmTime(item.start_s),
      film_end: filmTime(end),
      duration_s: round(item.duration_s),
      path: item.path,
      in_s: edit.in_s ?? (item.kind === "shot" ? 0 : null),
      out_s: edit.out_s ?? item.source_s,
      source_s: item.source_s,
      dissolve_s: item.dissolve_s,
      speed: edit.speed ?? 1,
      freeze_s: edit.freeze_s ?? 0,
      mute: edit.mute ?? false,
      gain_db: edit.gain_db ?? 0,
      sound: item.sound
        ? {
            bus: item.sound.bus,
            path: item.sound.path,
            measured_lufs: item.sound.measured_lufs,
            level_db: item.sound.level_db,
            applied_gain_db: item.sound.gain_db,
            short_by_db: item.sound.short_by_db,
          }
        : null,
      issues: timeline.issues.filter((issue) => issue.item_id === item.item_id).map((issue) => issue.message),
    };
    if (shot) {
      const current = currentTake(shot);
      const take = item.path ? mediaAt(item.path) : undefined;
      const takeFile = item.path ? await resolveProjectPath(root, item.path) : null;
      Object.assign(entry, {
        shot_path: shot.path,
        current_take_path: current?.path ?? null,
        plays_current_take: current?.path === item.path,
        pinned: !!shot.data.pinned_take,
        take_model: take?.sidecar?.model ?? null,
        shot: {
          description: shot.data.description ?? null,
          action: shot.data.action ?? null,
          video_prompt: shot.data.video_prompt ?? null,
          dialogue: shot.data.dialogue ?? [],
          soundscape: shot.data.soundscape ?? null,
          music: shot.data.music ?? null,
          avoid: shot.data.avoid ?? null,
        },
        storyboard_paths: shot.media
          .filter((media) => media.kind === "image" && media.path.startsWith(`${shot.path}/storyboards/`))
          .map((media) => media.path)
          .sort(),
        cast: [...(shot.data.cast?.characters ?? []), ...(shot.data.cast?.locations ?? []), ...(shot.data.cast?.objects ?? [])].map(
          (key) => {
            const found = findFolderAsset(scan, key);
            return found
              ? {
                  kind: found.kind,
                  name: found.entity.data.name,
                  folder_path: found.entity.path,
                  favorite_path: effectiveFavorite(found.entity)?.path ?? null,
                }
              : { name: key, missing: true };
          },
        ),
        take_audio: takeFile ? { has_audio: (await probeOf(takeFile)).has_audio, heard: heard(take) } : null,
      });
      if (takeFile)
        await framesOf(item.path!, async () => {
          const probe = await probeOf(takeFile);
          const aspect = probe.width && probe.height ? probe.width / probe.height : 16 / 9;
          const offsets = gridOffsets(item.duration_s, fpsGrid);
          const times = offsets.map((offset) => sourceTime(item, offset));
          const first = sourceTime(item, 0);
          const last = sourceTime(item, item.duration_s);
          // The grid's first frame is the in frame; the out frame, a frame later than the grid's last, is read beside the grid.
          const [frames, outFrame] = await Promise.all([
            Promise.all(times.map((time) => frameAt(takeFile, time, item.path!))),
            frameAt(takeFile, last, item.path!),
          ]);
          const inFrame = times[0] === first ? frames[0] : await frameAt(takeFile, first, item.path!);
          await writeFile(
            path.join(itemsDir, `${name}-grid.jpg`),
            await gridSheet(
              frames,
              offsets.map((offset) => filmTime(item.start_s + offset)),
              aspect,
            ),
          );
          const picture = await pictureOf(frames);
          pictures.set(item.item_id, picture);
          entry.picture = { mean_luma: picture.mean_luma, min_luma: picture.min_luma };
          await writeFile(path.join(itemsDir, `${name}-in.jpg`), await sharp(inFrame).jpeg({ quality: 90 }).toBuffer());
          await writeFile(path.join(itemsDir, `${name}-out.jpg`), await sharp(outFrame).jpeg({ quality: 90 }).toBuffer());
          Object.assign(entry, {
            grid_path: `${out.relative}/items/${name}-grid.jpg`,
            grid: offsets.map((offset, index) => ({
              film_s: round(item.start_s + offset),
              film: filmTime(item.start_s + offset),
              take_s: times[index],
            })),
            in_frame_path: `${out.relative}/items/${name}-in.jpg`,
            in_frame_take_s: first,
            out_frame_path: `${out.relative}/items/${name}-out.jpg`,
            out_frame_take_s: last,
          });
        });
    } else if (exportFile)
      await framesOf(exportPath!, async () => {
        // A title or still has no take: its grid is what the film shows there.
        const offsets = gridOffsets(item.duration_s, fpsGrid);
        const probe = await probeOf(exportFile!);
        const aspect = probe.width && probe.height ? probe.width / probe.height : 16 / 9;
        const frames = await Promise.all(offsets.map((offset) => frameAt(exportFile!, item.start_s - exportStart + offset, exportPath!)));
        await writeFile(
          path.join(itemsDir, `${name}-grid.jpg`),
          await gridSheet(
            frames,
            offsets.map((offset) => filmTime(item.start_s + offset)),
            aspect,
          ),
        );
        const picture = await pictureOf(frames);
        pictures.set(item.item_id, picture);
        entry.picture = { mean_luma: picture.mean_luma, min_luma: picture.min_luma };
        Object.assign(entry, {
          grid_path: `${out.relative}/items/${name}-grid.jpg`,
          grid_from: "export",
          grid: offsets.map((offset) => ({ film_s: round(item.start_s + offset), film: filmTime(item.start_s + offset) })),
        });
      });
    // A layer clip over a take hides what its grid shows: the export's frames at the same film times show what the film shows.
    const over = timeline.layers.flatMap((layer) =>
      layer.clips
        .filter((clip) => clip.start_s < end - SAME_S && clip.start_s + clip.play_s > item.start_s + SAME_S)
        .map((clip) => ({ clip_id: clip.id, track: layer.id, path: clip.path })),
    );
    if (over.length) entry.layers_over = over;
    if (over.length && item.path && exportFile)
      await framesOf(exportPath!, async () => {
        const offsets = gridOffsets(item.duration_s, fpsGrid);
        const probe = await probeOf(exportFile!);
        const aspect = probe.width && probe.height ? probe.width / probe.height : 16 / 9;
        const frames = await Promise.all(offsets.map((offset) => frameAt(exportFile!, item.start_s - exportStart + offset, exportPath!)));
        await writeFile(
          path.join(itemsDir, `${name}-export-grid.jpg`),
          await gridSheet(
            frames,
            offsets.map((offset) => filmTime(item.start_s + offset)),
            aspect,
          ),
        );
        entry.export_grid_path = `${out.relative}/items/${name}-export-grid.jpg`;
      });
    if (exportFile && options.clips !== false)
      await framesOf(exportPath!, async () => {
        const clip = path.join(itemsDir, `${name}-clip.mp4`);
        if (!(await linkEarlier(root, earlier, `clip:${round(item.start_s)}-${round(item.duration_s)}`, clip)))
          await run(
            ffmpegPath(),
            [
              "-v",
              "error",
              "-y",
              "-ss",
              String(round(item.start_s - exportStart)),
              "-t",
              String(item.duration_s),
              "-i",
              exportFile!,
              "-c:v",
              "libx264",
              "-preset",
              "veryfast",
              "-crf",
              "23",
              "-pix_fmt",
              "yuv420p",
              "-c:a",
              "aac",
              "-b:a",
              "192k",
              clip,
            ],
            { timeout: 120_000 },
          );
        entry.export_clip_path = `${out.relative}/items/${name}-clip.mp4`;
      });
    if (frameErrors.length) entry.frame_errors = frameErrors;
    return entry;
  });

  const placed = (entry: Record<string, unknown>) => ({
    item_id: entry.item_id as string,
    label: entry.label as string,
    film: entry.film_start as string,
  });
  // Nearly black on average: a failed or underexposed take, or a night the reviewer should confirm.
  const dark = bundled
    .filter((entry) => (pictures.get(entry.item_id as string)?.mean_luma ?? 1) < QA_DARK_LUMA)
    .map((entry) => ({ ...placed(entry), mean_luma: pictures.get(entry.item_id as string)!.mean_luma }));
  // The same file at more than one place in the cut, and different files whose middle frames look the same. Dark frames all look alike, so they are left out of the second.
  const byPath = new Map<string, Array<Record<string, unknown>>>();
  for (const entry of bundled) if (entry.path) byPath.set(entry.path as string, [...(byPath.get(entry.path as string) ?? []), entry]);
  const repeated = [...byPath]
    .filter(([, entries]) => entries.length > 1)
    .map(([file, entries]) => ({ path: file, at: entries.map(placed) }));
  const lit = bundled.filter((entry) => {
    const picture = pictures.get(entry.item_id as string);
    return picture && picture.hash !== null && picture.mean_luma >= QA_DARK_LUMA;
  });
  const similar: Array<{ a: ReturnType<typeof placed>; b: ReturnType<typeof placed>; differing_bits: number }> = [];
  for (let i = 0; i < lit.length; i++)
    for (let j = i + 1; j < lit.length; j++) {
      if (lit[i].path && lit[i].path === lit[j].path) continue;
      const bits = hashDistance(pictures.get(lit[i].item_id as string)!.hash!, pictures.get(lit[j].item_id as string)!.hash!);
      if (bits <= QA_SIMILAR_BITS) similar.push({ a: placed(lit[i]), b: placed(lit[j]), differing_bits: bits });
    }

  const cues = timeline.cues.map((cue) => ({
    cue_id: cue.id,
    kind: cue.kind,
    path: cue.path,
    note: cue.note ?? null,
    start_s: cue.start_s,
    start: filmTime(cue.start_s),
    play_s: round(cue.play_s),
    file_s: cue.file_duration_s,
    in_s: cue.in_s ?? 0,
    ...cueEnding(cue, timeline.total_s),
    fade_in_s: cue.mix.fade_in_s,
    fade_out_s: cue.mix.fade_out_s,
    measured_lufs: cue.sound.measured_lufs,
    level_db: cue.sound.level_db,
    applied_gain_db: cue.sound.gain_db,
    short_by_db: cue.sound.short_by_db,
    heard: heard(mediaAt(cue.path)),
    issues: timeline.issues.filter((issue) => issue.cue_id === cue.id).map((issue) => issue.message),
  }));

  const layers = timeline.layers.flatMap((layer) =>
    layer.clips.map((clip) => {
      const available = clip.file_duration_s === null ? null : clip.file_duration_s - (clip.in_s ?? 0);
      const asked = clip.duration_s ?? available;
      return {
        clip_id: clip.id,
        track: layer.id,
        kind: clip.kind,
        path: clip.path,
        start_s: clip.start_s,
        play_s: round(clip.play_s),
        end_s: round(clip.start_s + clip.play_s),
        file_s: clip.file_duration_s,
        has_alpha: clip.has_alpha,
        past_film_end: asked !== null && clip.start_s + asked > timeline.total_s + SAME_S,
        longer_than_file: clip.duration_s !== undefined && available !== null && clip.duration_s > available + SAME_S,
        issues: timeline.issues.filter((issue) => issue.clip_id === clip.id).map((issue) => issue.message),
      };
    }),
  );

  const slivers = layerSlivers(timeline).map((entry) => ({ ...entry, from: filmTime(entry.from_s) }));

  const renders = await compositionRenders(root);
  // A layer clip over a main-track item that is itself a motion render: two graphics on one frame.
  const motionItems = timeline.items.filter((item) => item.path && renders.some((render) => render.path === item.path));
  const layersOverMotion = layers.flatMap((clip) =>
    motionItems
      .filter((item) => clip.start_s < item.start_s + item.duration_s - SAME_S && clip.end_s > item.start_s + SAME_S)
      .map((item) => {
        const from = Math.max(clip.start_s, item.start_s);
        return {
          clip_id: clip.clip_id,
          track: clip.track,
          path: clip.path,
          item_id: item.item_id,
          item_path: item.path as string,
          from_s: round(from),
          to_s: round(Math.min(clip.end_s, item.start_s + item.duration_s)),
          from: filmTime(from),
        };
      }),
  );
  const overlaps = voiceOverlaps(timeline, heardInProject(scan)).map((entry) => ({
    ...entry,
    from: filmTime(entry.from_s),
    to: filmTime(entry.to_s),
  }));
  const silences = withoutMusic(timeline, options.music_gap_s ?? MUSIC_GAP_DEFAULT_S).map((entry) => ({
    ...entry,
    from: filmTime(entry.from_s),
    to: filmTime(entry.to_s),
  }));
  const unscored = narrationWithoutMusic(timeline).map((entry) => ({ ...entry, from: filmTime(entry.from_s), to: filmTime(entry.to_s) }));
  const reused = musicReused(timeline).map((entry) => ({ ...entry, at: entry.film_s.map(filmTime) }));
  const used = new Set([
    ...timeline.items.map((item) => item.path),
    ...timeline.layers.flatMap((layer) => layer.clips.map((clip) => clip.path)),
  ]);
  const motion = await Promise.all(
    (await compositionFolders(root)).map(async (folder) => {
      const composition = await scanComposition(root, folder);
      const sourceTimes = await Promise.all([...composition.files, ...composition.external].map((file) => mtime(root, file.path)));
      const sourceMs = Math.max(0, ...sourceTimes.map((time) => time ?? 0));
      const made = renders.filter((render) => render.composition === folder).sort((a, b) => b.modifiedMs - a.modifiedMs);
      const html = await readFile(await resolveProjectPath(root, `${folder}/index.html`), "utf8").catch(() => "");
      const width = /data-width="(\d+)"/.exec(html)?.[1];
      const height = /data-height="(\d+)"/.exec(html)?.[1];
      return {
        composition_path: folder,
        canvas: width && height ? { width: Number(width), height: Number(height) } : null,
        source_modified_at: sourceMs ? new Date(sourceMs).toISOString() : null,
        render_paths: made.map((render) => render.path),
        newest_render_path: made[0]?.path ?? null,
        in_cut: made.some((render) => used.has(render.path)),
        // By content: a render records the hash of every file it read. Save times only for an older render that recorded none, since saving an unchanged file is no edit.
        stale: !made[0] || (renderIsStale(made[0], composition) ?? sourceMs > made[0].modifiedMs),
        problems: composition.problems,
      };
    }),
  );

  const references: Record<string, unknown> = {};
  for (const file of ["script.md", "look.md"]) if ((await mtime(root, file)) !== null) references[`${file.replace(".md", "")}_path`] = file;
  const notes = (await readdir(await resolveNewProjectPath(root, "notes")).catch(() => [] as string[]))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `notes/${name}`);
  references.notes_paths = notes;

  const manifest = {
    project: { id: scan.project.id, name: scan.project.name, aspect_ratio: scan.project.aspect_ratio },
    bundle_path: out.relative,
    made_at: new Date().toISOString(),
    fps_grid: fpsGrid,
    scope: options.scene ? { scene: options.scene } : options.shots?.length ? { shots: options.shots } : "cut",
    export: exported,
    watch,
    film: {
      total_s: timeline.total_s,
      total: filmTime(timeline.total_s),
      fps: timeline.fps,
      mix: {
        lufs: timeline.mix.lufs,
        true_peak_dbtp: timeline.mix.true_peak_dbtp,
        buses: timeline.mix.buses,
        bus_targets: timeline.mix.bus_targets,
      },
    },
    references,
    items: bundled,
    cues,
    layers,
    motion,
    picture: { dark_below_luma: QA_DARK_LUMA, dark, repeated, similar },
    layers_over_motion: layersOverMotion,
    layer_slivers: slivers,
    voice_overlaps: overlaps,
    without_music: silences,
    narration_without_music: unscored,
    music_reused: reused,
    subtitles: timeline.subtitles
      ? {
          path: timeline.subtitles.path,
          burn: timeline.subtitles.burn,
          lines: timeline.subtitles.lines.length,
          issues: timeline.subtitles.issues,
        }
      : null,
    sync,
    missing_shots: timeline.missing_shots,
    cut_issues: timeline.issues,
    flags: {
      stale_export: exported ? exported.stale : null,
      no_export: !exported,
      not_current_take: bundled.filter((entry) => entry.plays_current_take === false).map((entry) => entry.item_id),
      dark_items: dark.map((entry) => entry.item_id),
      repeated_media: repeated.map((entry) => entry.path),
      similar_items: similar.map((entry) => [entry.a.item_id, entry.b.item_id]),
      frame_errors: bundled
        .filter((entry) => entry.frame_errors)
        .map((entry) => ({
          item_id: entry.item_id,
          label: entry.label,
          errors: entry.frame_errors as Array<{ path: string; message: string }>,
        })),
      cut_off_cues: cues.filter((cue) => cue.cut_off).map((cue) => cue.cue_id),
      layer_overruns: layers.filter((clip) => clip.past_film_end || clip.longer_than_file).map((clip) => clip.clip_id),
      layers_over_motion: [...new Set(layersOverMotion.map((entry) => entry.clip_id))],
      layer_slivers: [...new Set(slivers.map((entry) => entry.clip_id))],
      voice_overlaps: overlaps.map((entry) => entry.from),
      without_music: silences.map((entry) => entry.from),
      narration_without_music: unscored.map((entry) => entry.from),
      music_reused: reused.map((entry) => entry.path),
      stale_motion: motion.filter((entry) => entry.stale).map((entry) => entry.composition_path),
      motion_problems: motion.filter((entry) => entry.problems.length).map((entry) => entry.composition_path),
      cuts_off_voice: sync.cuts.map((entry) => entry.item_id),
      subtitle_sync: sync.subtitles.map((entry) => entry.index),
    },
    missing_paths: [] as string[],
  };
  const missing: string[] = [];
  for (const named of [...new Set(namedPaths(manifest))]) if ((await mtime(root, named)) === null) missing.push(named);
  manifest.missing_paths = missing;

  return { manifest, dir: out.dir };
}

/*
  Where a layer clip stops a few film frames short of what comes next, the
  picture under it shows for those frames (a gap): before a picture cut,
  before the next clip on its track, or before the film's end; or it starts a
  few frames after a cut with no clip of its track before it. Where it runs a
  few frames past a picture cut, or starts a few frames before one, it lies
  over the wrong item for those frames (a spill). Counted in film frames
  (filmFrame) as the export lays the clip: an item covers frames
  filmFrame(start) up to filmFrame(end). A longer gap or overhang is left
  alone, as one someone meant.
*/
export function layerSlivers(timeline: Pick<Timeline, "items" | "layers" | "total_s">) {
  const cuts = [...new Set([...timeline.items.map((item) => filmFrame(item.start_s)), filmFrame(timeline.total_s)])].sort((a, b) => a - b);
  // A spill needs a cut the eye sees: not a split that plays straight on, nor a dissolve.
  const seen = [...new Set(pictureCuts(timeline.items).map((cut) => filmFrame(cut.at_s)))].sort((a, b) => a - b);
  type Fix = { clip_id: string; start_s: number; duration_s: number; in_s?: 0 };
  type Clip = { id: string; path: string; kind?: "video" | "image"; in_s?: number; file_duration_s?: number | null };
  type Span = { clip: Clip; from: number; to: number };
  type Found = {
    clip_id: string;
    track: string;
    path: string;
    kind: "gap" | "spill";
    side: "start" | "end";
    frames: number;
    from_s: number;
    to_s: number;
    fix: Fix | null;
    file_too_short?: { file_s: number; needs_s: number };
  };
  const found: Array<Found & { span: Span; target: number }> = [];
  const add = (span: Span, track: string, kind: "gap" | "spill", side: "start" | "end", from: number, to: number) => {
    if (!(to - from >= 1 && to - from <= QA_SLIVER_FRAMES)) return;
    // The frame this end of the clip belongs on: the cut it misses.
    const target = side === "start" ? (kind === "gap" ? from : to) : kind === "gap" ? to : from;
    found.push({
      clip_id: span.clip.id,
      track,
      path: span.clip.path,
      kind,
      side,
      frames: to - from,
      from_s: round(from / FILM_FPS),
      to_s: round(to / FILM_FPS),
      fix: null,
      span,
      target,
    });
  };
  for (const layer of timeline.layers) {
    const spans: Span[] = layer.clips
      .map((clip) => ({ clip, from: filmFrame(clip.start_s), to: filmFrame(clip.start_s + clip.play_s) }))
      .sort((a, b) => a.from - b.from);
    for (const [index, span] of spans.entries()) {
      const next = spans.slice(index + 1).find((other) => other.from >= span.to);
      const cut = cuts.find((frame) => frame >= span.to);
      const ahead = Math.min(next?.from ?? Infinity, cut ?? Infinity);
      if (Number.isFinite(ahead)) add(span, layer.id, "gap", "end", span.to, ahead);
      // A gap after an earlier clip of the track is that clip's end; only a gap after a cut is this clip's start.
      const before = [...cuts].reverse().find((frame) => frame <= span.from);
      const covered = spans.some((other) => other !== span && other.to > (before ?? -1) && other.from < span.from);
      if (before !== undefined && !covered) add(span, layer.id, "gap", "start", before, span.from);
      const inside = seen.filter((frame) => frame > span.from && frame < span.to);
      if (inside.length) {
        add(span, layer.id, "spill", "start", span.from, inside[0]);
        add(span, layer.id, "spill", "end", inside[inside.length - 1], span.to);
      }
    }
  }
  /*
    One fix per clip, for both its ends at once: two fixes that each set
    start_s and duration_s would undo each other. Every entry of a clip
    carries the same fix. A clip plays at most its file less in_s, so where
    the new length needs more than that, the fix plays the file from its
    start (in_s 0); where the whole file is still short, there is no fix and
    file_too_short says by how much.
  */
  const fixes = new Map<Span, Pick<Found, "fix" | "file_too_short">>();
  for (const { span } of found) {
    if (fixes.has(span)) continue;
    const mine = found.filter((entry) => entry.span === span);
    const first = mine.find((entry) => entry.side === "start")?.target ?? span.from;
    const last = mine.find((entry) => entry.side === "end")?.target ?? span.to;
    // Five places: a time rounded to three (2.042 for frame 49) can land on the next frame.
    const fix: Fix = { clip_id: span.clip.id, start_s: round(first / FILM_FPS, 5), duration_s: round((last - first) / FILM_FPS, 5) };
    const file = span.clip.kind === "image" ? null : (span.clip.file_duration_s ?? null);
    const reaches = (offset: number) => file === null || filmFrame(fix.start_s + Math.min(fix.duration_s, file - offset)) >= last;
    if (reaches(span.clip.in_s ?? 0)) fixes.set(span, { fix });
    else if (reaches(0)) fixes.set(span, { fix: { ...fix, in_s: 0 } });
    else fixes.set(span, { fix: null, file_too_short: { file_s: round(file!), needs_s: round(fix.duration_s) } });
  }
  return found.map(({ span, target: _target, ...entry }) => ({ ...entry, ...fixes.get(span)! }));
}

type Manifest = Awaited<ReturnType<typeof qaManifest>>["manifest"];

/** Make a QA bundle: its frames, grids and clips, manifest.json and index.md, in a fresh folder under .valryn/qa/; then remove the bundles it supersedes. */
export async function buildQaBundle(root: string, options: QaOptions = {}) {
  const { manifest, dir } = await qaManifest(root, options);
  await writeFile(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(path.join(dir, "index.md"), indexMarkdown(manifest), "utf8");
  const removed_bundles = await pruneBundles(root, manifest.bundle_path);
  return {
    ...manifest,
    manifest_path: `${manifest.bundle_path}/manifest.json`,
    index_path: `${manifest.bundle_path}/index.md`,
    absolute_path: dir,
    disposable: true,
    removed_bundles,
  };
}

/** The manifest as Markdown, for a reviewer that reads files: links are relative to the bundle folder. */
function indexMarkdown(manifest: Manifest): string {
  const fromBundle = (relative: string) => `${"../".repeat(manifest.bundle_path.split("/").length)}${relative}`;
  const inBundle = (relative: string) => relative.slice(manifest.bundle_path.length + 1);
  const exported = manifest.export as { path: string; stale: boolean; newer_than_export: string[]; duration_s: number | null } | null;
  const lines = [
    `# QA bundle: ${manifest.project.name}`,
    "",
    `Made ${manifest.made_at}. Film ${manifest.film.total} (${manifest.film.total_s} s) at ${manifest.film.mix.lufs} LUFS. Full data: [manifest.json](manifest.json).`,
    "",
    exported
      ? `Export: [${exported.path}](${fromBundle(exported.path)})${exported.stale ? ` - **stale**: newer than it: ${exported.newer_than_export.join(", ") || "its length differs from the cut"}` : ""}`
      : "Export: **none** in exports/.",
    "",
    "References: " +
      [manifest.references.script_path, manifest.references.look_path, ...(manifest.references.notes_paths as string[])]
        .filter(Boolean)
        .map((file) => `[${file}](${fromBundle(file as string)})`)
        .join(", "),
    "",
  ];
  if (manifest.watch) {
    lines.push("## Watch first", "", "The film straight through with sound, small enough to open whole:", "");
    for (const part of manifest.watch.parts)
      lines.push(`- [${inBundle(part.path)}](${inBundle(part.path)}) ${part.film_start}-${part.film_end}`);
    lines.push("");
  }
  lines.push("## Picture", "");
  for (const item of manifest.items as Array<Record<string, any>>) {
    lines.push(`### ${item.index + 1}. ${item.label} (${item.film_start}-${item.film_end})`, "");
    if (item.path)
      lines.push(
        `- Plays [${item.path}](${fromBundle(item.path)}) from ${item.in_s ?? 0} s${item.speed !== 1 ? ` at ${item.speed}x` : ""}${item.freeze_s ? `, holds ${item.freeze_s} s` : ""}${item.dissolve_s ? `, dissolves in over ${item.dissolve_s} s` : ""}${item.plays_current_take === false ? ` - **not the current take** (${item.current_take_path}; if this take is the choice, pin_take, or update_item with take and pin, makes it current)` : ""}`,
      );
    if (item.shot?.action) lines.push(`- Action: ${item.shot.action}`);
    if (item.sound)
      lines.push(
        `- Own sound: ${item.mute ? "muted" : `${item.sound.measured_lufs ?? "unmeasured"} LUFS, ${item.sound.applied_gain_db} dB applied`}`,
      );
    if (item.grid_path)
      lines.push(
        `- Grid: [${inBundle(item.grid_path)}](${inBundle(item.grid_path)})${item.in_frame_path ? `, [in](${inBundle(item.in_frame_path)}), [out](${inBundle(item.out_frame_path)})` : ""}`,
      );
    if (item.export_grid_path)
      lines.push(
        `- Under ${item.layers_over.map((clip: { track: string }) => `layer ${clip.track}`).join(", ")}: the take grid shows the take alone; the film's frames: [${inBundle(item.export_grid_path)}](${inBundle(item.export_grid_path)})`,
      );
    if (item.export_clip_path) lines.push(`- In the film: [${inBundle(item.export_clip_path)}](${inBundle(item.export_clip_path)})`);
    for (const member of item.cast ?? [])
      if (member.favorite_path) lines.push(`- ${member.kind} ${member.name}: [sheet](${fromBundle(member.favorite_path)})`);
    for (const issue of item.issues ?? []) lines.push(`- Issue: ${issue}`);
    for (const error of item.frame_errors ?? [])
      lines.push(`- **Frames missing** from [${error.path}](${fromBundle(error.path)}): ${error.message}`);
    lines.push("");
  }
  const picture = manifest.picture;
  if (picture.dark.length || picture.repeated.length || picture.similar.length) {
    lines.push("## Picture checks", "", "Measured, not judged: a dark item may be night, a repeat a callback.", "");
    for (const entry of picture.dark)
      lines.push(`- **Nearly black**: ${entry.label} at ${entry.film} (mean luma ${entry.mean_luma}, below ${picture.dark_below_luma})`);
    for (const entry of picture.repeated)
      lines.push(
        `- **Same file twice**: [${entry.path}](${fromBundle(entry.path)}) at ${entry.at.map((at) => `${at.label} ${at.film}`).join(", ")}`,
      );
    for (const entry of picture.similar)
      lines.push(
        `- **Looks the same**: ${entry.a.label} at ${entry.a.film} and ${entry.b.label} at ${entry.b.film} (${entry.differing_bits} of 256 bits differ)`,
      );
    lines.push("");
  }
  lines.push("## Sound", "");
  for (const cue of manifest.cues)
    lines.push(
      `- ${cue.kind} [${cue.path}](${fromBundle(cue.path)}) ${cue.start}, plays ${cue.play_s} s of ${cue.available_s ?? "?"} s: ends ${cue.ends}${cue.stopped_by ? ` (${cue.stopped_by})` : ""}; ${cue.measured_lufs ?? "unmeasured"} LUFS, ${cue.applied_gain_db} dB applied`,
    );
  if (manifest.layers.length) {
    lines.push("", "## Layers", "");
    for (const clip of manifest.layers)
      lines.push(
        `- ${clip.track} [${clip.path}](${fromBundle(clip.path)}) ${filmTime(clip.start_s)}-${filmTime(clip.end_s)}${clip.past_film_end ? " - **runs past the film**" : ""}${clip.longer_than_file ? " - **longer than its file**" : ""}`,
      );
  }
  if (
    manifest.voice_overlaps.length ||
    manifest.without_music.length ||
    manifest.narration_without_music.length ||
    manifest.music_reused.length
  )
    lines.push("");
  for (const entry of manifest.voice_overlaps)
    lines.push(
      `- Two voices at once ${entry.from}-${entry.to} (${entry.overlap_s} s): ${entry.voices.map((voice) => `${voice.kind} ${voice.path}`).join(" and ")}`,
    );
  for (const entry of manifest.without_music) lines.push(`- No music ${entry.from}-${entry.to} (${entry.length_s} s)`);
  for (const entry of manifest.narration_without_music)
    lines.push(`- **Narration without music** ${entry.from}-${entry.to} (${entry.length_s} s)`);
  for (const entry of manifest.music_reused)
    lines.push(
      `- **Same music twice**: [${entry.path}](${fromBundle(entry.path)}) ${entry.file_from_s}-${entry.file_to_s} s of the file plays at ${entry.at.join(" and ")}`,
    );
  for (const entry of manifest.layer_slivers) {
    const frames = `${entry.frames} frame${entry.frames === 1 ? "" : "s"}`;
    lines.push(
      entry.kind === "gap"
        ? `- **Picture shows through** for ${frames} at ${entry.from}, ${entry.side === "end" ? "after" : "before"} layer ${entry.track} [${entry.path}](${fromBundle(entry.path)})`
        : `- **Layer spills** ${frames} ${entry.side === "end" ? "past the cut" : "before the cut"} at ${entry.side === "end" ? filmTime(entry.from_s) : filmTime(entry.to_s)}: layer ${entry.track} [${entry.path}](${fromBundle(entry.path)})`,
    );
  }
  for (const entry of manifest.layers_over_motion)
    lines.push(
      `- Layer ${entry.track} [${entry.path}](${fromBundle(entry.path)}) over the motion render [${entry.item_path}](${fromBundle(entry.item_path)}) from ${entry.from}`,
    );
  if (manifest.motion.length) {
    lines.push("", "## Motion", "");
    for (const entry of manifest.motion)
      lines.push(
        `- ${entry.composition_path}: ${entry.newest_render_path ?? "never rendered"}${entry.stale ? " - **changed since its render**" : ""}${entry.problems.length ? ` - ${entry.problems.length} problem(s)` : ""}`,
      );
  }
  lines.push(
    "",
    "## Sync",
    "",
    manifest.sync.clean ? "- Every cut under speech sits on a pause; no subtitle crosses a cut or breaks badly." : "",
  );
  for (const entry of manifest.sync.cuts) lines.push(`- Cut ${filmTime(entry.at_s)} (${entry.kinds.join(", ")}): ${entry.message}`);
  for (const entry of manifest.sync.subtitles) lines.push(`- Subtitle ${entry.index + 1} (${entry.kind}): ${entry.message}`);
  if (manifest.sync.untranscribed.length)
    lines.push(`- Not transcribed, so not checked: ${manifest.sync.untranscribed.map((entry) => entry.path).join(", ")}`);
  if (manifest.missing_paths.length) lines.push("", `Missing paths: ${manifest.missing_paths.join(", ")}`);
  return `${lines.join("\n")}\n`;
}
