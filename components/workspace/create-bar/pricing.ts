import { resolveDuration, type AspectRatio, type ImageQuality, type VideoQuality } from "@/src/media/dims";
import { estimateFalAudioCost, estimateFalImageCost, estimateFalTtsCost, estimateFalVideoCost } from "@/src/providers/fal-cost";
import { FAL_ENDPOINTS, type MusicEngine, type SpeechEngine } from "@/src/providers/fixtures";
import type { GeneratorKind } from "@/src/prompt/shot-mode";
import { t } from "@/src/i18n";
import { audioKindLabel, formatSeconds, type AudioCreateKind } from "./AudioSettingsPopover";
import { qualityLabel } from "./GenerateSettingsPopover";
import type { MeasuredEstimate } from "./hooks";
import { videoQualityOptions, type VideoWorkflowPlugin } from "./video-workflows";

/** What the bar is set to, as far as its price and pills read it. */
export interface CreateBarPriceInput {
  provider: string;
  isAudioMode: boolean;
  isVideoMode: boolean;
  /** The engine speech and voice design use: Qwen3-TTS, Breeze TTS 2 or Drama 3. */
  speechEngine: SpeechEngine;
  /** The engine music uses where a ComfyUI provider renders it: ACE Music Flash or YuE2. */
  musicEngine?: MusicEngine;
  audioKind: AudioCreateKind;
  audioDuration: number;
  audioInstrumental: boolean;
  audioSourceId: string | null;
  promptText: string;
  voicePassage: string;
  projectAspectRatio: AspectRatio;
  projectVideoQuality: VideoQuality;
  imageAspect: AspectRatio;
  imageQuality: ImageQuality;
  duration: number;
  generatorKind: GeneratorKind;
  referenceCount: number;
  attachedReferences: number;
  batchCount: number;
  turbo: boolean;
  videoWorkflow: VideoWorkflowPlugin | null;
  imageWorkflow: VideoWorkflowPlugin | null;
  falImageResolution: "1080p" | "2K";
  falImageQuality: "low" | "medium" | "high";
}

/** Modal and RunningHub are priced from their own measured jobs. */
function isMeasured(provider: string) {
  return provider === "modal" || provider === "runninghub";
}

/*
  The request to forecast: what intake reserves against the project's budget,
  bounded from measured jobs of the same model. Null asks nothing.
*/
export function measuredEstimateKey(input: CreateBarPriceInput): string | null {
  const { provider, isAudioMode, isVideoMode, audioKind } = input;
  if (!isMeasured(provider)) return null;
  if (isAudioMode) {
    return new URLSearchParams(
      audioKind === "speech" || audioKind === "voice"
        ? {
            kind: "speech",
            characters: String(audioKind === "voice" ? input.voicePassage.length : input.promptText.trim().length),
            provider,
            ...(input.speechEngine !== "qwen" ? { engine: input.speechEngine } : {}),
          }
        : {
            kind: audioKind,
            duration_s: String(input.audioDuration),
            provider,
            ...(audioKind === "music" && input.musicEngine ? { engine: input.musicEngine } : {}),
          },
    ).toString();
  }
  return new URLSearchParams({
    kind: isVideoMode ? "video" : "image",
    aspect_ratio: isVideoMode ? input.projectAspectRatio : input.imageAspect,
    quality: isVideoMode ? input.projectVideoQuality : input.imageQuality,
    duration_s: String(resolveDuration(input.duration).requested),
    references: String(isVideoMode && input.generatorKind !== "references" ? 0 : input.referenceCount),
    provider,
    ...(input.turbo ? { turbo: "1" } : {}),
  }).toString();
}

/** Every price and pill the bar shows for its settings. */
export function createBarPrices(input: CreateBarPriceInput, estimateKey: string | null, estimate: MeasuredEstimate | null) {
  const {
    provider,
    isAudioMode,
    isVideoMode,
    audioKind,
    audioDuration,
    batchCount,
    generatorKind,
    projectVideoQuality,
    videoWorkflow,
    imageWorkflow,
  } = input;
  const clip = resolveDuration(input.duration);
  const isFal = provider === "fal";
  const measured = isMeasured(provider);

  // Audio makes one track per request.
  const count = isAudioMode ? 1 : batchCount;
  const measuredPrice =
    estimate?.key !== estimateKey
      ? t("createBar.estimating")
      : estimate?.usd === null || estimate?.usd === undefined
        ? t("createBar.unknownUntilMeasured")
        : `~$${(estimate.usd * count).toFixed(3)}${count > 1 ? ` (x${count})` : ""}`;

  // The tiers this workflow renders, labelled with what it sends.
  const videoQualities = videoQualityOptions(videoWorkflow, provider);
  const videoQualityLabel = videoQualities.find((option) => option.value === projectVideoQuality)?.label ?? projectVideoQuality;
  const falVideo = estimateFalVideoCost({
    modelId: generatorKind === "references" ? FAL_ENDPOINTS.videoReference : FAL_ENDPOINTS.videoFrames,
    durationS: clip.requested,
    resolution: projectVideoQuality,
    referenceCount: generatorKind === "references" ? input.attachedReferences : 0,
  });
  const falImage = estimateFalImageCost({
    aspectRatio: input.imageAspect,
    resolution: input.falImageResolution,
    quality: input.falImageQuality,
    referenceCount: input.attachedReferences,
    modelId: input.attachedReferences > 0 ? FAL_ENDPOINTS.imageEdit : FAL_ENDPOINTS.imageTextToImage,
  });

  // A plugin is priced from its own published rate, never from MiniMax H3's.
  const workflowRate = videoWorkflow?.per_second_usd?.[videoWorkflow.resolutions?.[projectVideoQuality] ?? ""];
  const videoUsd = videoWorkflow
    ? videoWorkflow.runtime === "fal" && workflowRate !== undefined
      ? Number((workflowRate * Math.round(clip.requested)).toFixed(4))
      : null
    : videoQualities.some((option) => option.value === projectVideoQuality)
      ? falVideo.totalUsd
      : null;
  const imageSign = falImage.excludedCharges?.length ? "≥" : "~";

  const falAudioUsd = !isFal
    ? null
    : audioKind === "speech" || audioKind === "voice"
      ? estimateFalTtsCost(audioKind === "voice" ? input.voicePassage.length : input.promptText.length).totalUsd
      : estimateFalAudioCost(audioKind, audioDuration, audioKind === "sfx" && Boolean(input.audioSourceId)).totalUsd;
  // Lyria on FAL reads length, structure and lyrics from the prompt alone.
  const musicPromptOnly = audioKind === "music" && isFal;
  const audioCost =
    provider === "local"
      ? t("createBar.priceLocal")
      : measured
        ? measuredPrice
        : falAudioUsd === null
          ? t("createBar.estimateUnavailable")
          : `~$${falAudioUsd.toFixed(4)}`;
  // Same shape as the image and video pills: what, how long, how. The price stands beside Send alone.
  const audioPill = [
    audioKindLabel(audioKind),
    ...(audioKind === "speech" || audioKind === "voice" || musicPromptOnly ? [] : [formatSeconds(audioDuration)]),
    ...(audioKind === "music" && !musicPromptOnly ? [input.audioInstrumental ? t("audio.instrumental") : t("audio.lyrics")] : []),
  ].join(" · ");

  // The price of what Send would queue, shown beside it and in the settings popover.
  const batchNote = batchCount > 1 ? ` (x${batchCount})` : "";
  const generatePrice = isAudioMode
    ? audioCost
    : measured
      ? (isVideoMode && videoWorkflow) || imageWorkflow
        ? t("createBar.unknownUntilMeasured")
        : measuredPrice
      : isVideoMode
        ? videoUsd !== null
          ? `~$${(videoUsd * batchCount).toFixed(2)}${batchNote}`
          : videoWorkflow
            ? t("createBar.costUnknown")
            : t("createBar.estimateUnavailable")
        : falImage.totalUsd !== null
          ? `${imageSign}$${(falImage.totalUsd * batchCount).toFixed(3)}${batchNote}`
          : t("createBar.estimateUnavailable");

  const settingsPill = isVideoMode
    ? isFal
      ? `${generatorKind === "references" ? t("createBar.refs") : t("createBar.frames")} · ${clip.requested}s · ${videoQualityLabel}`
      : `${generatorKind === "frames" ? t("createBar.frames") : t("createBar.refs")} · ${clip.requested}s · ${input.projectAspectRatio} · x${batchCount}`
    : isFal
      ? `${t(`quality.${input.falImageQuality}`)} · ${qualityLabel(input.falImageResolution)}`
      : `${input.imageAspect} · ${qualityLabel(input.imageQuality)} · x${batchCount}`;

  // Beside Send, as the settings popover states it: this computer's work is free, every provider its own forecast.
  const sendPrice =
    provider === "local" ? t("createBar.priceLocal") : measured || isFal ? generatePrice : t("createBar.estimateUnavailable");

  return { videoQualities, musicPromptOnly, audioCost, audioPill, generatePrice, settingsPill, sendPrice };
}
