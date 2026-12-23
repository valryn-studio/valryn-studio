import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { FFMPEG_TIMEOUT_MS } from "../../assemble";
import { inParallel } from "../../media/in-parallel";
import type { ItemFit } from "../format";
import { type Cue, shotCues } from "../media-helpers";
import { resolveProjectPath } from "../paths";
import { cachedPiece } from "../piece-cache";
import { currentSpeech } from "../scan";
import { FPS } from "./clock";
import { FRAME_SAMPLES, JOIN_RATE, WAV_CODEC } from "./ffmpeg";
import type { Render } from "./render";
import { drawFont } from "./subtitles";
import type { EditItem } from "./types";

/* Each item of an edit, encoded on its own. */

/**
 * One item rendered on its own: exactly `frames` frames of picture and a WAV of
 * exactly `frames * FRAME_SAMPLES` samples, so joining items never rounds.
 */
export type Segment = { file: string; audio: string; frames: number; duration: number; dissolve: number; cues: Cue[] };

/*
  A sound that starts or stops mid-waveform clicks. Every hard edge, a take's
  sound at a cut or before a freeze and a cue's ends, rises or falls over
  10 ms, too short to hear as a fade.
*/
export const EDGE_FADE_S = 0.01;

/** FFmpeg's atempo takes 0.5 to 2 in one step, so other speeds chain steps; empty at normal speed. */
export function atempo(speed: number): string {
  if (speed === 1) return "";
  const steps: number[] = [];
  let left = speed;
  while (left > 2) {
    steps.push(2);
    left /= 2;
  }
  while (left < 0.5) {
    steps.push(0.5);
    left /= 0.5;
  }
  steps.push(left);
  return steps.map((step) => `,atempo=${+step.toFixed(6)}`).join("");
}

/** A picture fitted to the frame; `lut` (a .cube in the work folder) grades it before the bars are added, so they stay black. */
export function picture(frame: { width: number; height: number }, duration: number, lut?: string, fit: ItemFit = "cover") {
  if (fit === "letterbox") {
    return (
      `setpts=PTS-STARTPTS,fps=${FPS},scale=${frame.width}:${frame.height}:force_original_aspect_ratio=decrease:flags=lanczos,` +
      (lut ? `lut3d=file=${lut}:interp=tetrahedral,` : "") +
      `pad=${frame.width}:${frame.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=${duration}`
    );
  }
  return (
    `setpts=PTS-STARTPTS,fps=${FPS},scale=${frame.width}:${frame.height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${frame.width}:${frame.height},` +
    (lut ? `lut3d=file=${lut}:interp=tetrahedral,` : "") +
    `setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=${duration}`
  );
}

/** Copy an item's compiled LUT into its folder under a plain name, so the filter needs no path escaping. */
export async function stageLut(dir: string, file: string | null | undefined): Promise<string | undefined> {
  if (!file) return undefined;
  await copyFile(file, path.join(dir, "grade.cube"));
  return "grade.cube";
}

/** Encode one item's picture and sound together, or read them from the piece cache when they were encoded the same way before. */
async function encodePiece({ codec }: Render, dir: string, frames: number, args: string[]) {
  const outputs = (file: string, audio: string) => [
    "-map",
    "[v]",
    "-frames:v",
    String(frames),
    "-an",
    ...codec,
    file,
    "-map",
    "[a]",
    "-vn",
    ...WAV_CODEC,
    audio,
  ];
  const piece = await cachedPiece(dir, args, outputs, FFMPEG_TIMEOUT_MS);
  return { file: piece.video, audio: piece.audio };
}

/** Sound padded and cut to exactly an item's frames. */
const fitSound = (frames: number) => `apad,atrim=end_sample=${frames * FRAME_SAMPLES}`;

/** A title card or a still, over silence. */
async function encodeCard(render: Render, index: number, dir: string): Promise<Segment> {
  const { root, options, plan, delivered } = render;
  const entry = plan.planned[index];
  const frames = plan.frames[index];
  const item = entry.item as Exclude<EditItem, { shot?: string }>;
  let inputs: string[];
  let visual: string;
  if ("title" in item) {
    // Text goes through files so no character needs filter escaping; each line is centred on its own.
    const unit = Math.min(delivered.width, delivered.height);
    await writeFile(path.join(dir, "title.txt"), item.title, "utf8");
    const lines = [
      `drawtext=${drawFont}:textfile=title.txt:expansion=none:fontcolor=white:fontsize=${Math.round(unit / 12)}:x=(w-tw)/2:` +
        (item.subtitle ? `y=h/2-th-${Math.round(unit / 60)}` : "y=(h-th)/2"),
    ];
    if (item.subtitle) {
      await writeFile(path.join(dir, "subtitle.txt"), item.subtitle, "utf8");
      lines.push(
        `drawtext=${drawFont}:textfile=subtitle.txt:expansion=none:fontcolor=0xCCCCCC:fontsize=${Math.round(unit / 20)}:x=(w-tw)/2:y=h/2+${Math.round(unit / 40)}`,
      );
    }
    inputs = ["-f", "lavfi", "-i", `color=c=black:s=${delivered.width}x${delivered.height}:r=${FPS}`];
    visual = `${lines.join(",")},format=yuv420p`;
  } else {
    inputs = ["-loop", "1", "-i", await resolveProjectPath(root, item.image)];
    visual = picture(delivered, entry.duration, await stageLut(dir, options.item_luts?.[index]), item.fit ?? "cover");
  }
  const { file, audio } = await encodePiece(render, dir, frames, [
    "-v",
    "error",
    "-y",
    ...inputs,
    "-f",
    "lavfi",
    "-i",
    `anullsrc=r=${JOIN_RATE}:cl=stereo`,
    "-filter_complex",
    `[0:v:0]${visual}[v];[1:a:0]${fitSound(frames)}[a]`,
  ]);
  return { file, audio, frames, duration: entry.duration, dissolve: entry.dissolve, cues: [] };
}

type PlannedTake = NonNullable<Render["plan"]["planned"][number]["take"]>;
type UpscaledTake = { file: string; trimmed: boolean };

/** A take: its trimmed picture (or its backdrop), graded and fitted, over its own sound and any speech. */
async function encodeTake(render: Render, index: number, dir: string, taken: PlannedTake, upscaled: UpscaledTake | null): Promise<Segment> {
  const { root, options, plan, delivered } = render;
  const { runsOn } = plan;
  const entry = plan.planned[index];
  const frames = plan.frames[index];
  const { shot, source, start, length, hasAudio, span, speed } = taken;
  const duration = entry.duration;
  const speech = options.speech ? currentSpeech(shot) : null;
  const inputs = upscaled
    ? upscaled.trimmed
      ? ["-i", upscaled.file]
      : ["-ss", String(start), "-t", String(span), "-i", upscaled.file]
    : ["-ss", String(start), "-t", String(span), "-i", source];
  const tempo = atempo(speed);
  // The take's sound, and speech trimmed with it, ends at span / speed, before any freeze.
  const edges = (head: boolean) =>
    (head && !runsOn(index) ? `,afade=t=in:d=${EDGE_FADE_S}` : "") +
    (runsOn(index + 1) ? "" : `,afade=t=out:st=${Math.max(0, span / speed - EDGE_FADE_S)}:d=${EDGE_FADE_S}`);
  const sound: string[] = [];
  // The take's own sound (or its clean version), raised, lowered or silenced in this cut only; speech mixed with it keeps its level.
  const item = entry.item as { gain_db?: number; mute?: boolean };
  const given = options.item_sounds?.[index] ?? null;
  const gain = given ? given.gain_db : item.gain_db;
  const level = item.mute ? ",volume=0" : gain ? `,volume=${gain}dB` : "";
  const replaced = given && given.path !== taken.take.path ? await resolveProjectPath(root, given.path) : null;
  if (replaced) {
    inputs.push("-ss", String(start), "-t", String(span), "-i", replaced);
    sound.push(
      `[1:a:0]asetpts=PTS-STARTPTS${tempo},aresample=${JOIN_RATE},aformat=channel_layouts=stereo${level}${edges(true)},apad[take]`,
    );
  } else if (hasAudio) {
    if (upscaled) {
      inputs.push("-ss", String(start), "-t", String(span), "-i", source);
      sound.push(`[1:a:0]asetpts=PTS-STARTPTS${tempo},aresample=${JOIN_RATE}${level}${edges(true)},apad[take]`);
    } else {
      sound.push(`[0:a:0]asetpts=PTS-STARTPTS${tempo},aresample=${JOIN_RATE}${level}${edges(true)},apad[take]`);
    }
  } else {
    inputs.push("-f", "lavfi", "-i", `anullsrc=r=${JOIN_RATE}:cl=stereo`);
    sound.push("[1:a:0]anull[take]");
  }
  if (speech) {
    // Speech starts on the shot's first frame, so trimming the head trims the speech with it.
    const at = inputs.filter((value) => value === "-i").length;
    inputs.push("-i", await resolveProjectPath(root, speech.path));
    sound.push(
      `[${at}:a:0]atrim=start=${start}:duration=${span},asetpts=PTS-STARTPTS${tempo},aresample=${JOIN_RATE}${edges(start > 0)},apad[speech]`,
      `[take][speech]amix=inputs=2:normalize=0,${fitSound(frames)}[a]`,
    );
  } else sound.push(`[take]${fitSound(frames)}[a]`);
  const lut = await stageLut(dir, options.item_luts?.[index]);
  // A backdrop stands in for the take's picture; its sound plays on.
  const backdrop = (entry.item as { backdrop?: { color: string } | { image: string } }).backdrop;
  let pictureInput = "0:v:0";
  if (backdrop) {
    pictureInput = `${inputs.filter((value) => value === "-i").length}:v:0`;
    if ("color" in backdrop)
      inputs.push("-f", "lavfi", "-i", `color=c=0x${backdrop.color.slice(1)}:s=${delivered.width}x${delivered.height}:r=${FPS}`);
    else inputs.push("-loop", "1", "-i", await resolveProjectPath(root, backdrop.image));
  }
  const itemFit = (entry.item as { fit?: ItemFit }).fit ?? "cover";
  const { file, audio } = await encodePiece(render, dir, frames, [
    "-v",
    "error",
    "-y",
    ...inputs,
    "-filter_complex",
    [
      `[${pictureInput}]${speed !== 1 && !backdrop ? `setpts=(PTS-STARTPTS)/${speed},` : ""}${picture(delivered, duration, lut, itemFit)}[v]`,
      ...sound,
    ].join(";"),
  ]);
  const cues =
    (options.subtitles || options.stems) && !options.subtitle_file && !options.versions?.some((version) => version.subtitle_file)
      ? (await shotCues(root, shot, length, taken.take))
          .map((cue) => ({
            ...cue,
            start: Math.max(0, (cue.start - start) / speed),
            end: Math.min(span / speed, (cue.end - start) / speed),
          }))
          .filter((cue) => cue.end > cue.start)
      : [];
  return { file, audio, frames, duration, dissolve: entry.dissolve, cues };
}

/** Upscale each ungraded take item, one at a time, before encoding and grading, so GPU work never overlaps and grade changes hit the upscale cache. */
async function upscaleTakes({ work, options, plan, indices }: Render): Promise<Map<number, UpscaledTake>> {
  const upscaledItems = new Map<number, UpscaledTake>();
  if (!options.upscale) return upscaledItems;
  for (const index of indices) {
    const entry = plan.planned[index];
    const backdrop = (entry.item as { backdrop?: unknown }).backdrop;
    if (!entry.take || backdrop) continue;
    const itemFit = (entry.item as { fit?: ItemFit }).fit ?? "cover";
    const upscaled = await options.upscale.upscaleItem({
      takePath: entry.take.take.path,
      source: entry.take.source,
      start: entry.take.start,
      span: entry.take.span,
      fps: FPS,
      work,
      fit: itemFit,
    });
    if (upscaled) upscaledItems.set(index, upscaled);
  }
  return upscaledItems;
}

/**
 * Every item of the render as its own short encode, by its index in the edit;
 * a scene render fills only its own. Each is staged in its own folder, so items
 * are encoded several at a time: one short x264 run leaves most of the
 * processor idle while it starts and ends, and a long cut has hundreds of
 * them. An item encoded the same way before is read from the piece cache, so
 * an export after a small change encodes only what changed.
 */
export async function encodeItems(render: Render): Promise<Segment[]> {
  const { work, plan, indices, encodes } = render;
  const upscaled = await upscaleTakes(render);
  const segments: Segment[] = [];
  await inParallel(indices, encodes, async (index) => {
    const dir = path.join(work, `item-${index}`);
    await mkdir(dir);
    const { take } = plan.planned[index];
    segments[index] = take ? await encodeTake(render, index, dir, take, upscaled.get(index) ?? null) : await encodeCard(render, index, dir);
  });
  return segments;
}
