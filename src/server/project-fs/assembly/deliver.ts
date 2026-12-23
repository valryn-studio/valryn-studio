import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { FFMPEG_TIMEOUT_MS } from "../../assemble";
import { ffmpegPath } from "../../media/ffmpeg";
import { busLoudness, type BusLoudness, type Loudness, measureNow, momentaryLoudness, TRUE_PEAK_CEILING_DBTP } from "../../media/loudness";
import { probeVideoAsync } from "../../media/probe";
import { createJsonSync, createTextSync } from "../atomic-write";
import { nextExportPath } from "../export-name";
import type { SidecarFile } from "../format";
import { type Cue, srtText } from "../media-helpers";
import { resolveNewProjectPath } from "../paths";
import { heldSound, MIX_RATE, run } from "./ffmpeg";
import type { Segment } from "./items";
import type { VersionMix } from "./mix";
import { checkLength, type Render } from "./render";
import type { windowKeys } from "./scene-window";
import { languageName, mp4Language, subtitleStyle } from "./subtitles";
import type { FilmVersion, OverlayClip } from "./types";

/* The finished picture and its sound as files in exports/, each with its sidecar and subtitles. */

/** The picture every file of an export shares, and what was done to it. */
export interface FinishedPicture {
  film: string;
  stages: string[];
  layers: OverlayClip[];
  /** True once subtitles are in the picture, so they are not burned again. */
  subtitlesBurned: boolean;
}

/** A version's subtitles on the render's own clock: its own file's, or the shots' dialogue. */
export function linesOf({ total, offset, plan: { starts } }: Render, segments: Segment[], version: FilmVersion): Cue[] {
  return version.subtitle_file
    ? version.subtitle_file.cues.filter((cue) => cue.start < total).map((cue) => ({ ...cue, end: Math.min(cue.end, total) }))
    : segments.flatMap((segment, index) =>
        segment.cues.map((cue) => ({ ...cue, start: cue.start + starts[index] - offset, end: cue.end + starts[index] - offset })),
      );
}

/** What one file carries: its versions, their mixes and subtitles, and which subtitles burn or travel as streams. */
interface FileParts {
  group: FilmVersion[];
  /** Several versions as tracks of one film. */
  tracks: boolean;
  mixes: VersionMix[];
  lines: Cue[][];
  cues: Cue[];
  soft: Array<{ language: string | null; lines: Cue[] }>;
}

/** Put the picture, its mixes and its subtitles together; the film itself when it needs none of them. */
async function muxFile(
  render: Render,
  picture: FinishedPicture,
  { group, tracks, mixes, lines, cues, soft }: FileParts,
  number: number,
): Promise<string> {
  const { work, total, codec: videoCodec } = render;
  const [first] = group;
  // Subtitles the layer pass already burned are not burned again.
  const burn = picture.subtitlesBurned ? [] : cues;
  if (!tracks && !mixes[0].sounds.length && !burn.length && !soft.length && mixes[0].loudness === null) return picture.film;
  const finished = path.join(work, `finished-${number}.mp4`);
  const film = ["-i", picture.film];
  const sound: string[] = [];
  for (const [index, { file }] of mixes.entries()) {
    const codec = (name: string) => (tracks ? `${name}:a:${index}` : name === "-c" ? "-c:a" : `${name}:a`);
    if (file) {
      film.push("-i", file);
      sound.push(
        "-map",
        `${film.length / 2 - 1}:a:0`,
        codec("-c"),
        "aac",
        codec("-b"),
        "256k",
        ...(tracks ? [`-ar:a:${index}`, String(MIX_RATE), `-ac:a:${index}`, "2"] : ["-ar", String(MIX_RATE), "-ac", "2"]),
      );
    } else sound.push("-map", "0:a:0", codec("-c"), "copy");
    const language = group[index].language;
    if (language)
      sound.push(
        `-metadata:s:a:${index}`,
        `language=${mp4Language(language)}`,
        `-metadata:s:a:${index}`,
        `handler_name=${languageName(language)}`,
        `-metadata:s:a:${index}`,
        `title=${languageName(language)}`,
        `-disposition:a:${index}`,
        index ? "0" : "default",
      );
  }
  const softMaps: string[] = [];
  for (const [index, entry] of soft.entries()) {
    const name = `soft-${index + 1}.srt`;
    await writeFile(path.join(work, name), srtText(entry.lines), "utf8");
    film.push("-i", name);
    // A soft subtitle stream is one more input, mapped as mov_text after the picture and sound.
    softMaps.push(
      "-map",
      `${film.length / 2 - 1}:s:0`,
      `-c:s:${index}`,
      "mov_text",
      `-metadata:s:s:${index}`,
      `title=${entry.language ? languageName(entry.language) : "Subtitles"}`,
      ...(entry.language
        ? [
            `-metadata:s:s:${index}`,
            `language=${mp4Language(entry.language)}`,
            `-metadata:s:s:${index}`,
            `handler_name=${languageName(entry.language)}`,
          ]
        : []),
    );
  }
  if (burn.length) await writeFile(path.join(work, "subtitles.srt"), srtText(lines[0]), "utf8");
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      ...film,
      // Encoded as every piece and the layer pass are, so scene renders join into one film without encoding again.
      ...(burn.length
        ? [
            "-filter_complex",
            `[0:v:0]subtitles=subtitles.srt:${subtitleStyle(first.subtitle_file?.style)}[sub]`,
            "-map",
            "[sub]",
            ...videoCodec,
          ]
        : ["-map", "0:v:0", "-c:v", "copy"]),
      ...sound,
      ...softMaps,
      "-t",
      String(total),
      "-movflags",
      "+faststart",
      finished,
    ],
    { timeout: FFMPEG_TIMEOUT_MS, cwd: work },
  );
  await checkLength(render, finished);
  for (const index of group.keys()) {
    const held = await heldSound(finished, index);
    if (!(held >= total - 0.1))
      throw new Error(
        `The ${group[index].language ? `${group[index].language} ` : ""}sound came out holding ${held.toFixed(2)} s of the planned ${total.toFixed(2)} s; it was not exported.`,
      );
  }
  return finished;
}

/** The file's own sound, measured as delivered: what its sidecar records. */
async function measureFile(
  finished: string,
  { tracks, mixes }: FileParts,
): Promise<{ levels: Array<Loudness | null>; buses: BusLoudness | null }> {
  const { busTaps, mixLufs } = mixes[0];
  const levels: Array<Loudness | null> = [];
  for (const [index, entry] of mixes.entries())
    levels.push(entry.loudness !== null ? await measureNow(finished, undefined, tracks ? index : undefined) : null);
  const measured = levels[0];
  // Voice against music at the delivered level: the taps moved by the gain mastering gave the mix, as measured.
  let buses: BusLoudness | null = null;
  if (busTaps && measured?.integrated_lufs != null && mixLufs !== null) {
    const [voice, dry, wet] = await Promise.all([busTaps.voice, busTaps.dry, busTaps.wet].map((file) => momentaryLoudness(file)));
    buses = busLoudness(voice, dry.moments, wet.moments, measured.integrated_lufs - mixLufs);
  }
  return { levels, buses };
}

function audioPolicy({ options }: Render, first: FilmVersion, loudness: number | null): string {
  return `Take audio kept${options.speech ? ", current speech mixed from each shot's first frame" : ""}${options.music ? `, music bed mixed${options.music.duck ? " and ducked under the film's sound" : ""}` : ""}${first.cues?.length ? `, ${first.cues.length} cue${first.cues.length === 1 ? "" : "s"} laid over${options.duck !== false && first.cues.some((cue) => cue.kind === "music") ? ", music ducked under dialogue and speech" : ""}` : ""}${loudness !== null ? `, normalised to ${loudness} LUFS` : ""}.`;
}

/** One file in exports/: one version, or several as tracks of one film. */
export async function deliver(
  render: Render,
  picture: FinishedPicture,
  group: FilmVersion[],
  number: number,
  segments: Segment[],
  mixes: VersionMix[],
  keys: Awaited<ReturnType<typeof windowKeys>> | null,
) {
  const {
    root,
    options,
    encoder,
    total,
    firstItem,
    lastItem,
    plan: { projectName, scene, frame, missingShots, items },
  } = render;
  const window = options.window;
  const tracks = group.length > 1;
  const [first] = group;
  const lines = group.map((version) => linesOf(render, segments, version));
  // A cut's subtitles burn unless it says not to; shot dialogue burns when asked for. Either can also ship as a stream, as every version's does in tracks.
  const cues = tracks || first.subtitle_file?.burn === false ? [] : lines[0];
  const soft = group
    .map((version, index) => ({ language: version.language, lines: tracks || version.subtitle_file?.soft ? lines[index] : [] }))
    .filter((entry) => entry.lines.length);
  const parts: FileParts = { group, tracks, mixes, lines, cues, soft };
  const { sounds, loudness } = mixes[0];
  const finished = await muxFile(render, picture, parts, number);
  const { levels, buses } = await measureFile(finished, parts);
  const measured = levels[0];

  const exportsDir = await resolveNewProjectPath(root, "exports");
  await mkdir(exportsDir, { recursive: true });
  const filmName = [projectName, ...(tracks ? group.map((version) => version.language) : [first.language])].filter(Boolean).join("-");
  const outRel = window
    ? await nextExportPath(root, filmName, "mp4", window.name, undefined, "exports/scenes")
    : await nextExportPath(root, filmName, "mp4", scene?.path);
  const sidecarRel = outRel.replace(/\.mp4$/i, ".json");
  await copyFile(finished, await resolveNewProjectPath(root, outRel), constants.COPYFILE_EXCL);
  const probe = await probeVideoAsync(await resolveNewProjectPath(root, outRel));
  const sidecar: SidecarFile = {
    id: randomUUID(),
    kind: "video",
    role: "export",
    origin: "valryn",
    created_at: new Date().toISOString(),
    prompt: `Assembled ${window ? `scene render ${window.key}` : scene ? `scene "${scene.data.name}"` : "film"} from ${firstItem === 0 && lastItem === items.length - 1 ? items.length : lastItem - firstItem + 1} edit item${items.length === 1 ? "" : "s"}`,
    settings: {
      ...(scene ? { scene_id: scene.data.id } : {}),
      edit: window ? items.slice(firstItem, lastItem + 1) : items,
      speech: !!options.speech,
      ...(window && keys
        ? {
            scene_render: {
              key: window.key,
              scenes: window.scenes,
              first_item_id: options.placed?.[0]?.item_id ?? null,
              last_item_id: options.placed?.[options.placed.length - 1]?.item_id ?? null,
              film_from_s: Math.round(keys.from_s * 1e4) / 1e4,
              film_to_s: Math.round(keys.to_s * 1e4) / 1e4,
              picture_key: keys.picture,
              whole_key: keys.whole,
            },
          }
        : {}),
      ...(options.scene_parts ? { joined_scene_renders: options.scene_parts.length } : {}),
      music: options.music ?? null,
      subtitles: first.subtitle_file?.path ?? !!options.subtitles,
      ...(first.subtitle_file ? { subtitles_burned: cues.length > 0, subtitles_soft: soft.length > 0 } : {}),
      ...(first.cues?.length ? { cues: first.cues, duck: options.duck !== false } : {}),
      ...(first.language ? { language: first.language } : {}),
      ...(tracks
        ? {
            tracks: group.map((version, index) => ({
              language: version.language,
              subtitles: version.subtitle_file?.path ?? null,
              cues: version.cues ?? [],
              loudness: levels[index],
            })),
          }
        : {}),
      ...(picture.layers.length ? { layers: picture.layers } : {}),
      ...(options.item_sounds?.some(Boolean) ? { item_sounds: options.item_sounds } : {}),
      ...(options.item_luts?.some(Boolean) ? { graded_items: options.item_luts.map((lut) => !!lut) } : {}),
      ...(options.item_cameras?.some(Boolean) ? { item_cameras: options.item_cameras.map((camera) => camera ?? null) } : {}),
      ...(options.placed ? { placed: options.placed } : {}),
      ...(options.upscale ? { upscale: options.upscale.settings ?? true } : {}),
      stages: [...picture.stages, ...(cues.length ? ["subtitles"] : []), ...(loudness !== null || sounds.length ? ["mix"] : [])],
      encoder,
      ...(loudness !== null ? { loudness_lufs: loudness, true_peak_ceiling_dbtp: options.true_peak_dbtp ?? TRUE_PEAK_CEILING_DBTP } : {}),
    },
    ...(measured ? { loudness: { ...measured, basis: "measured", ...(buses ? { buses } : {}) } } : {}),
    duration_s: probe.duration_s || total,
    resolution: `${probe.width || frame.width}x${probe.height || frame.height}`,
  };
  createJsonSync(await resolveNewProjectPath(root, sidecarRel), sidecar);
  // The cut's subtitles travel beside the film as an .srt of the same name, on the film's clock.
  const srtPaths: string[] = [];
  for (const [index, version] of group.entries()) {
    if (!version.subtitle_file || !lines[index].length) continue;
    // One film with several tracks has a file per language beside it, as players look for them: film.en.srt.
    const srtRel = outRel.replace(/\.mp4$/i, tracks ? `.${version.language}.srt` : ".srt");
    createTextSync(await resolveNewProjectPath(root, srtRel), srtText(lines[index]));
    srtPaths.push(srtRel);
  }
  return {
    assembled: true,
    path: outRel,
    sidecar_path: sidecarRel,
    duration_s: probe.duration_s || total,
    items: items.length,
    srt_path: srtPaths[0] ?? null,
    srt_paths: tracks ? srtPaths : undefined,
    languages: group.flatMap((version) => version.language ?? []),
    missing_shots: missingShots,
    subtitle_cues: cues.length,
    loudness: measured && buses ? { ...measured, buses } : measured,
    audio_policy: audioPolicy(render, first, loudness),
  };
}
