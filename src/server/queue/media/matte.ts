import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { probeVideoAsync } from "../../media/probe";
import { FAL_ENDPOINTS } from "../../../providers/fixtures";
import { buildBiRefNetMatteGraph } from "../../comfy/graphs/birefnet";
import { storedFolderMediaPath } from "../../media/paths";
import { landFolderMedia } from "../../project-fs/land";
import { resolveProjectPath } from "../../project-fs/paths";
import {
  besideSource,
  falRun,
  falUpload,
  falUrls,
  inStaging,
  runTool,
  type MediaJobHandler,
  type MediaJobHooks,
  type MediaJobResult,
} from "../media-job-kit";
import { ffmpegPath } from "../../media/ffmpeg";

/*
  A video's cutout (remove_background): BiRefNet's matte joined with the
  untouched source as a transparent VP9 WebM. On Local, ComfyUI's own
  BiRefNet nodes make the matte (comfy/graphs/birefnet.ts) and FFmpeg joins
  it; on FAL, `fal-ai/birefnet/v2/video` returns the WebM itself (the same
  model: 99.25% mask overlap in spike S5). The cutout lands beside its
  source with `prompt_mode: remove_bg`, so it never becomes a shot's current
  take; the editor's Use cutout lays it on a layer.
*/

/** VP9 with alpha, as libvpx writes it; browsers and the renderer read its transparency. */
const ALPHA_WEBM = [
  "-c:v",
  "libvpx-vp9",
  "-pix_fmt",
  "yuva420p",
  "-auto-alt-ref",
  "0",
  "-b:v",
  "0",
  "-crf",
  "24",
  "-row-mt",
  "1",
  "-deadline",
  "good",
  "-cpu-used",
  "4",
];

async function landCutout(hooks: MediaJobHooks, file: string, provider: string, cost: number | null): Promise<MediaJobResult> {
  hooks.assertLive();
  const probe = await probeVideoAsync(file);
  if (!probe.has_alpha) throw new Error("The cutout came back without transparency.");
  const shotSource = /^scenes\/[^/]+\/shots\/[^/]+\//.test(hooks.params.source);
  const landed = landFolderMedia(hooks.root, besideSource(hooks.root, hooks.params.source, shotSource ? "takes" : "videos", "take"), file, {
    kind: "video",
    job_id: hooks.job.id,
    provider,
    model: hooks.params.routing.model_id,
    parent: hooks.params.source,
    prompt_mode: "remove_bg",
    has_alpha: true,
    has_audio: probe.has_audio,
    settings: {
      engine: "birefnet",
      source: hooks.params.source,
      duration_s: probe.duration_s ?? null,
      width: probe.width,
      height: probe.height,
      fps: probe.fps ?? null,
    },
    ...(provider === "local"
      ? { cost: { usd: 0, basis: "measured" as const } }
      : cost !== null
        ? { cost: { usd: cost, basis: "estimated" as const } }
        : {}),
  });
  return { output_path: landed.path, result: { path: landed.path, parent: hooks.params.source } };
}

async function cutoutFromFal(hooks: MediaJobHooks, data: unknown, work: string): Promise<MediaJobResult> {
  const urls = falUrls(data);
  const video = urls.find((entry) => entry.key === "video") ?? urls.find((entry) => /\.webm/i.test(entry.url)) ?? urls[0];
  if (!video) throw new Error("FAL returned no video.");
  const downloaded = path.join(work, "cutout.webm");
  await hooks.download(video.url, downloaded);
  // Billed per compute second, which FAL does not report back: the charge is not known.
  hooks.setFalCost(null, `${FAL_ENDPOINTS.backgroundRemoval} (per compute second, not reported)`);
  return landCutout(hooks, downloaded, "fal", null);
}

export const videoMatte: MediaJobHandler = {
  async run(hooks) {
    const source = await resolveProjectPath(hooks.root, hooks.params.source);
    return inStaging(async (work) => {
      if (hooks.params.routing.provider === "fal") {
        const url = await falUpload(hooks, source, "video/mp4");
        hooks.progress(0.2);
        const data = await falRun(hooks, FAL_ENDPOINTS.backgroundRemoval, {
          video_url: url,
          model: "General Use (Heavy)",
          video_output_type: "VP9 (.webm)",
        });
        hooks.progress(0.85);
        return cutoutFromFal(hooks, data, work);
      }
      const prefix = `valryn/matte_${hooks.job.id.slice(0, 8)}`;
      const frames = await hooks.comfy(
        buildBiRefNetMatteGraph({ video: storedFolderMediaPath(hooks.job.project_id, hooks.params.source), prefix }),
        work,
      );
      if (!frames.length) throw new Error("ComfyUI saved no matte frames.");
      hooks.progress(0.85);
      // The matte frames, numbered in order, joined with the source's own pixels and sound.
      const matte = path.join(work, "matte");
      await fs.promises.mkdir(matte);
      for (const [index, frame] of frames.entries())
        await fs.promises.rename(frame, path.join(matte, `${String(index + 1).padStart(6, "0")}.png`));
      const probe = await probeVideoAsync(source);
      const fps = probe.fps || 24;
      const output = path.join(work, `${crypto.randomUUID()}.webm`);
      await runTool(hooks, ffmpegPath(), [
        "-v",
        "error",
        "-y",
        "-i",
        source,
        "-framerate",
        String(fps),
        "-i",
        path.join(matte, "%06d.png"),
        "-filter_complex",
        `[1:v]format=gray,scale=${probe.width}:${probe.height}[alpha];[0:v][alpha]alphamerge,format=yuva420p[v]`,
        "-map",
        "[v]",
        "-map",
        "0:a?",
        ...ALPHA_WEBM,
        "-c:a",
        "libopus",
        "-b:a",
        "160k",
        // The picture sets the length: the take's sound may end before it or run past it.
        "-t",
        String(frames.length / fps),
        output,
      ]);
      return landCutout(hooks, output, "local", null);
    });
  },
  async recover(hooks, data) {
    return inStaging((work) => cutoutFromFal(hooks, data, work));
  },
};
