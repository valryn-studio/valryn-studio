import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { encodesAtOnce, exportEncoder, type ExportEncoder, isNvencFailure, nvencFailed } from "../media/encoder";
import { FPS } from "./assembly/clock";
import { deliver, type FinishedPicture, linesOf } from "./assembly/deliver";
import { ITEM_ENCODES, videoCodec } from "./assembly/ffmpeg";
import { encodeItems, type Segment } from "./assembly/items";
import { joinItems, muxJoined } from "./assembly/join";
import { finishCamera, layersShown, layOver } from "./assembly/layers";
import { mixVersions, soundsOf } from "./assembly/mix";
import { planEdit } from "./assembly/plan";
import type { Render } from "./assembly/render";
import { writeStems } from "./assembly/stems";
import type { EditOptions, FilmVersion } from "./assembly/types";

/** True when the call asks for more than joining whole current takes. */
export function needsEditAssembly(options: EditOptions): boolean {
  return !!(
    options.edit ||
    options.speech ||
    options.music ||
    options.subtitles ||
    options.subtitle_file ||
    options.versions ||
    options.cues?.length ||
    options.layers?.length ||
    options.loudness_lufs != null
  );
}

/**
 * Assemble from an edit list (or the current takes in story order), optionally
 * mixing shot speech and a music bed and burning in dialogue subtitles. Every
 * input is a file already in the project; nothing is generated.
 */
export async function assembleEdit(root: string, options: EditOptions) {
  const encoder = await exportEncoder();
  try {
    return await assembleWith(root, options, encoder);
  } catch (error) {
    if (encoder !== "h264_nvenc" || !isNvencFailure(error)) throw error;
    // NVENC could not encode (the GPU's memory full, say): the export is made again on the CPU.
    nvencFailed();
    return assembleWith(root, options, "libx264");
  }
}

/**
 * One render, stage by stage (each its own file in assembly/). Takes are
 * upscaled before grading, so grade or camera tweaks never re-trigger the
 * upscaler; then graded and joined at the delivered size, and given their
 * camera finish, layers, subtitles and mix.
 */
async function assembleWith(root: string, options: EditOptions, encoder: ExportEncoder) {
  const plan = await planEdit(root, options);
  if ("missing" in plan) return { assembled: false as const, missing_shots: plan.missing };
  const { planned, total } = plan;

  const work = await mkdtemp(path.join(os.tmpdir(), "valryn-edit-"));
  try {
    const render: Render = {
      root,
      work,
      options,
      encoder,
      codec: videoCodec(encoder),
      encodes: encodesAtOnce(encoder, ITEM_ENCODES),
      plan,
      total,
      delivered: options.upscale ? options.upscale.frame : plan.frame,
    };
    const segments: Segment[] = await encodeItems(render);
    const joined = await joinItems(render, segments);
    const { takeSound } = joined;
    const picture: FinishedPicture = {
      film: await muxJoined(render, joined),
      stages: ["picture", ...(options.upscale ? ["upscale"] : [])],
      layers: layersShown(render),
      subtitlesBurned: false,
    };
    const finished = await finishCamera(render, picture.film);
    if (finished) {
      picture.film = finished;
      picture.stages.push("camera");
    }
    const layer = async (burn?: Parameters<typeof layOver>[3]) => {
      if (!picture.layers.length) return;
      picture.film = await layOver(render, picture.film, picture.layers, burn);
      picture.stages.push("layers");
      picture.subtitlesBurned = !!burn?.lines.length;
    };

    const versions: FilmVersion[] = options.versions ?? [{ language: null, cues: options.cues, subtitle_file: options.subtitle_file }];
    if (options.stems) {
      await layer();
      return await writeStems(
        render,
        picture.film,
        takeSound,
        versions[0],
        soundsOf(render, versions[0]),
        linesOf(render, segments, versions[0]),
      );
    }

    /*
      The layers are laid over the picture only; the film's own sound passes
      through them copied, so the mixes read it from the film before the layers
      and run beside the layer pass. A failure in either waits for the other to
      end before the work folder goes.
    */
    const mixing = mixVersions(render, versions, picture.film, takeSound);
    const files: Array<Awaited<ReturnType<typeof deliver>>> = [];
    try {
      const groups = options.tracks ? [versions] : versions.map((version) => [version]);
      // One file with one version whose subtitles burn: they burn in the layer pass.
      const only = groups.length === 1 && groups[0].length === 1 ? groups[0][0] : null;
      await layer(
        only && only.subtitle_file?.burn !== false
          ? { lines: linesOf(render, segments, only), style: only.subtitle_file?.style }
          : undefined,
      );
      for (const group of groups) {
        const mixes = [];
        for (const version of group) mixes.push(await mixing.get(version)!);
        files.push(await deliver(render, picture, group, versions.indexOf(group[0]) + 1, segments, mixes));
      }
    } catch (error) {
      await Promise.allSettled(mixing.values());
      throw error;
    }
    const [main] = files;
    const fps_conversions = planned.flatMap(({ take: tk }, index) => {
      if (!tk?.sourceFps || Math.abs(tk.sourceFps - FPS) <= 0.05) return [];
      return [{ index, path: tk.take.path, from_fps: Math.round(tk.sourceFps * 100) / 100, to_fps: FPS }];
    });
    return {
      assembled: main.assembled,
      path: main.path,
      sidecar_path: main.sidecar_path,
      duration_s: main.duration_s,
      items: main.items,
      srt_path: main.srt_path,
      srt_paths: main.srt_paths,
      languages: main.languages,
      missing_shots: main.missing_shots,
      subtitle_cues: main.subtitle_cues,
      loudness: main.loudness,
      audio_policy: main.audio_policy,
      fps_conversions: fps_conversions.length ? fps_conversions : undefined,
      // A film per language: what each one is.
      exports:
        files.length > 1
          ? files.map((file) => ({
              language: file.languages[0],
              path: file.path,
              sidecar_path: file.sidecar_path,
              srt_path: file.srt_path,
              duration_s: file.duration_s,
              subtitle_cues: file.subtitle_cues,
              loudness: file.loudness,
            }))
          : undefined,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
