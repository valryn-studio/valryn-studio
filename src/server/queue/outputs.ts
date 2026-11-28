import path from "path";
import crypto from "crypto";
import type Database from "better-sqlite3";
import { resolveProjectMediaPath } from "../media/paths";
import { landJobOutput } from "../project-fs/job-output";
import { IMAGE_DESTINATION_ERROR, resolveImageDestination } from "./destination";
import type { QueueJob } from "./job-types";

export function localOutputFilename(remoteFilename: unknown): string {
  const remoteBasename = path.basename(String(remoteFilename || "output").replace(/\\/g, "/"));
  const remoteExtension = path.extname(remoteBasename).toLowerCase();
  const allowed = new Set([".png", ".jpg", ".jpeg", ".webp", ".mp4", ".webm", ".mov", ".wav", ".mp3", ".flac"]);
  const safeExtension = allowed.has(remoteExtension) ? remoteExtension : ".bin";
  return `${crypto.randomUUID()}${safeExtension}`;
}

export interface ComfyOutputItem {
  filename: string;
  subfolder?: string;
  type?: string;
}

/**
 * Split one node's outputs into stills and clips.
 *
 * H3 returns its MP4 under `images`, with a parallel `animated: [true]` flag —
 * not under `videos` or `gifs`. Reading only the latter two meant a finished
 * clip was fetched, written into `data/assets/`, and then discarded by the
 * still-image destination check: the file sat on disk with no `generations`
 * row, the shot stayed `running`, and the job reported `done`. Every clip this
 * app has ever produced through the queue was lost that way.
 *
 * Exported so the classification can be asserted directly. A test that only
 * exercised the `videos` key would have stayed green through the entire bug.
 */
export function partitionNodeOutput(nodeOutput: any): {
  stills: ComfyOutputItem[];
  clips: ComfyOutputItem[];
  audios: ComfyOutputItem[];
} {
  const stills: ComfyOutputItem[] = [];
  const clips: ComfyOutputItem[] = [];
  const audios: ComfyOutputItem[] = [];
  // ComfyUI's LoadVideo previews the file it loaded as an output of type "input": the
  // source take, never a result. Landing it filed a copy of the take as generated sound.
  const generated = (item: any) => item?.type !== "input";

  if (Array.isArray(nodeOutput?.audio)) {
    audios.push(...nodeOutput.audio.filter(generated));
  }

  if (Array.isArray(nodeOutput?.images)) {
    nodeOutput.images.forEach((item: any, index: number) => {
      if (!generated(item)) return;
      const animated = Array.isArray(nodeOutput.animated)
        ? Boolean(nodeOutput.animated[index])
        : false;
      // Belt and braces: a save node that omits `animated` still cannot pass an
      // .mp4 off as a still.
      const filename = item?.filename || "";
      const videoExtension = /\.(mp4|webm|mov)$/i.test(filename);
      const audioExtension = /\.(wav|mp3|flac)$/i.test(filename);
      if (audioExtension) {
        audios.push(item);
      } else if (animated || videoExtension) {
        clips.push(item);
      } else {
        stills.push(item);
      }
    });
  }

  for (const key of ["videos", "gifs"] as const) {
    if (Array.isArray(nodeOutput?.[key])) clips.push(...nodeOutput[key].filter(generated));
  }

  return { stills, clips, audios };
}

/**
 * File one generated still where its job said it belongs: a shot's storyboards/,
 * an asset's images/, or unassigned/images when the job was a sketch.
 *
 * The three ingest paths (ComfyUI, FAL, FAL recovery) each landed stills
 * themselves once, so a new destination had to be added three times; they all
 * call this. A job with no destination that is not a sketch is a bug, and is
 * refused rather than filed as unsorted.
 */
export function recordGeneratedStill(
  db: Database.Database,
  job: QueueJob,
  params: any,
  file: { file_path: string; width?: number | null; height?: number | null; cost_usd?: number | null }
): void {
  if (!params.folder && !resolveImageDestination(params)) {
    throw new Error(IMAGE_DESTINATION_ERROR);
  }
  const staged = resolveProjectMediaPath(file.file_path, job.project_id);
  if (!staged) throw new Error("Staged output is outside the project media directory.");
  landJobOutput(db, job, params, staged, "image", {
    width: file.width ?? params.width ?? null,
    height: file.height ?? params.height ?? null,
    cost_usd: file.cost_usd,
  });
}
