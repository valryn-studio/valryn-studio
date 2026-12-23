import { writeFile } from "node:fs/promises";
import path from "node:path";
import { FFMPEG_TIMEOUT_MS } from "../../assemble";
import { ffmpegPath } from "../../media/ffmpeg";
import { inParallel } from "../../media/in-parallel";
import { FPS } from "./clock";
import { concatFiles, FRAME_SAMPLES, JOIN_RATE, run, WAV_CODEC } from "./ffmpeg";
import type { Segment } from "./items";
import { checkLength, type Render } from "./render";

/* Items, or earlier scene renders, joined end to end into one film. */

type Piece = { video: string; audio: string };
/** The film's silent picture and its takes' sound, still apart. */
export interface Joined {
  picture: string;
  takeSound: string;
}

const joinedPaths = (work: string): Joined => ({ picture: path.join(work, "picture.mp4"), takeSound: path.join(work, "take-sound.wav") });

/** Each scene render's picture, copied as it was encoded, and its take sound as it was kept. */
export async function joinSceneParts({ work }: Render, parts: NonNullable<Render["options"]["scene_parts"]>): Promise<Joined> {
  const joined = joinedPaths(work);
  const manifest = path.join(work, "parts.txt");
  await writeFile(manifest, parts.map((part) => `file '${part.video.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
  await run(
    ffmpegPath(),
    ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", manifest, "-map", "0:v:0", "-an", "-c", "copy", joined.picture],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
  await concatFiles(
    work,
    "sound",
    parts.map((part) => part.sound),
    joined.takeSound,
  );
  return joined;
}

/** One item's frames `from`..`to`: the item itself when that is all of it. */
async function body({ work, codec }: Render, index: number, segment: Segment, from: number, to: number): Promise<Piece> {
  if (from === 0 && to === segment.frames) return { video: segment.file, audio: segment.audio };
  const video = path.join(work, `${index}-body.mp4`);
  const audio = path.join(work, `${index}-body.wav`);
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      "-i",
      segment.file,
      "-i",
      segment.audio,
      "-filter_complex",
      `[0:v:0]trim=start_frame=${from}:end_frame=${to},setpts=PTS-STARTPTS[v];` +
        `[1:a:0]atrim=start_sample=${from * FRAME_SAMPLES}:end_sample=${to * FRAME_SAMPLES},asetpts=PTS-STARTPTS[a]`,
      "-map",
      "[v]",
      "-frames:v",
      String(to - from),
      "-an",
      ...codec,
      video,
      "-map",
      "[a]",
      "-vn",
      ...WAV_CODEC,
      audio,
    ],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
  return { video, audio };
}

/** The dissolve into an item: `frames` frames made from just the two items it joins. */
async function dissolve({ work, codec }: Render, index: number, before: Segment, segment: Segment, frames: number): Promise<Piece> {
  const video = path.join(work, `${index}-dissolve.mp4`);
  const audio = path.join(work, `${index}-dissolve.wav`);
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      "-i",
      before.file,
      "-i",
      before.audio,
      "-i",
      segment.file,
      "-i",
      segment.audio,
      "-filter_complex",
      [
        `[0:v:0]trim=start_frame=${before.frames - frames}:end_frame=${before.frames},setpts=PTS-STARTPTS,settb=AVTB,fps=${FPS},format=yuv420p,setsar=1[out]`,
        `[2:v:0]trim=end_frame=${frames},setpts=PTS-STARTPTS,settb=AVTB,fps=${FPS},format=yuv420p,setsar=1[in]`,
        `[out][in]xfade=transition=fade:duration=${frames / FPS}:offset=0[v]`,
        `[1:a:0]atrim=start_sample=${(before.frames - frames) * FRAME_SAMPLES}:end_sample=${before.frames * FRAME_SAMPLES},asetpts=PTS-STARTPTS[fade]`,
        `[3:a:0]atrim=end_sample=${frames * FRAME_SAMPLES},asetpts=PTS-STARTPTS[rise]`,
        `[fade][rise]acrossfade=ns=${frames * FRAME_SAMPLES},apad,atrim=end_sample=${frames * FRAME_SAMPLES}[a]`,
      ].join(";"),
      "-map",
      "[v]",
      "-frames:v",
      String(frames),
      "-an",
      ...codec,
      video,
      "-map",
      "[a]",
      "-vn",
      ...WAV_CODEC,
      audio,
    ],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
  return { video, audio };
}

/**
 * The film is a list of pieces joined without re-encoding: each item's body,
 * and each dissolve as its own short clip. One long graph of crossfades lost
 * time on long films; pieces of known frame and sample counts cannot.
 */
export async function joinItems(render: Render, segments: Segment[]): Promise<Joined> {
  const {
    work,
    encodes,
    indices,
    firstItem,
    lastItem,
    plan: { overlap },
  } = render;
  // The pieces in film order, each made by its own encode; they are made several at a time.
  const makers: Array<() => Promise<Piece>> = [];
  for (const index of indices) {
    const segment = segments[index];
    // checkWindow keeps dissolves off a window's edges.
    const into = index === firstItem ? 0 : overlap[index];
    if (into) makers.push(() => dissolve(render, index, segments[index - 1], segment, into));
    const to = segment.frames - (index === lastItem ? 0 : (overlap[index + 1] ?? 0));
    if (to > into) makers.push(() => body(render, index, segment, into, to));
  }
  const pieces = await inParallel(makers, encodes, (make) => make());
  const joined = joinedPaths(work);
  await concatFiles(
    work,
    "picture",
    pieces.map((piece) => piece.video),
    joined.picture,
  );
  await concatFiles(
    work,
    "sound",
    pieces.map((piece) => piece.audio),
    joined.takeSound,
  );
  return joined;
}

/** The joined picture and sound as one film, its length checked. */
export async function muxJoined(render: Render, { picture, takeSound }: Joined): Promise<string> {
  const film = path.join(render.work, "joined.mp4");
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      "-i",
      picture,
      "-i",
      takeSound,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-ar",
      String(JOIN_RATE),
      "-ac",
      "2",
      "-movflags",
      "+faststart",
      film,
    ],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
  await checkLength(render, film);
  return film;
}
