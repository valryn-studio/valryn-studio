import { audioEnhance } from "./media/voice";
import { videoMatte } from "./media/matte";
import { motionRender } from "./media/motion";
import { videoUpscale } from "./media/upscale";
import { audioTranscribe } from "./media/transcribe";
import { faceCheck, faceFix } from "./media/faces";
import type { MediaJobHandler } from "./media-job-kit";

export type { MediaJobHooks, MediaJobResult } from "./media-job-kit";
/*
  The editor's utility jobs: work on a file the project already has that makes
  a new file beside it (a clean voice, a cutout, an upscale, a rendered motion
  graphic, a face fix), or that reads one (a transcript into its sidecar, a
  face check into a report). Each is queued through intake.ts, run here by the serial worker on
  the provider its routing snapshot names, and lands under the next free
  `<role>-NN` name with a sidecar whose `parent` is the source. The source is
  never changed. A FAL request's id is recorded before it can finish, so an
  app restart recovers it instead of paying twice.
*/

export const MEDIA_JOB_TYPES = [
  "audio_enhance",
  "video_matte",
  "motion_render",
  "video_upscale",
  "audio_transcribe",
  "face_check",
  "face_fix",
] as const;
export type MediaJobType = (typeof MEDIA_JOB_TYPES)[number];
export function isMediaJob(type: string): type is MediaJobType {
  return (MEDIA_JOB_TYPES as readonly string[]).includes(type);
}

const HANDLERS: Record<MediaJobType, MediaJobHandler> = {
  audio_enhance: audioEnhance,
  video_matte: videoMatte,
  motion_render: motionRender,
  video_upscale: videoUpscale,
  audio_transcribe: audioTranscribe,
  face_check: faceCheck,
  face_fix: faceFix,
};

/**
 * Utility jobs that only ever run on this machine. One still in a database
 * with FAL routing, from when they could be sent there, is failed with this
 * message and never sent.
 */
const HOST_ONLY_JOBS = new Set<string>(["audio_enhance", "audio_transcribe", "face_check", "face_fix"]);
export const HOST_ONLY_REFUSAL =
  "This job was queued for FAL, where clean voices and transcripts no longer run: they are made on this computer. Nothing was sent. Queue it again.";
export function refusedOnFal(type: string, provider: string | null | undefined): boolean {
  return provider === "fal" && HOST_ONLY_JOBS.has(type);
}

export function mediaJobHandler(type: MediaJobType): MediaJobHandler {
  return HANDLERS[type];
}
