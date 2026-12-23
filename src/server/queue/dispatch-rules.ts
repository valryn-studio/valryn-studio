import { computeFileFingerprint } from "../prompt/snapshot";
import {
  QWEN_TTS_MODEL,
  COMFY_SPEECH_ENGINES,
  FAL_ENDPOINTS,
  ACE_MUSIC_MODEL,
  YUE2_MUSIC_MODEL,
  QWEN_STILLS_MODEL,
  QWEN_STILLS_TURBO_MODEL,
  H3_MODEL,
  H3_TURBO_MODEL,
  HUNYUAN_FOLEY_MODEL,
} from "../../providers/fixtures";
import { resolveProjectMediaPath } from "../media/paths";
import { IMAGE_DESTINATION_ERROR, resolveImageDestination } from "./destination";
import type { QueueJob } from "./job-types";
import { RUNNINGHUB_REFUSAL } from "../providers/routing";
import type { ProviderKind } from "../providers/connections";

/*
  Checks the worker makes before it spends anything: a queued job must still
  match the provider and endpoint it was routed to, and its inputs must be the
  bytes it was enqueued with.
*/

/**
 * The endpoint a queued job was routed to. Only `params.routing`, which the
 * server builds at enqueue, counts; a caller-supplied snapshot never picks the
 * paid endpoint.
 */
export function routedModelId(params: any): string | undefined {
  return params?.routing?.model_id || undefined;
}

/**
 * The FAL endpoint a queued job's request lives on: where it was sent, where
 * its status and result are read on recovery, and where it is canceled. The
 * routing snapshot names it; a voice design is the one job routed under the
 * speech endpoint but sent to its own.
 */
export function falEndpointOf(type: string, params: any): string {
  if (type === "audio_tts" && params?.voice_design) return FAL_ENDPOINTS.voiceDesign;
  const routed = routedModelId(params);
  if (!routed) throw new Error("This job has no routing snapshot. Queue it again.");
  return routed;
}

export function validateImageFingerprints(job: QueueJob, params: any): void {
  for (const reference of params.reference_fingerprints ?? []) {
    const absolute = resolveProjectMediaPath(reference.file_path, job.project_id);
    if (!absolute || !reference.fingerprint || computeFileFingerprint(absolute) !== reference.fingerprint) {
      throw new Error("A reference file changed or disappeared after enqueue.");
    }
  }
}

export function validateWorkerDispatch(type: QueueJob["type"], params: any, backendKind: ProviderKind): void {
  // A job of another type on RunningHub (queued some other way) is refused, never sent.
  if (backendKind === "runninghub" && type !== "image_generate" && type !== "video_generate" && type !== "audio_tts") {
    throw new Error(RUNNINGHUB_REFUSAL);
  }
  if (type === "image_generate" && !params?.folder && !resolveImageDestination(params || {})) {
    throw new Error(IMAGE_DESTINATION_ERROR);
  }
  if (type === "audio_tts") {
    if (backendKind === "fal") {
      if (params.routing?.model_id !== FAL_ENDPOINTS.audioTts) {
        throw new Error(`Queued speech routing model '${params.routing?.model_id}' is not supported by fal.`);
      }
    } else if (
      params.routing?.model_id !== QWEN_TTS_MODEL &&
      !Object.values(COMFY_SPEECH_ENGINES).some((engine) => engine.model_id === params.routing?.model_id)
    ) {
      // Every ComfyUI provider speaks with Qwen3-TTS, Breeze TTS 2 or Drama 3; FAL is the branch above.
      throw new Error(`Queued speech routing model '${params.routing?.model_id}' is not supported by ${backendKind}.`);
    }
  }
  if (type === "audio_generate") {
    if (!["music", "sfx"].includes(params.audio_kind)) {
      throw new Error("Choose music or sfx for audio generation.");
    }
    if (backendKind === "fal") {
      const expected =
        params.audio_kind === "music"
          ? FAL_ENDPOINTS.audioMusic
          : params.source_video_path
            ? FAL_ENDPOINTS.audioSyncSfx
            : FAL_ENDPOINTS.audioSfx;
      if (params.routing?.model_id !== expected) {
        throw new Error("Music/SFX must use their fixed FAL audio endpoint.");
      }
    } else {
      // A job queued for MMAudio before Foley replaced it is refused here, never sent to another model.
      const expected: string[] = params.audio_kind === "music" ? [ACE_MUSIC_MODEL, YUE2_MUSIC_MODEL] : [HUNYUAN_FOLEY_MODEL];
      if (!expected.includes(params.routing?.model_id)) {
        throw new Error(`Queued ${params.audio_kind} routing model '${params.routing?.model_id}' is not supported by ${backendKind}.`);
      }
    }
  }

  const routing = params?.routing;
  if (!routing) throw new Error("This job has no routing snapshot. Queue it again.");

  if (routing.provider !== backendKind) {
    throw new Error(`Queued routing targets '${routing.provider}', but the selected worker is '${backendKind}'.`);
  }

  if (type === "image_generate" && routing.workflow_id) {
    // A still plugin is ComfyUI only and runs the graph it was queued with.
    if (backendKind === "fal" || routing.model_id !== `workflow:${routing.workflow_id}`) {
      throw new Error(`Queued workflow '${routing.workflow_id}' does not match its routing. Queue it again.`);
    }
    return;
  }

  if (type === "image_generate") {
    if (backendKind === "fal") {
      const referenceCount =
        params?.snapshot?.media?.references?.filter((r: any) => r.kind === "image").length ??
        (Array.isArray(params.reference_images) ? params.reference_images.length : 0);
      const expected = referenceCount > 0 ? FAL_ENDPOINTS.imageEdit : FAL_ENDPOINTS.imageTextToImage;
      if (routing.model_id && routing.model_id !== expected) {
        throw new Error(`Queued image routing model '${routing.model_id}' disagrees with its reference count.`);
      }
    } else if (routing.model_id && ![QWEN_STILLS_MODEL, QWEN_STILLS_TURBO_MODEL].includes(routing.model_id)) {
      throw new Error(`Queued image routing model '${routing.model_id}' is not supported by ${backendKind}.`);
    }
  }

  if (type === "video_generate" && routing.workflow_id) {
    // A plugin job runs exactly what it was queued with, on the runtime it names.
    const queued = params.workflow;
    const expected = backendKind === "fal" ? queued?.endpoint : `workflow:${routing.workflow_id}`;
    if (
      queued?.id !== routing.workflow_id ||
      queued?.runtime !== (backendKind === "fal" ? "fal" : "comfyui") ||
      routing.model_id !== expected
    ) {
      throw new Error(`Queued workflow '${routing.workflow_id}' does not match its routing. Queue it again.`);
    }
    return;
  }

  if (type === "video_generate") {
    if (backendKind === "fal") {
      const mode = params?.snapshot?.mode || params?.mode;
      const allowed =
        mode === "Ref2VA" ? [FAL_ENDPOINTS.videoReference] : mode === "T2VA" ? [FAL_ENDPOINTS.videoText] : [FAL_ENDPOINTS.videoFrames];
      if (routing.model_id && !allowed.includes(routing.model_id as any)) {
        throw new Error(`Queued video routing model '${routing.model_id}' disagrees with mode '${mode || "unknown"}'.`);
      }
    } else if (routing.model_id && routing.model_id !== H3_MODEL && routing.model_id !== H3_TURBO_MODEL) {
      throw new Error(`Queued video routing model '${routing.model_id}' is not supported by ${backendKind}.`);
    }
  }
}
