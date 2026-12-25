/**
 * The create bar's Generate requests, without React state.
 *
 * Each function performs the server calls for one step and returns an error
 * message for the bar to show, or null. Routing is never sent: the server
 * resolves it from the selected provider. Generation goes through the same ops
 * the film agent calls (`queueGeneration`), with the click as consent.
 */
import { checkedFetch } from "../../ui/request";
import { queueGeneration } from "../../ui/ops";
import { resolveShotMode, type GeneratorKind } from "@/src/prompt/shot-mode";
import type { VoiceAge, VoiceSex } from "@/src/prompt/voice-traits";
import type { AttachedReference } from "./model";
import type { AudioCreateKind } from "./AudioSettingsPopover";
import type { VoiceLanguage } from "./audio";
import type { ProviderKind } from "./gating";
import type { MusicEngine, SpeechEngine } from "@/src/providers/fixtures";
import { t } from "@/src/i18n";

type StepResult<T = {}> = ({ error: null } & T) | { error: string };

export type AudioOp = "generate_speech" | "generate_voice" | "generate_music" | "generate_sfx";

/**
 * The audio op Send queues for what the bar is set to, and its input: the same
 * generation ops the film agent calls. Speech names its speaker, and the voice
 * is read on the server (the speaker's own, or the project's narrator); a
 * designed voice its language and labels; music and sound their length, seed
 * and source, except where the model reads everything from the prompt
 * (`promptOnly`: Lyria on FAL).
 */
export function audioGenerationRequest(opts: {
  kind: AudioCreateKind;
  prompt: string;
  /** This render on another provider than the selected one; omitted uses the selected. */
  provider?: ProviderKind;
  /** The engine speech and voice design use; qwen sends none. */
  speechEngine: SpeechEngine;
  /** The music engine the chip shows on a ComfyUI provider; omitted on FAL, where music is Lyria 3.5. */
  musicEngine?: MusicEngine;
  speakerId: string | null;
  /** The shot a track lands in. */
  shotId: string | null;
  voice: { name: string; language: VoiceLanguage; sex: VoiceSex | null; age: VoiceAge | null };
  promptOnly: boolean;
  durationS: number;
  /** As typed in the seed box; empty sends none. */
  seed: string;
  instrumental: boolean;
  lyrics: string;
  /** The take a sound follows. */
  sourceTakeId: string | null;
}): { op: AudioOp; input: Record<string, unknown> } {
  if (opts.kind === "speech") {
    return {
      op: "generate_speech",
      input: {
        text: opts.prompt.trim(),
        ...(opts.provider ? { provider: opts.provider } : {}),
        ...(opts.speechEngine !== "qwen" ? { engine: opts.speechEngine } : {}),
        ...(opts.speakerId ? { character: opts.speakerId } : {}),
        ...(opts.shotId ? { shot: opts.shotId } : {}),
      },
    };
  }
  if (opts.kind === "voice") {
    return {
      op: "generate_voice",
      input: {
        description: opts.prompt.trim(),
        language: opts.voice.language,
        ...(opts.provider ? { provider: opts.provider } : {}),
        ...(opts.speechEngine !== "qwen" ? { engine: opts.speechEngine } : {}),
        ...(opts.voice.name.trim() ? { name: opts.voice.name.trim() } : {}),
        ...(opts.voice.sex ? { sex: opts.voice.sex } : {}),
        ...(opts.voice.age ? { age: opts.voice.age } : {}),
      },
    };
  }
  return {
    op: opts.kind === "music" ? "generate_music" : "generate_sfx",
    input: {
      prompt: opts.prompt,
      ...(opts.promptOnly ? {} : { duration_s: opts.durationS }),
      ...(opts.provider ? { provider: opts.provider } : {}),
      ...(opts.kind === "music" && opts.musicEngine ? { engine: opts.musicEngine } : {}),
      ...(opts.seed === "" || opts.promptOnly ? {} : { seed: Number(opts.seed) }),
      ...(opts.promptOnly
        ? {}
        : opts.kind === "music"
          ? { instrumental: opts.instrumental, ...(opts.instrumental ? {} : { lyrics: opts.lyrics }) }
          : opts.sourceTakeId
            ? { source_take_id: opts.sourceTakeId }
            : {}),
      ...(opts.shotId ? { shot_id: opts.shotId } : {}),
    },
  };
}

/** Keep an edited asset prompt as the asset's own, so its next draft is what was sent. */
export async function saveAuthoredReferencePrompt(projectId: string, assetId: string, prompt: string): Promise<void> {
  await checkedFetch(`/api/projects/${projectId}/assets/${assetId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reference_prompt: prompt, reference_prompt_source: "authored" }),
  });
}

/**
 * Create the shot if there is none yet, then move it onto the generator that
 * is showing.
 *
 * The inputs decide the mode, and they are written before the job is queued.
 * `resolveShotMode` is shared with the server, which recomputes the same answer
 * from the same anchors. Under References the anchors are cleared, because a
 * shot cannot be both, and a stale anchor is how a Ref2VA shot acquires an
 * invisible one.
 */
export async function prepareShot(opts: {
  projectId: string;
  shotId: string | null;
  selectedShot: any | null;
  generatorKind: GeneratorKind;
  frameStart: AttachedReference | null;
  frameEnd: AttachedReference | null;
  duration: number;
  shotDescription: string;
  prompt: string;
  /** Called as soon as a new shot exists, so a later failure doesn't lose it. */
  onShotCreated?: (shotId: string) => void;
}): Promise<StepResult<{ shotId: string }>> {
  const frameAnchors =
    opts.generatorKind === "frames"
      ? { start: opts.frameStart?.filePath || null, end: opts.frameEnd?.filePath || null }
      : { start: null, end: null };
  const shotMode = resolveShotMode(opts.generatorKind, frameAnchors);

  let shotId = opts.shotId;
  if (!shotId) {
    const shotRes = await checkedFetch(`/api/projects/${opts.projectId}/shots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        duration_s: opts.duration,
        mode: shotMode,
        description: opts.shotDescription.trim() || null,
        intent: { action: opts.prompt.trim(), frame_anchors: frameAnchors },
      }),
    });
    const shotData = await shotRes.json().catch(() => ({}));
    if (!shotRes.ok || !shotData.shot) {
      return { error: shotData.error || t("queue.couldNotCreateShot") };
    }
    shotId = shotData.shot.id as string;
    opts.onShotCreated?.(shotId);
  }

  /*
    An existing shot is moved onto the generator that is showing. Without this
    the mode and anchors stayed at whatever the shot was created as, so switching
    a Ref2VA shot to Frames and dropping in an opening frame rendered the old
    reference job again.
  */
  await checkedFetch(`/api/projects/${opts.projectId}/shots/${shotId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: shotMode,
      duration_s: opts.duration,
      prompt_override: opts.prompt,
      intent: {
        ...(opts.selectedShot?.intent || {}),
        action: opts.selectedShot?.intent?.action || opts.prompt.trim(),
        frame_anchors: frameAnchors,
      },
    }),
  });

  return { error: null, shotId };
}

/**
 * Attach references staged in the bar to the shot.
 *
 * Only under References: the frames node has two image inputs and no reference
 * slots, so attaching one there would put a label in the prompt the graph cannot
 * honour.
 */
export async function attachStagedReferences(opts: {
  projectId: string;
  shotId: string;
  attachedRefs: AttachedReference[];
  knownProjectImages: any[];
}): Promise<void> {
  let lookupImages = opts.knownProjectImages;
  if (lookupImages.length === 0 && opts.attachedRefs.some((r) => !r.assetId)) {
    try {
      const imgRes = await checkedFetch(`/api/projects/${opts.projectId}/images`);
      const imgData = await imgRes.json();
      if (imgData.images) lookupImages = imgData.images;
    } catch {}
  }

  for (const ref of opts.attachedRefs) {
    const matchedImg = lookupImages.find((img) => img.file_path === ref.filePath || img.id === ref.id);
    const assetId = ref.assetId || matchedImg?.asset_id;
    const assetImageId = ref.id && !ref.synthetic ? ref.id : matchedImg?.id;
    if (assetId) {
      await checkedFetch(`/api/projects/${opts.projectId}/shots/${opts.shotId}/assets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          asset_id: assetId,
          asset_image_id: assetImageId || undefined,
        }),
      });
    } else if (ref.filePath) {
      await checkedFetch(`/api/projects/${opts.projectId}/shots/${opts.shotId}/references`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file_path: ref.filePath,
          ref_kind: ref.kind || "image",
          ref_id: ref.id || undefined,
          label: ref.name || undefined,
        }),
      });
    }
  }
}

export async function queueShotVideo(opts: {
  projectId: string;
  shotId: string;
  prompt: string;
  batchCount: number;
  aspectRatio: string;
  /** The tier on every provider; a FAL plugin sends its own value for it. */
  videoQuality: string;
  generatorKind: GeneratorKind;
  attachedRefs: AttachedReference[];
  /** A speech clip of this shot to render against. */
  guideAudioId?: string | null;
  /** A video workflow plugin id; null renders with the built-in model, which FAL does not have. */
  workflow?: string | null;
  /** MiniMax H3 with the Turbo LoRAs, or at full steps (false); omitted, the project's video_engine. Not on FAL. */
  turbo?: boolean;
  /** This render on another provider than the selected one; omitted uses the selected. */
  provider?: "local" | "modal" | "fal" | "runninghub";
}): Promise<StepResult> {
  const references =
    opts.generatorKind === "references" ? opts.attachedRefs.map((r) => r.filePath).filter((path): path is string => !!path) : [];
  try {
    await queueGeneration(opts.projectId, "generate_videos", {
      shots: [opts.shotId],
      prompt: opts.prompt,
      count: opts.batchCount,
      aspect_ratio: opts.aspectRatio,
      video_quality: opts.videoQuality,
      ...(references.length ? { references } : {}),
      // The bar names its guide audio, or none: a take from the bar never picks one up unseen.
      guide_speech: opts.guideAudioId ?? null,
      ...(opts.workflow ? { workflow: opts.workflow } : {}),
      // The bar sends the model it shows, so the project's default never renders something the chip did not name.
      ...(opts.turbo !== undefined ? { turbo: opts.turbo } : {}),
      ...(opts.provider ? { provider: opts.provider } : {}),
    });
  } catch (error) {
    return { error: (error as Error).message || t("queue.couldNotQueueShot") };
  }
  return { error: null };
}

export async function queueImage(opts: {
  projectId: string;
  targetAssetId: string | null;
  prompt: string;
  batchCount: number;
  aspectRatio: string;
  imageQuality: string;
  fal?: { quality?: "low" | "medium" | "high"; resolution: "1080p" | "2K" };
  attachedRefs: AttachedReference[];
  /** Qwen Image 2.1 Turbo, or at full steps (false); omitted, the project's image_engine. Not on FAL. */
  turbo?: boolean;
  /** A still workflow plugin id; null renders with the built-in model. */
  workflow?: string | null;
  /** This render on another provider than the selected one; omitted uses the selected. */
  provider?: "local" | "modal" | "fal" | "runninghub";
}): Promise<StepResult> {
  const references = opts.attachedRefs.map((r) => r.filePath).filter((path): path is string => !!path);
  try {
    await queueGeneration(opts.projectId, "generate_images", {
      // An asset gets another view beside its stills; without one the still goes to unassigned/.
      targets: [opts.targetAssetId ?? "unassigned"],
      new_view: true,
      prompt: opts.prompt,
      count: opts.batchCount,
      aspect_ratio: opts.aspectRatio,
      /*
        Two vocabularies, two fields. `image_quality` is the Qwen Image tier
        (1080p or 2K) the frame is derived from; GPT Image's low/medium/high is
        `fal_quality`.
      */
      image_quality: opts.imageQuality,
      ...(opts.fal ? { ...(opts.fal.quality ? { fal_quality: opts.fal.quality } : {}), fal_resolution: opts.fal.resolution } : {}),
      /*
        A fresh seed every time. A held seed quietly survived into unrelated
        generations, which made "why does this keep coming out the same" a bug
        nobody could see the cause of.
      */
      seed: Math.floor(Math.random() * 1000000000),
      ...(references.length ? { references } : {}),
      // The bar sends the model it shows, so the project's default never renders something the chip did not name.
      ...(opts.turbo !== undefined ? { turbo: opts.turbo } : {}),
      ...(opts.workflow ? { workflow: opts.workflow } : {}),
      ...(opts.provider ? { provider: opts.provider } : {}),
    });
  } catch (error) {
    // Nothing is cleared until the job is accepted: a rejected call must not look
    // like a queued job that never arrived.
    return { error: (error as Error).message || t("queue.couldNotQueueImage") };
  }
  return { error: null };
}
