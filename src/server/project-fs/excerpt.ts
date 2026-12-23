import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { opError } from "../errors";
import { ffmpegPath } from "../media/ffmpeg";
import { probeAudioAsync, probeVideoAsync } from "../media/probe";
import { landFolderMedia } from "./land";
import { resolveProjectPath } from "./paths";
import { currentSpeech, findScannedShot, scanProject, SHOT_NOT_FOUND } from "./scan";
import { findScannedMedia } from "./transcripts";
import { mediaId } from "./model";
import { resolveCut } from "./cut";
import { FILM_FPS } from "./film-fps";

/*
  A stretch of a sound the project already has (a song's clean vocal, a
  take's track) laid into a shot's audio/ as its speech, so a take can be
  rendered against it and transcribe can hear it. FFmpeg on this computer,
  seconds, free: it runs in the call, never behind the queue. The source never
  changes. The clip is a speech file whose prompt_mode is `excerpt`: it is the
  shot's current speech once it is the newest and no favorite holds the shot,
  and it guides the shot's take without the voice and line match a generated
  line needs (queue/voice-guide.ts), because it was cut to be followed.
*/

const run = promisify(execFile);
const SAMPLE_RATE = 48000;
const snap = (seconds: number) => Math.round(seconds * FILM_FPS) / FILM_FPS;
const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

export interface ExcerptInput {
  shot: string;
  source?: string;
  in_s?: number;
  out_s?: number;
  duration_s?: number;
  cue?: string;
  item?: string;
}

/** The source file and its stretch, on the source's own clock, from either form of the input. */
async function stretchOf(root: string, input: ExcerptInput, shotId: string) {
  if (input.cue) {
    if (input.source || input.in_s !== undefined || input.out_s !== undefined || input.duration_s !== undefined) {
      throw opError(
        400,
        "With cue, the stretch is the film under the item: pass item (or nothing, for the shot's own item), not source, in_s, out_s or duration_s.",
      );
    }
    const timeline = await resolveCut(root, undefined, { all: true });
    const cue = timeline.cues.find((entry) => entry.id === input.cue);
    if (!cue) throw opError(404, `Cue ${input.cue} is not in the cut.`);
    const item = input.item
      ? timeline.items.find((entry) => entry.item_id === input.item)
      : timeline.items.find((entry) => entry.shot_id === shotId);
    if (!item)
      throw opError(400, input.item ? `Item ${input.item} is not on the film.` : "The shot has no item on the film. Name one with item.");
    const end = cue.start_s + cue.play_s;
    if (item.start_s < cue.start_s - 1e-6 || item.start_s + item.duration_s > end + 1e-6) {
      throw opError(
        400,
        `The item plays ${round(item.start_s)}-${round(item.start_s + item.duration_s)} s on the film, outside the cue's ${round(cue.start_s)}-${round(end)} s.`,
      );
    }
    const file = cue.voice === "clean" ? cue.sound.clean_path : cue.voice === "effects" ? cue.sound.effects_path : cue.path;
    if (!file) throw opError(400, `The cue plays its ${cue.voice} version, which ${cue.path} does not have yet.`);
    const start = (cue.in_s ?? 0) + item.start_s - cue.start_s;
    return {
      source: file,
      in_s: start,
      out_s: start + item.duration_s,
      from: { cue: cue.id, item: item.item_id, film_s: round(item.start_s) },
    };
  }
  if (input.item) throw opError(400, "item goes with cue.");
  if (!input.source || input.in_s === undefined) throw opError(400, "Name source with in_s and out_s or duration_s, or a cut cue.");
  if ((input.out_s === undefined) === (input.duration_s === undefined)) throw opError(400, "Pass one of out_s or duration_s.");
  return { source: input.source, in_s: input.in_s, out_s: input.out_s ?? input.in_s + input.duration_s!, from: null };
}

export async function excerptAudio(root: string, projectId: string, input: ExcerptInput) {
  const scan = await scanProject(root);
  const shot = findScannedShot(scan, input.shot)?.shot;
  if (!shot) throw opError(404, SHOT_NOT_FOUND);
  const stretch = await stretchOf(root, input, shot.data.id);
  const media = findScannedMedia(scan, stretch.source);
  if (!media || media.kind === "image") throw opError(400, `${stretch.source} is not a take or audio file in this project.`);
  const absolute = await resolveProjectPath(root, media.path);
  let length: number | null;
  if (media.kind === "video") {
    const probe = await probeVideoAsync(absolute);
    if (!probe.has_audio) throw opError(400, `${media.path} has no sound.`);
    length = probe.duration_s || null;
  } else {
    length = (await probeAudioAsync(absolute).catch(() => null))?.duration_s ?? null;
    if (!length) throw opError(400, `${media.path} is not an audio file.`);
  }
  const inS = snap(stretch.in_s);
  const outS = snap(stretch.out_s);
  if (outS - inS < 1 / FILM_FPS) throw opError(400, "The stretch is shorter than a frame.");
  // Half a frame of room, so an out-point snapped up to the frame after the file's end is not refused.
  if (length && outS > length + 0.5 / FILM_FPS)
    throw opError(400, `${media.path} is ${round(length)} s long; the stretch ends at ${outS} s.`);

  const dir = await mkdtemp(path.join(os.tmpdir(), "valryn-excerpt-"));
  const landed = await (async () => {
    const file = path.join(dir, "excerpt.wav");
    await run(
      ffmpegPath(),
      [
        "-v",
        "error",
        "-y",
        "-ss",
        String(inS),
        "-i",
        absolute,
        "-t",
        String(round(outS - inS)),
        "-map",
        "0:a:0",
        "-vn",
        "-ar",
        String(SAMPLE_RATE),
        "-c:a",
        "pcm_s16le",
        file,
      ],
      { timeout: 120_000 },
    );
    const measured = (await probeAudioAsync(file).catch(() => null))?.duration_s ?? null;
    if (!measured) throw opError(500, "The excerpt came out empty.");
    return {
      duration_s: round(measured),
      ...landFolderMedia(root, { target_id: shot.data.id, target_kind: "shot", subfolder: "audio", role: "speech" }, file, {
        kind: "audio",
        provider: "local",
        parent: media.path,
        prompt_mode: "excerpt",
        settings: {
          engine: "ffmpeg",
          source: media.path,
          in_s: round(inS),
          out_s: round(outS),
          duration_s: round(measured),
          sample_rate: SAMPLE_RATE,
          ...(stretch.from ?? {}),
        },
        cost: { usd: 0, basis: "measured" as const },
      }),
    };
  })().finally(() => rm(dir, { recursive: true, force: true }));

  const after = await scanProject(root);
  const owner = findScannedShot(after, shot.data.id)?.shot;
  const clip = owner?.media.find((entry) => entry.path === landed.path);
  const current = !!owner && currentSpeech(owner)?.path === landed.path;
  const id = clip ? mediaId(projectId, clip) : null;
  return {
    path: landed.path,
    media_id: id,
    source: media.path,
    in_s: round(inS),
    out_s: round(outS),
    duration_s: landed.duration_s,
    ...(stretch.from ? { from_cut: stretch.from } : {}),
    current_speech: current,
    estimate_usd: 0,
    ...(current
      ? {}
      : {
          note: `A favorite speech clip is the shot's current speech. Pass guide_speech: "${id}" to render against this one, or set_favorite it.`,
        }),
  };
}
