import { resolveFalImageDimensions } from "../media/dims";
import {
  AUDIO_GENERATION,
  FAL_BIREFNET_VIDEO_FIXTURE,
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
