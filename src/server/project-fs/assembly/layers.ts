import { copyFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { FFMPEG_TIMEOUT_MS } from "../../assemble";
import { cameraGraph } from "../../media/cameras";
import { ffmpegPath } from "../../media/ffmpeg";
import { inParallel } from "../../media/in-parallel";
import type { SubtitleStyle } from "../format";
import { resolveProjectPath } from "../paths";
import { type Cue, srtText } from "../media-helpers";
import { filmFrame, FPS, showsAFrame } from "./clock";
import { graphFile, ITEM_ENCODES, run } from "./ffmpeg";
import { checkLength, type Render } from "./render";
import { subtitleStyle } from "./subtitles";
import type { OverlayClip } from "./types";

/* The passes over the joined film's picture: the camera finish, then the layers. */

/**
 * The camera finish, on the graded (and upscaled) picture at the size it is
 * delivered, so grain is drawn at its own scale and never fed to an
 * upscaler, and before layers and subtitles, which stay clean. Each item
 * keeps its finish from its first frame to the next item's, so a change of
 * finish falls where a dissolve begins. Null when no item has one.
 */
export async function finishCamera(render: Render, film: string): Promise<string | null> {
  const {
    work,
    options,
    indices,
    offsetFrame,
    totalFrames,
    delivered,
    codec,
    plan: { bounds },
  } = render;
  const finishes = indices.map((index, at) => ({
    from: bounds[index].first - offsetFrame,
    to: (at + 1 < indices.length ? bounds[indices[at + 1]].first : bounds[index].last) - offsetFrame,
    finish: options.item_cameras?.[index] ?? null,
  }));
  if (!finishes.some((span) => span.finish)) return null;
  const finished = path.join(work, "joined-camera.mp4");
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      "-i",
      film,
      ...(await graphFile(work, "camera", [cameraGraph(finishes, delivered, FPS)])),
      "-map",
      "[v]",
      "-map",
      "0:a:0",
      "-frames:v",
      String(totalFrames),
      ...codec,
      "-c:a",
      "copy",
      "-movflags",
      "+faststart",
      finished,
    ],
    { timeout: FFMPEG_TIMEOUT_MS, cwd: work },
  );
  await checkLength(render, finished);
  return finished;
}

/** The layer clips that show on this render's own clock. */
export function layersShown({ options, total }: Render): OverlayClip[] {
  return (options.layers ?? []).filter(
    (clip) => clip.start_s < total && showsAFrame({ start_s: clip.start_s, play_s: Math.min(clip.play_s, total - clip.start_s) }),
  );
}

/**
 * Lay the clips over the film. With `burn` (an export of one file whose
 * subtitles burn), the pass also burns the subtitles, so the whole film is
 * encoded once for both, not once for the layers and again for the subtitles.
 */
export async function layOver(
  render: Render,
  film: string,
  clips: OverlayClip[],
  burn?: { lines: Cue[]; style?: SubtitleStyle },
): Promise<string> {
  if (burn?.lines.length) await writeFile(path.join(render.work, "subtitles.srt"), srtText(burn.lines), "utf8");
  const layered = await overlayLayers(
    render,
    film,
    clips,
    burn?.lines.length ? `subtitles=subtitles.srt:${subtitleStyle(burn.style)}` : undefined,
  );
  await checkLength(render, layered);
  return layered;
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
async function overlayLayers({ root, work, delivered: frame, total, codec }: Render, film: string, clips: OverlayClip[], after?: string) {
  const filters: string[] = [];
  let below = "0:v:0";
  // Each clip is staged into its own file, several at a time.
  const sources = await inParallel([...clips.entries()], ITEM_ENCODES, async ([index, clip]) => {
    const name = `layer-${String(index).padStart(2, "0")}`;
    const file = await resolveProjectPath(root, clip.path);
    const play = Math.min(clip.play_s, total - clip.start_s);
    if (clip.kind === "image") {
      const local = `${name}${path.extname(clip.path).toLowerCase()}`;
      await copyFile(file, path.join(work, local));
      return `movie=${local},loop=loop=-1:size=1,trim=duration=${play}`;
    }
    await run(
      ffmpegPath(),
      [
        "-v",
        "error",
        "-y",
        ...(clip.has_alpha && /\.webm$/i.test(clip.path) ? ["-c:v", "libvpx-vp9"] : []),
        "-ss",
        String(clip.in_s ?? 0),
        "-t",
        String(play),
        "-i",
        file,
        "-map",
        "0:v:0",
        "-an",
        "-c:v",
        "ffv1",
        `${name}.mkv`,
      ],
      { timeout: FFMPEG_TIMEOUT_MS, cwd: work },
    );
    return `movie=${name}.mkv`;
  });
  for (const [index, clip] of clips.entries()) {
    const play = Math.min(clip.play_s, total - clip.start_s);
    const source = sources[index];
    const scale = clip.scale ?? 1;
    const box = { width: Math.round(frame.width * scale), height: Math.round(frame.height * scale) };
    const fadeIn = Math.min(clip.fade_in_s ?? 0, play / 2);
    const fadeOut = Math.min(clip.fade_out_s ?? 0, play / 2);
    const chain = [
      source,
      "setpts=PTS-STARTPTS",
      `fps=${FPS}`,
      ...(clip.fit === "cover"
        ? [`scale=w=${box.width}:h=${box.height}:force_original_aspect_ratio=increase`, `crop=${box.width}:${box.height}`]
        : [`scale=w=${box.width}:h=${box.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`]),
      "format=yuva420p",
      ...(fadeIn ? [`fade=t=in:st=0:d=${fadeIn}:alpha=1`] : []),
      ...(fadeOut ? [`fade=t=out:st=${play - fadeOut}:d=${fadeOut}:alpha=1`] : []),
      ...(clip.opacity !== undefined && clip.opacity < 1 ? [`colorchannelmixer=aa=${clip.opacity}`] : []),
      `setpts=PTS+${clip.start_s}/TB`,
    ];
    filters.push(`${chain.join(",")}[o${index}]`);
    const x = `${frame.width}*${clip.x ?? 0.5}-w/2`;
    const y = `${frame.height}*${clip.y ?? 0.5}-h/2`;
    // Shown on its film frames (filmFrame), each gate half a frame before a frame's time; its last frame is held to the
    // end, as the overlay drops a clip's last frame when it lets the film through at the clip's end.
    const [from, to] = [filmFrame(clip.start_s), filmFrame(clip.start_s + play)].map((frame) => ((frame - 0.5) / FPS).toFixed(6));
    filters.push(`[${below}][o${index}]overlay=x='${x}':y='${y}':eof_action=repeat:enable='gte(t,${from})*lt(t,${to})'[l${index}]`);
    below = `l${index}`;
  }
  // A filter laid over the finished layers (the burned subtitles), in the same encode.
  if (after) {
    filters.push(`[${below}]${after}[after]`);
    below = "after";
  }
  const out = path.join(work, "layered.mp4");
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      "-i",
      film,
      ...(await graphFile(work, "layers", filters)),
      "-map",
      `[${below}]`,
      "-map",
      "0:a:0",
      ...codec,
      "-c:a",
      "copy",
      "-t",
      String(total),
      "-movflags",
      "+faststart",
      out,
    ],
    { timeout: FFMPEG_TIMEOUT_MS, cwd: work },
  );
  return out;
}
