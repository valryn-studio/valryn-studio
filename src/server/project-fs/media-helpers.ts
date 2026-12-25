import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { resolveVideoDimensions } from "../../media/dims";
import { BREEZE_TTS_MODEL, DRAMA3_TTS_MODEL } from "../../providers/fixtures";
import { assembleVideo } from "../media/assemble-video";
import { probeAudioAsync, probeVideoAsync } from "../media/probe";
import { inParallel } from "../media/in-parallel";
import { cachedProbe } from "../media/probe-cache";
import type { ShotFile, SidecarFile } from "./format";
import { createJsonSync } from "./atomic-write";
import { heardSegments, type Transcript } from "../media/transcript";
import { resolveNewProjectPath, resolveProjectPath } from "./paths";
import { fileSafe, writeUnderFreeName } from "./export-name";
import { nextExportPath } from "./export-name";
import { currentSpeech, currentTake, scanProject, type ScannedEntity } from "./scan";
import { notFound, refused } from "../errors";
import { ffmpegPath, ffprobePath } from "../media/ffmpeg";

const execFileAsync = promisify(execFile);

export interface ProbeMediaResult {
  duration_s: number;
  width?: number;
  height?: number;
  fps?: number;
  has_audio: boolean;
}

export async function probeProjectMedia(root: string, relativePath: string): Promise<ProbeMediaResult> {
  // A missing file is not found, rather than a probe of nothing that reads as a failure.
  const missing = () =>
    Object.assign(
      new Error(
        `${relativePath} is not in the project folder. list_media shows what is there; a job's output_path names the file it wrote.`,
      ),
      { status: 404 },
    );
  const absPath = await resolveProjectPath(root, relativePath).catch((error) => {
    throw (error as NodeJS.ErrnoException).code === "ENOENT" ? missing() : error;
  });
  const ext = path.extname(absPath).toLowerCase();
  if (!existsSync(absPath)) throw missing();
  if ([".mp4", ".mov", ".webm"].includes(ext)) {
    const probe = await probeVideoAsync(absPath);
    return {
      duration_s: probe.duration_s || 0,
      width: probe.width ?? undefined,
      height: probe.height ?? undefined,
      fps: probe.fps ?? undefined,
      has_audio: probe.has_audio,
    };
  }
  if ([".mp3", ".wav", ".m4a", ".flac", ".ogg"].includes(ext)) {
    const probe = await probeAudioAsync(absPath);
    return {
      duration_s: probe.duration_s || 0,
      has_audio: true,
    };
  }
  throw Object.assign(
    new Error(
      `probe_media reads video (.mp4, .mov, .webm) and audio (.mp3, .wav, .m4a, .flac, .ogg), not ${ext || "a file without an extension"}: ${relativePath}`,
    ),
    { status: 400 },
  );
}

/**
 * How long a video's picture runs. The container's length is the longest
 * stream, and a film whose sound runs past its last frame would send a frame
 * request into nothing; null when the file records no video length.
 */
async function pictureLength(absVideo: string): Promise<number | null> {
  const { stdout } = await execFileAsync(
    ffprobePath(),
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration:format=duration", "-of", "json", absVideo],
    { timeout: 30_000 },
  );
  const probe = JSON.parse(stdout) as { streams?: Array<{ duration?: string }>; format?: { duration?: string } };
  const seconds = Number(probe.streams?.[0]?.duration ?? probe.format?.duration);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** A frame time inside the picture, or an error that says where the picture ends. */
function frameTime(requested: number, length: number | null): number {
  const time = Math.max(0, requested);
  if (length !== null && time >= length) throw refused(`timestamp_s ${requested} is past the picture's end at ${length.toFixed(2)} s.`);
  return time;
}

export async function extractProjectFrame(
  root: string,
  options: {
    video_path: string;
    timestamp_s: number;
    target_folder?: string;
    filename?: string;
  },
): Promise<{ path: string; sidecar_path: string }> {
  const absVideo = await resolveProjectPath(root, options.video_path);
  const targetFolder = options.target_folder || "unassigned/images";
  const absTargetDir = await resolveNewProjectPath(root, targetFolder);
  await mkdir(absTargetDir, { recursive: true });

  const tempName = `.valryn-frame-${randomUUID()}.png`;
  const absTemp = path.join(absTargetDir, tempName);

  const isWebm = absVideo.toLowerCase().endsWith(".webm");
  const decoderArgs = isWebm ? ["-vcodec", "libvpx-vp9"] : [];
  const time = frameTime(options.timestamp_s, await pictureLength(absVideo));

  // The temporary frame goes whatever happens: a failed or timed-out FFmpeg run, or a failed link.
  let absOut: string;
  let absSidecar: string;
  let targetRel: string;
  let sidecarRel: string;
  try {
    await execFileAsync(
      ffmpegPath(),
      ["-y", "-ss", String(time), ...decoderArgs, "-i", absVideo, "-frames:v", "1", "-update", "1", absTemp],
      { timeout: 30_000 },
    );

    if (!(await stat(absTemp).catch(() => null))?.size) {
      throw new Error("Failed to extract video frame.");
    }

    const baseName = options.filename?.replace(/\.png$/i, "") || `frame-${Math.round(time * 1000)}ms`;
    let outName = `${baseName}.png`;
    let sidecarName = `${baseName}.json`;
    targetRel = `${targetFolder}/${outName}`;
    sidecarRel = `${targetFolder}/${sidecarName}`;

    absOut = await resolveNewProjectPath(root, targetRel);
    absSidecar = await resolveNewProjectPath(root, sidecarRel);

    let counter = 1;
    while (await stat(absOut).catch(() => null)) {
      outName = `${baseName}-${counter}.png`;
      sidecarName = `${baseName}-${counter}.json`;
      targetRel = `${targetFolder}/${outName}`;
      sidecarRel = `${targetFolder}/${sidecarName}`;
      absOut = await resolveNewProjectPath(root, targetRel);
      absSidecar = await resolveNewProjectPath(root, sidecarRel);
      counter++;
    }

    await link(absTemp, absOut);
  } finally {
    await unlink(absTemp).catch(() => {});
  }

  const sidecar: SidecarFile = {
    id: randomUUID(),
    kind: "image",
    role: "extract",
    origin: "valryn",
    created_at: new Date().toISOString(),
    prompt: `Frame extracted from ${options.video_path} at ${time}s`,
    references: [],
  };
  createJsonSync(absSidecar, sidecar);

  return { path: targetRel, sidecar_path: sidecarRel };
}

/** How extract_audio's prompt starts: a note on where the sound came from, not words it says. */
const EXTRACTED_FROM = "Audio extracted from ";

/** What each engine reads in its prompt as a direction and does not say (guide/prompting.md); other engines say all of it. */
const DIRECTIONS: Record<string, RegExp> = {
  [DRAMA3_TTS_MODEL]: /\[[^[\]\n]*\]|<\/?[a-z][^<>\n]*>/gi,
  [BREEZE_TTS_MODEL]: /\((?:laugh|sigh|cough|clears throat)\)|\[(?:笑|咳嗽|清嗓子|叹气)\]/gi,
};

/**
 * The words a speech file was made to say: its prompt without the voice
 * directions its engine acts on. Null for other audio, a track extract_audio
 * took from a video included, and for a prompt that is directions alone.
 */
export function writtenWords(
  sidecar: { role?: string | null; prompt?: string | null; model?: string | null } | null | undefined,
): string | null {
  const text = sidecar?.role === "speech" ? sidecar.prompt?.trim() : undefined;
  if (!text || text.startsWith(EXTRACTED_FROM)) return null;
  const directions = DIRECTIONS[sidecar?.model ?? ""];
  if (!directions || text.search(directions) < 0) return text;
  const said = text
    // A word tag closes up around its word, and Chinese has no spaces to leave between words.
    .replace(directions, (direction, at: number) =>
      direction.startsWith("<") || /\p{Script=Han}/u.test(`${text[at - 1] ?? ""}${text[at + direction.length] ?? ""}`) ? "" : " ",
    )
    .replace(/[^\S\n]+/g, " ")
    .replace(/ (?=[,.;:!?，。；：！？、\n])|(?<=\n) /g, "")
    .trim();
  return /[\p{L}\p{N}]/u.test(said) ? said : null;
}

export async function extractProjectAudio(
  root: string,
  options: {
    video_path: string;
    target_path?: string;
  },
): Promise<{ path: string; sidecar_path: string }> {
  const absVideo = await resolveProjectPath(root, options.video_path);
  const ext = path.extname(absVideo);
  const base = path.basename(absVideo, ext);

  let targetRel: string;
  if (options.target_path) {
    targetRel = options.target_path;
  } else {
    const dir = path.dirname(options.video_path).replace(/\\/g, "/");
    if (dir.endsWith("/takes")) {
      const parentDir = path.dirname(dir);
      targetRel = `${parentDir}/audio/${base}.mp3`;
    } else {
      targetRel = `${dir}/${base}-audio.mp3`;
    }
  }

  const absOut = await resolveNewProjectPath(root, targetRel);
  const sidecarRel = targetRel.replace(/\.mp3$/i, ".json");
  const absSidecar = await resolveNewProjectPath(root, sidecarRel);

  await mkdir(path.dirname(absOut), { recursive: true });

  const absTemp = path.join(path.dirname(absOut), `.valryn-audio-${randomUUID()}.mp3`);

  try {
    await execFileAsync(ffmpegPath(), ["-y", "-i", absVideo, "-vn", "-acodec", "libmp3lame", "-q:a", "2", absTemp], { timeout: 60_000 });

    if (!(await stat(absTemp).catch(() => null))?.size) {
      throw new Error("Audio extraction produced an empty file.");
    }

    await link(absTemp, absOut);
  } finally {
    await unlink(absTemp).catch(() => {});
  }

  const sidecar: SidecarFile = {
    id: randomUUID(),
    kind: "audio",
    role: "speech",
    origin: "valryn",
    created_at: new Date().toISOString(),
    prompt: `${EXTRACTED_FROM}${options.video_path}`,
    references: [],
  };
  createJsonSync(absSidecar, sidecar);

  return { path: targetRel, sidecar_path: sidecarRel };
}

/** Long edge of a default contact sheet: what agents' image readers take without downscaling. */
export const CONTACT_SHEET_EDGE = 1568;
/** Hard cap on either side of any returned image; clients reject images past 8000 px and slow down well before. */
export const CONTACT_SHEET_MAX_EDGE = 4096;
const CONTACT_SHEET_GAP = 4;

/** Columns that make the grid closest to square, so the client's downscale costs the least detail. */
export function sheetColumns(count: number, frameAspect: number): number {
  let best = 1;
  let bestScore = Infinity;
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const score = Math.abs(Math.log((columns * frameAspect) / rows));
    if (score < bestScore - 1e-9) {
      best = columns;
      bestScore = score;
    }
  }
  return best;
}

/** Frames per take on a scene sheet: early, middle and late in the take. */
const SCENE_SHEET_TAKE_POINTS = [0.15, 0.5, 0.92];

/**
 * One look at a whole scene: every storyboard of its shots, or three frames of
 * each shot's current take, in story order. `cells` says which file each grid
 * cell shows, left to right, top to bottom, since the image carries no labels.
 */
export async function generateSceneSheet(
  root: string,
  options: {
    scene_id: string;
    kind: "storyboards" | "takes";
  },
): Promise<{
  mime_type: "image/jpeg";
  data: string;
  width: number;
  height: number;
  columns: number;
  cells: Array<{ shot: string; path: string; timestamp_s?: number }>;
}> {
  const scan = await scanProject(root);
  const scene = scan.scenes.find((entry) => entry.data.id === options.scene_id);
  if (!scene) throw notFound("Scene not found in this project. Pass the `id` from its scene.json.");
  const cells: Array<{ shot: string; path: string; timestamp_s?: number }> = [];
  for (const shot of scene.shots) {
    const folder = path.posix.basename(shot.path);
    if (options.kind === "storyboards") {
      for (const media of shot.media
        .filter((item) => item.kind === "image" && item.path.startsWith(`${shot.path}/storyboards/`))
        .sort((a, b) => a.path.localeCompare(b.path)))
        cells.push({ shot: folder, path: media.path });
    } else {
      const take = currentTake(shot);
      if (!take) continue;
      const duration = (await videoProbe(await resolveProjectPath(root, take.path))).duration_s || 1;
      for (const point of SCENE_SHEET_TAKE_POINTS)
        cells.push({ shot: folder, path: take.path, timestamp_s: Math.round(duration * point * 1000) / 1000 });
    }
  }
  if (!cells.length) throw refused(`This scene has no ${options.kind === "takes" ? "takes" : "storyboards"} yet.`);
  return tileSheet(root, cells, options.kind === "takes");
}

/**
 * Several videos side by side: early, middle and late frames of each, up to
 * three videos to a row, in the order given. `cells` names the file in each grid cell.
 */
export async function generateVideosSheet(root: string, videos: string[]): Promise<Awaited<ReturnType<typeof tileSheet>>> {
  const scan = await scanProject(root);
  const shots = scan.scenes.flatMap((scene) => scene.shots);
  const cells: Array<{ shot: string; path: string; timestamp_s?: number }> = [];
  for (const video of videos) {
    let absolute: string;
    try {
      absolute = await resolveProjectPath(root, video);
      await stat(absolute);
    } catch {
      throw refused(`${video} is not a file in this project.`);
    }
    const probe = await videoProbe(absolute);
    if (!probe.width || !probe.duration_s) throw refused(`${video} is not a video.`);
    const shot = shots.find((entry) => video.startsWith(`${entry.path}/`));
    for (const point of SCENE_SHEET_TAKE_POINTS)
      cells.push({
        shot: shot ? path.posix.basename(shot.path) : "",
        path: video,
        timestamp_s: Math.round(probe.duration_s * point * 1000) / 1000,
      });
  }
  return tileSheet(root, cells, true);
}

/** Stills side by side, one cell each in the most square grid: storyboards or sheets from anywhere in the project, in the order given. */
export async function generateImagesSheet(root: string, images: string[]): Promise<Awaited<ReturnType<typeof tileSheet>>> {
  const scan = await scanProject(root);
  const shots = scan.scenes.flatMap((scene) => scene.shots);
  const cells: Array<{ shot: string; path: string }> = [];
  for (const image of images) {
    let absolute: string;
    try {
      absolute = await resolveProjectPath(root, image);
      await stat(absolute);
    } catch {
      throw refused(`${image} is not a file in this project.`);
    }
    const meta = await sharp(absolute)
      .metadata()
      .catch(() => null);
    if (!meta?.width || !meta.height) throw refused(`${image} is not a still image.`);
    const shot = shots.find((entry) => image.startsWith(`${entry.path}/`));
    cells.push({ shot: shot ? path.posix.basename(shot.path) : "", path: image });
  }
  return tileSheet(root, cells, false);
}

/** A video's probe, once per file version (the probe cache): a sheet of a scene reads every current take. */
const videoProbe = (absolute: string) => cachedProbe("video", absolute, probeVideoAsync, (answer) => !!answer.duration_s);

/** Frames a contact sheet reads from its videos at once: FFmpeg seeks are short and mostly wait on the disk. */
const SHEET_FRAMES_AT_ONCE = 6;

/** Cells as one JPEG grid: stills as they are, video cells as the frame at their time; `rowsOfThree` keeps each video's three frames together on a row. */
async function tileSheet(
  root: string,
  cells: Array<{ shot: string; path: string; timestamp_s?: number }>,
  rowsOfThree: boolean,
): Promise<{
  mime_type: "image/jpeg";
  data: string;
  width: number;
  height: number;
  columns: number;
  cells: Array<{ shot: string; path: string; timestamp_s?: number }>;
}> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "valryn-scene-sheet-"));
  try {
    // Frames are read SHEET_FRAMES_AT_ONCE at a time, in the cells' order.
    const buffers = await inParallel(cells, SHEET_FRAMES_AT_ONCE, async (cell) => {
      const absolute = await resolveProjectPath(root, cell.path);
      if (cell.timestamp_s === undefined) return readFile(absolute);
      const frame = path.join(tempDir, `${randomUUID()}.png`);
      await execFileAsync(ffmpegPath(), ["-y", "-ss", String(cell.timestamp_s), "-i", absolute, "-frames:v", "1", "-update", "1", frame], {
        timeout: 15_000,
      });
      return readFile(frame);
    });
    const meta = await sharp(buffers[0]).metadata();
    const aspect = meta.width && meta.height ? meta.width / meta.height : 16 / 9;
    // Takes keep their three frames on one row; storyboards fill the most square grid.
    const columns = rowsOfThree
      ? SCENE_SHEET_TAKE_POINTS.length * Math.min(3, cells.length / SCENE_SHEET_TAKE_POINTS.length)
      : sheetColumns(cells.length, aspect);
    const rows = Math.ceil(cells.length / columns);
    const frameWidth = Math.max(
      80,
      Math.floor(
        Math.min(
          (CONTACT_SHEET_MAX_EDGE - CONTACT_SHEET_GAP * (columns - 1)) / columns,
          ((CONTACT_SHEET_MAX_EDGE - CONTACT_SHEET_GAP * (rows - 1)) / rows) * aspect,
          (CONTACT_SHEET_EDGE * 1.5) / columns,
        ),
      ),
    );
    const frameHeight = Math.max(1, Math.round(frameWidth / aspect));
    const composites = await Promise.all(
      buffers.map(async (buffer, index) => ({
        input: await sharp(buffer).resize(frameWidth, frameHeight, { fit: "cover" }).toBuffer(),
        left: (index % columns) * (frameWidth + CONTACT_SHEET_GAP),
        top: Math.floor(index / columns) * (frameHeight + CONTACT_SHEET_GAP),
      })),
    );
    const width = columns * frameWidth + CONTACT_SHEET_GAP * (columns - 1);
    const height = rows * frameHeight + CONTACT_SHEET_GAP * (rows - 1);
    const data = await sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } } })
      .composite(composites)
      .jpeg({ quality: 85 })
      .toBuffer();
    return { mime_type: "image/jpeg", data: data.toString("base64"), width, height, columns, cells };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export async function generateContactSheet(
  root: string,
  options: {
    video_path: string;
    frame_count?: number;
    frame_width?: number;
    timestamp_s?: number;
    /** Frames at these times, in this order, instead of evenly spaced ones. */
    timestamps_s?: number[];
  },
): Promise<{
  mime_type: "image/jpeg";
  data: string;
  width: number;
  height: number;
  frame_width: number;
  frame_height: number;
  columns: number;
  timestamps_s: number[];
}> {
  const absVideo = await resolveProjectPath(root, options.video_path);
  const length = await pictureLength(absVideo);
  const duration = length ?? 5;
  const timestamps: number[] = [];
  if (options.timestamps_s?.length) {
    for (const time of options.timestamps_s) timestamps.push(frameTime(time, length));
  } else {
    const count = options.timestamp_s !== undefined ? 1 : Math.max(2, Math.min(8, Math.round(options.frame_count || 4)));
    for (let i = 0; i < count; i++) {
      timestamps.push(
        options.timestamp_s !== undefined ? frameTime(options.timestamp_s, length) : (i / (count - 1)) * Math.max(0.1, duration - 0.1),
      );
    }
  }
  const count = timestamps.length;

  // Frames are extracted outside the project, so a failed look leaves nothing in it.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "valryn-sheet-"));
  try {
    const frameBuffers = await inParallel(timestamps, SHEET_FRAMES_AT_ONCE, async (time) => {
      const tempFrame = path.join(tempDir, `${randomUUID()}.png`);
      const isWebm = absVideo.toLowerCase().endsWith(".webm");
      const decoderArgs = isWebm ? ["-vcodec", "libvpx-vp9"] : [];
      await execFileAsync(
        ffmpegPath(),
        ["-y", "-ss", String(time), ...decoderArgs, "-i", absVideo, "-frames:v", "1", "-update", "1", tempFrame],
        { timeout: 15_000 },
      );
      return readFile(tempFrame);
    });

    const meta = await sharp(frameBuffers[0]).metadata();
    const aspect = meta.width && meta.height ? meta.width / meta.height : 16 / 9;
    const columns = sheetColumns(count, aspect);
    const rows = Math.ceil(count / columns);
    // Widest frame that keeps both sides of the sheet within the cap.
    const fits = (edge: number) =>
      Math.floor(Math.min((edge - CONTACT_SHEET_GAP * (columns - 1)) / columns, ((edge - CONTACT_SHEET_GAP * (rows - 1)) / rows) * aspect));
    const requested = options.frame_width ?? (count === 1 ? meta.width || 1920 : fits(CONTACT_SHEET_EDGE));
    const frameWidth = Math.max(160, Math.min(Math.round(requested), fits(CONTACT_SHEET_MAX_EDGE)));
    const frameHeight = Math.max(1, Math.round(frameWidth / aspect));

    const composites = await Promise.all(
      frameBuffers.map(async (buf, idx) => ({
        input: await sharp(buf).resize(frameWidth, frameHeight, { fit: "cover" }).toBuffer(),
        left: (idx % columns) * (frameWidth + CONTACT_SHEET_GAP),
        top: Math.floor(idx / columns) * (frameHeight + CONTACT_SHEET_GAP),
      })),
    );
    const width = columns * frameWidth + CONTACT_SHEET_GAP * (columns - 1);
    const height = rows * frameHeight + CONTACT_SHEET_GAP * (rows - 1);

    const sheetBuffer = await sharp({
      create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .composite(composites)
      .jpeg({ quality: 85 })
      .toBuffer();

    return {
      mime_type: "image/jpeg",
      data: sheetBuffer.toString("base64"),
      width,
      height,
      frame_width: frameWidth,
      frame_height: frameHeight,
      columns,
      timestamps_s: timestamps.map((time) => Math.round(time * 1000) / 1000),
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export function srtTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

export interface Cue {
  start: number;
  end: number;
  text: string;
}

/**
 * A shot's dialogue as cues from the start of a take `length` seconds long.
 * When the take has been transcribed and speech was heard in it, the lines are
 * timed from what was heard (`measured`): a line to each heard segment when
 * they number the same, else the lines share the stretch from the first word
 * heard to the last by length. Otherwise they are placed by rule: a one-line
 * shot with current speech shows the line for the speech's length, from the
 * take's start; several lines share the take in proportion to their length.
 */
export async function shotCues(
  root: string,
  shot: ScannedEntity<ShotFile>,
  length: number,
  take?: { sidecar: SidecarFile | null },
): Promise<Array<Cue & { measured: boolean }>> {
  const lines = (shot.data.dialogue ?? []).filter((line) => line.text.trim());
  const heard = heardSegments((take?.sidecar as { transcript?: Transcript } | null | undefined)?.transcript);
  if (lines.length && heard.length) {
    if (heard.length === lines.length)
      return lines.map((line, index) => ({ start: heard[index].start_s, end: heard[index].end_s, text: line.text.trim(), measured: true }));
    const from = heard[0].start_s,
      to = heard[heard.length - 1].end_s;
    const total = lines.reduce((sum, line) => sum + line.text.length, 0);
    let at = from;
    return lines.map((line) => {
      const span = ((to - from) * line.text.length) / total;
      const cue = { start: at, end: at + span, text: line.text.trim(), measured: true };
      at += span;
      return cue;
    });
  }
  const speech = lines.length === 1 ? currentSpeech(shot) : undefined;
  const spoken = speech ? (await probeAudioAsync(await resolveProjectPath(root, speech.path))).duration_s : null;
  const total = lines.reduce((sum, line) => sum + line.text.length, 0);
  const cues: Array<Cue & { measured: boolean }> = [];
  let at = 0;
  for (const line of lines) {
    const span = spoken ? Math.min(spoken, length) : (length * line.text.length) / total;
    cues.push({ start: at, end: at + span, text: line.text.trim(), measured: false });
    at += span;
  }
  return cues;
}

/**
 * The cues of an SRT file, in file order. Accepts what editors write: a BOM,
 * CRLF, `,` or `.` before the milliseconds, missing index lines, and
 * position hints after the end time. A block whose times do not read is an error.
 */
export function parseSrt(text: string): Cue[] {
  const time = (value: string) => {
    const match = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/.exec(value.trim());
    if (!match) return null;
    return Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4].padEnd(3, "0")) / 1000;
  };
  const cues: Cue[] = [];
  const blocks = text
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.trim().split("\n");
    if (!lines[0]) continue;
    const at = lines.findIndex((line) => line.includes("-->"));
    if (at < 0 || at > 1) throw refused(`Subtitle block ${cues.length + 1} has no "start --> end" line.`);
    const [startText, rest] = lines[at].split("-->");
    const start = time(startText);
    const end = time(rest.trim().split(/\s+/)[0] ?? "");
    if (start === null || end === null)
      throw refused(`Subtitle block ${cues.length + 1}: "${lines[at].trim()}" is not hh:mm:ss,mmm --> hh:mm:ss,mmm.`);
    if (!(end > start)) throw refused(`Subtitle block ${cues.length + 1} ends before it starts.`);
    const words = lines
      .slice(at + 1)
      .join("\n")
      .trim();
    if (words) cues.push({ start, end, text: words });
  }
  return cues;
}

export function srtText(cues: Cue[]): string {
  return cues.map((cue, index) => `${index + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.text}\n`).join("\n");
}

/**
 * Subtitles from shot.json dialogue on the same timeline assemble builds: current
 * takes in story order. A one-line shot with current speech shows the line for the
 * speech's length; several lines share the take in proportion to their length.
 * The cues are placed by these rules, not measured from the speech in the take.
 */
export async function exportProjectSrt(root: string, options: { allow_partial?: boolean; scene_id?: string } = {}) {
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project folder.");
  const scene = options.scene_id ? scan.scenes.find((entry) => entry.data.id === options.scene_id) : undefined;
  if (options.scene_id && !scene) throw notFound("Scene not found in this project.");

  const missingShots: Array<{ scene_name: string; shot_name: string; shot_id: string }> = [];
  const cues: Cue[] = [];
  let clock = 0;
  let measuredCount = 0;
  for (const entry of scan.scenes) {
    if (scene && entry !== scene) continue;
    for (const shot of entry.shots) {
      const take = currentTake(shot);
      if (!take) {
        missingShots.push({
          scene_name: entry.data.name,
          shot_name: shot.data.description || path.basename(shot.path),
          shot_id: shot.data.id,
        });
        continue;
      }
      const length = (await probeVideoAsync(await resolveProjectPath(root, take.path))).duration_s || shot.data.duration_s;
      for (const { measured, ...cue } of await shotCues(root, shot, length, take)) {
        cues.push({ ...cue, start: cue.start + clock, end: cue.end + clock });
        if (measured) measuredCount++;
      }
      clock += length;
    }
  }
  if (missingShots.length && !options.allow_partial) return { exported: false, missing_shots: missingShots };
  if (!cues.length) throw refused("No dialogue on shots with takes.");

  const base = [fileSafe(scan.project.name), "subtitles", ...(scene ? [path.basename(scene.path)] : [])].join("-");
  const relative = await writeUnderFreeName(root, "exports", base, "srt", srtText(cues));
  return {
    exported: true,
    path: relative,
    cues: cues.length,
    measured_cues: measuredCount,
    duration_s: Math.round(clock * 1000) / 1000,
    missing_shots: missingShots,
    timing:
      "Cues follow each shot's current take. A transcribed take times its lines from what was heard in it (measured_cues); otherwise a one-line shot uses its current speech length from the take's start, and several lines split the take by text length.",
  };
}

export async function assembleProjectFilm(
  root: string,
  options: {
    allow_partial?: boolean;
    output_filename?: string;
    scene_id?: string;
  },
): Promise<{
  assembled: boolean;
  path?: string;
  sidecar_path?: string;
  duration_s?: number;
  shot_count?: number;
  missing_shots?: Array<{ scene_name: string; shot_name: string; shot_id: string }>;
  audio_policy?: string;
}> {
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project folder.");

  if (options.scene_id && !scan.scenes.some((scene) => scene.data.id === options.scene_id)) {
    throw notFound("Scene not found in this project.");
  }

  const missingShots: Array<{ scene_name: string; shot_name: string; shot_id: string }> = [];
  const clips: string[] = [];

  for (const scene of scan.scenes) {
    if (options.scene_id && scene.data.id !== options.scene_id) continue;
    for (const shot of scene.shots) {
      const take = currentTake(shot);
      if (!take) {
        missingShots.push({
          scene_name: scene.data.name,
          shot_name: shot.data.description || path.basename(shot.path),
          shot_id: shot.data.id,
        });
      } else {
        const absTake = await resolveProjectPath(root, take.path);
        clips.push(absTake);
      }
    }
  }

  if (missingShots.length > 0 && !options.allow_partial) {
    return {
      assembled: false,
      missing_shots: missingShots,
    };
  }

  if (clips.length === 0) {
    throw refused("No takes available to assemble.");
  }

  const exportsDir = await resolveNewProjectPath(root, "exports");
  await mkdir(exportsDir, { recursive: true });

  // A scene export names its scene folder, so it is never mistaken for the whole film.
  const scene = options.scene_id ? scan.scenes.find((entry) => entry.data.id === options.scene_id) : undefined;
  const filename = options.output_filename ?? path.posix.basename(await nextExportPath(root, scan.project!.name, "mp4", scene?.path));

  const outRel = `exports/${filename}`;
  const sidecarRel = `exports/${filename.replace(/\.mp4$/i, ".json")}`;
  const absOut = await resolveNewProjectPath(root, outRel);
  const absSidecar = await resolveNewProjectPath(root, sidecarRel);

  const dims = resolveVideoDimensions(scan.project.aspect_ratio, scan.project.video_quality);
  await assembleVideo(clips, absOut, dims);

  const probe = await probeVideoAsync(absOut);

  const sidecar: SidecarFile = {
    id: randomUUID(),
    kind: "video",
    role: "export",
    origin: "valryn",
    created_at: new Date().toISOString(),
    prompt: scene ? `Assembled scene "${scene.data.name}" from ${clips.length} takes` : `Assembled film from ${clips.length} takes`,
    ...(scene ? { settings: { scene_id: scene.data.id } } : {}),
    duration_s: probe.duration_s || 0,
    resolution: `${probe.width || dims.width}x${probe.height || dims.height}`,
  };

  createJsonSync(absSidecar, sidecar);

  return {
    assembled: true,
    path: outRel,
    sidecar_path: sidecarRel,
    duration_s: probe.duration_s || 0,
    shot_count: clips.length,
    missing_shots: missingShots,
    audio_policy: "Preserves take audio; speech is not mixed separately. Use preview_scene to hear speech.",
  };
}
