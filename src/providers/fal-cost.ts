import { clampDuration, DEFAULT_DURATION_S, resolveFalImageDimensions } from "../media/dims";
import {
  AUDIO_GENERATION,
  FAL_BIREFNET_VIDEO_FIXTURE,
  FAL_ENDPOINTS,
  FAL_H3_FRAME_VIDEO_FIXTURE,
  FAL_H3_REFERENCE_VIDEO_FIXTURE,
  FAL_H3_TEXT_VIDEO_FIXTURE,
  FAL_QWEN_TTS_FIXTURE,
  FAL_SUNBURST_IMAGE_EDIT_FIXTURE,
  FAL_SUNBURST_TEXT_TO_IMAGE_FIXTURE,
  FAL_SYNC_SFX_FIXTURE,
} from "./fixtures";
import { formatRate, formatUsd } from "./money";

/*
  What FAL publishes a request will cost, before it is sent. The app prices the
  bar with these and the server checks the budget with them, so both say the
  same figure.
*/

/** MiniMax H3 Reference to Video (minimax/h3/reference-to-video). */
export const FAL_H3_REF2V_RATE_PER_SECOND: Record<"480p" | "768p" | "2K", number> = {
  "480p": FAL_H3_REFERENCE_VIDEO_FIXTURE.pricing.rates["480p"],
  "768p": FAL_H3_REFERENCE_VIDEO_FIXTURE.pricing.rates["768p"],
  "2K": FAL_H3_REFERENCE_VIDEO_FIXTURE.pricing.rates["2K"],
};

/**
 * The FAL H3 rate tier of a video quality or a job's recorded resolution
 * ("480P", "768P", and "2K" from jobs queued before 2K was dropped).
 */
export function resolveFalVideoResolution(value?: string | null): "480p" | "768p" | "2K" {
  const tier = value?.toLowerCase();
  return tier === "480p" ? "480p" : tier === "2k" ? "2K" : "768p";
}

/** The value FAL's H3 endpoints take for a recorded tier. */
export function falH3ResolutionParam(value?: string | null): "480P" | "768P" | "2K" {
  return ({ "480p": "480P", "768p": "768P", "2K": "2K" } as const)[resolveFalVideoResolution(value)];
}

/**
 * The resolution tier actually submitted to FAL for a project image quality.
 *
 * `dims.ts` IMAGE_QUALITIES is `["1080p", "2K"]`, matching the two FAL image
 * resolution tiers.
 */
export function resolveFalImageResolution(imageQuality?: string | null): "1080p" | "2K" {
  return imageQuality === "2K" || imageQuality === "2k" ? "2K" : "1080p";
}

export interface RateProvenance {
  rateSource: string;
  retrievalDate: string;
  verified: boolean;
}

export interface FalCostEstimate {
  totalUsd: number | null;
  breakdown: string;
  provenance: RateProvenance;
  excludedCharges?: string[];
}

export type FalVideoCostEstimate = FalCostEstimate;
export type FalImageCostEstimate = FalCostEstimate;

export interface FalImageCostParams {
  modelId?: string;
  aspectRatio?: string;
  resolution?: "1080p" | "2K" | string;
  quality?: "low" | "medium" | "high" | string;
  referenceCount?: number;
}

/**
 * Estimate FAL Sunburst image generation cost.
 *
 * Use FAL's published canonical output cost for the submitted size and quality.
 * The edit page publishes the same table as text-to-image, so it prices the
 * output only: one input image makes the figure a floor, not a total. More
 * inputs are token-metered, so without their token count the total is
 * unavailable.
 */
export function estimateFalImageCost(params?: FalImageCostParams): FalImageCostEstimate {
  const res = resolveFalImageResolution(params?.resolution);
  const qual = params?.quality === "high" ? "high" : params?.quality === "medium" ? "medium" : "low";
  const refCount = Math.max(0, params?.referenceCount ?? 0);
  const isEdit = params?.modelId ? params.modelId.includes("edit") : refCount > 0;
  const fixture = isEdit ? FAL_SUNBURST_IMAGE_EDIT_FIXTURE : FAL_SUNBURST_TEXT_TO_IMAGE_FIXTURE;
  const provenance: RateProvenance = {
    rateSource: fixture.docUrl,
    retrievalDate: fixture.retrievalDate,
    verified: Boolean(fixture.pricing.verified) && !(isEdit && refCount > 0),
  };
  const dimensions = resolveFalImageDimensions(params?.aspectRatio || "16:9", res);
  const size = `${Math.max(dimensions.width, dimensions.height)}x${Math.min(dimensions.width, dimensions.height)}`;
  const example = fixture.pricing.examples?.find((entry) => entry.size === size && entry.quality === qual);
  if (!example) {
    return {
      totalUsd: null,
      breakdown: `Estimate unavailable — no published FAL Sunburst price for ${dimensions.width}x${dimensions.height}, ${qual} quality`,
      provenance,
    };
  }

  if (isEdit && refCount > 1) {
    return {
      totalUsd: null,
      breakdown: `Estimate unavailable — ${refCount} image inputs have variable token usage`,
      provenance,
      excludedCharges: ["additional image-input tokens"],
    };
  }
  const totalUsd = Math.ceil((example.costUsd - Number.EPSILON) * 10_000) / 10_000;
  let breakdown = `${dimensions.width}x${dimensions.height} ${qual}: $${example.costUsd.toFixed(5)} published canonical cost`;
  if (isEdit && refCount === 1) breakdown += " plus the input image's tokens, which FAL does not publish per image";
  breakdown += `; rounded up to $0.0001. Actual token usage may vary.`;

  return {
    totalUsd,
    breakdown,
    provenance,
    ...(isEdit && refCount === 1 ? { excludedCharges: ["input image tokens"] } : {}),
  };
}

export interface FalVideoCostParams {
  modelId?: string;
  durationS?: number;
  resolution?: "480p" | "768p" | "2K" | string;
  referenceCount?: number;
}

export function estimateFalVideoCost(params?: FalVideoCostParams): FalVideoCostEstimate {
  const h3 = [FAL_ENDPOINTS.videoReference, FAL_ENDPOINTS.videoFrames, FAL_ENDPOINTS.videoText] as string[];
  if (params?.modelId && !h3.includes(params.modelId)) {
    // Never price another model at MiniMax H3 rates; a workflow plugin carries its own price.
    return {
      totalUsd: null,
      breakdown: `Estimate unavailable: no MiniMax H3 rate applies to ${params.modelId}`,
      provenance: { rateSource: "", retrievalDate: "", verified: false },
    };
  }
  const isRef2V = params?.modelId ? params.modelId.includes("reference-to-video") : true;
  const duration = clampDuration(params?.durationS ?? DEFAULT_DURATION_S);
  const res = resolveFalVideoResolution(params?.resolution);
  const fixture = isRef2V
    ? FAL_H3_REFERENCE_VIDEO_FIXTURE
    : params?.modelId === FAL_ENDPOINTS.videoText
      ? FAL_H3_TEXT_VIDEO_FIXTURE
      : FAL_H3_FRAME_VIDEO_FIXTURE;
  const isVerified = Boolean(fixture.pricing.verifiedRates?.[res]);
  const provenance: RateProvenance = {
    rateSource: fixture.docUrl,
    retrievalDate: fixture.retrievalDate,
    verified: isVerified,
  };
  const refCount = Math.max(0, params?.referenceCount ?? 0);
  const excludedCharges: string[] = [];

  if (!isVerified) {
    let breakdown = `Estimate unavailable — unverified rate for ${isRef2V ? "H3 Ref2V" : "H3"} @ ${res} (rates as of ${fixture.retrievalDate})`;
    return {
      totalUsd: null,
      breakdown,
      provenance,
      ...(excludedCharges.length > 0 ? { excludedCharges } : {}),
    };
  }

  const rate = isRef2V ? FAL_H3_REF2V_RATE_PER_SECOND[res] : Number(fixture.pricing.rates[res]);
  const includedRefs = Number(fixture.pricing.rates.includedFreeImageRefs || 0);
  const additionalRefRate = Number(fixture.pricing.rates.additionalImageRefRate || 0);
  const billableRefs = isRef2V ? Math.max(0, refCount - includedRefs) : 0;
  const totalUsd = Number((duration * rate + billableRefs * additionalRefRate).toFixed(4));
  let breakdown = `${duration}s x ${formatRate(rate)} @ ${res} (rates as of ${fixture.retrievalDate})`;
  if (isRef2V && refCount > 0)
    breakdown += ` + ${billableRefs} image ref${billableRefs === 1 ? "" : "s"} beyond ${includedRefs} free x ${formatUsd(additionalRefRate)}`;
  return {
    totalUsd,
    breakdown,
    provenance,
    ...(excludedCharges.length > 0 ? { excludedCharges } : {}),
  };
}

export function estimateFalTtsCost(characterCount: number): FalCostEstimate {
  const count = Math.max(0, Math.trunc(characterCount));
  const rate = Number(FAL_QWEN_TTS_FIXTURE.pricing.rates.perThousandCharacters);
  return {
    totalUsd: Number(((count / 1000) * rate).toFixed(4)),
    breakdown: `${count} characters x ${formatUsd(rate)} per 1,000 characters`,
    provenance: {
      rateSource: FAL_QWEN_TTS_FIXTURE.docUrl,
      retrievalDate: FAL_QWEN_TTS_FIXTURE.retrievalDate,
      verified: true,
    },
  };
}

/**
 * Music on FAL (Lyria) is one price a generation; text SFX (MMAudio) is billed by
 * the second; sound for a take (Hunyuan Foley) by the 10 seconds of video, counted
 * per started block so the estimate never falls short.
 */
export function estimateFalAudioCost(kind: "music" | "sfx", durationS: number, synced = false): FalCostEstimate {
  const fixture = synced && kind === "sfx" ? FAL_SYNC_SFX_FIXTURE : AUDIO_GENERATION[kind].fixture;
  const provenance = { rateSource: fixture.docUrl, retrievalDate: fixture.retrievalDate, verified: true };
  const rates = fixture.pricing.rates;
  if (rates.perGeneration !== undefined)
    return { totalUsd: Number(rates.perGeneration), breakdown: `${formatUsd(Number(rates.perGeneration))} per generation`, provenance };
  const valid = Number.isFinite(durationS) && durationS > 0;
  if (rates.perTenSeconds !== undefined) {
    const blocks = Math.ceil(durationS / 10 - 1e-9);
    return {
      totalUsd: valid ? Number((blocks * Number(rates.perTenSeconds)).toFixed(4)) : null,
      breakdown: `${blocks} x 10 s x ${formatUsd(Number(rates.perTenSeconds))}`,
      provenance,
    };
  }
  const rate = Number(rates.perSecond);
  return {
    totalUsd: valid ? Math.ceil(durationS * rate * 10_000 - 1e-9) / 10_000 : null,
    breakdown: `${durationS}s x ${formatRate(rate)}`,
    provenance,
  };
}

/** BiRefNet on FAL bills compute seconds, which are not known before the run: the estimate is always unknown. */
export function estimateFalBackgroundRemovalCost(): FalCostEstimate {
  const rate = Number(FAL_BIREFNET_VIDEO_FIXTURE.pricing.rates.perComputeSecond);
  return {
    totalUsd: null,
    breakdown: `Unknown before the run: ${formatUsd(rate)} per compute second`,
    provenance: { rateSource: FAL_BIREFNET_VIDEO_FIXTURE.docUrl, retrievalDate: FAL_BIREFNET_VIDEO_FIXTURE.retrievalDate, verified: true },
  };
}
