/**
 * What generation costs, said out loud in the log as it is spent.
 *
 * Modal exposes no billing or usage API, and its own dashboard is the better
 * place to reconcile an invoice. What the log carries is which of our actions
 * bought which seconds:
 *
 *   A Modal job      the GPU seconds the durable call timed across its
 *                    attempts (see queue/modal-cost.ts), at the container rate
 *   Idle             the container awake with nothing to do after a job: the
 *                    scale-down window, or the gap before the next job. Timed
 *                    here, so an estimate
 *   A FAL job        FAL's published rate for what was submitted, an estimate
 *
 * Each Modal line is seconds x rate = cost, so the arithmetic is visible. The
 * rate is Modal's published GPU rate plus CPU and memory at a usage profile
 * read off the dashboard (below), so it can be checked term by term.
 */
import {
  FAL_SUNBURST_IMAGE_EDIT_FIXTURE,
  FAL_SUNBURST_TEXT_TO_IMAGE_FIXTURE,
  FAL_H3_REFERENCE_VIDEO_FIXTURE,
  FAL_H3_FRAME_VIDEO_FIXTURE,
  FAL_H3_TEXT_VIDEO_FIXTURE,
  FAL_QWEN_TTS_FIXTURE,
  FAL_BIREFNET_VIDEO_FIXTURE,
  FAL_SYNC_SFX_FIXTURE,
  FAL_ENDPOINTS,
  AUDIO_GENERATION,
} from "./providers/fixtures";
import { resolveFalImageDimensions, clampDuration, DEFAULT_DURATION_S, H3_FPS } from "./comfy/dims";
import type Database from 'better-sqlite3';

/** Headroom over the scaled bound for run-to-run variance in measured GPU time. */
export const MODAL_ESTIMATE_MARGIN = 1.1;
/** How many recent measured jobs of one model a Modal estimate reads. */
export const MODAL_ESTIMATE_SAMPLES = 50;

/*
  A Modal forecast from measured jobs of the same model, never from a guessed rate.

  Work is the generated pixel volume: width x height, times duration for video,
  times (1 + image references), since each reference adds conditioning tokens
  of at most one more output's worth. Diffusion cost grows with that work at
  most quadratically (attention), and never shrinks when it grows, so a
  measured job bounds any job of equal or smaller work at its own cost, and a
  larger job at cost x (work ratio)^2. The tightest bound wins, with a margin.
  Projects share the history: the model, frame and GPU set the cost, not the project.
*/
/** The GPU label of a job's last attempt; attempts from before GPU reporting read as RTX PRO 6000. */
function attemptGpuLabel(gpuAttemptsJson: string | null): string | null {
  try {
    const attempts = JSON.parse(gpuAttemptsJson ?? "[]") as Array<{ gpu?: string }>;
    return modalGpuRate(attempts.at(-1)?.gpu)?.label ?? null;
  } catch {
    return modalGpuRate(undefined)?.label ?? null;
  }
}

export function estimateModalFromHistory(db: Database.Database, type: string, params: HistoryWork): HistoryEstimate {
  return estimateFromHistory(db, 'modal', type, params);
}

type HistoryWork = {
  width?: number; height?: number; duration_s?: number; reference_images?: unknown[]; text?: string;
  routing?: { model_id?: string };
};
type HistoryEstimate = { totalUsd: number | null; sampleCount: number; basis: 'estimated'; reason: string };

/** Providers priced from their own measured jobs: Modal by GPU seconds, RunningHub by the credits each task reported. */
export type MeasuredProvider = 'modal' | 'runninghub';
export const measuredOn = (provider: string | null | undefined): provider is MeasuredProvider => provider === 'modal' || provider === 'runninghub';
const PROVIDER_NAME: Record<MeasuredProvider, string> = { modal: 'Modal', runninghub: 'RunningHub' };
/** What a measured job's cost leaves out: Modal's boot and idle are recorded apart; RunningHub bills model loading inside the task. */
const EXCLUDES: Record<MeasuredProvider, string> = { modal: ' Excludes container boot and idle; not a guaranteed ceiling.', runninghub: ' Includes model loading; not a guaranteed ceiling.' };

/**
 * The same bound for both providers. Modal's samples are only those on the GPU
 * the deployment runs now; RunningHub's tier is fixed (24 GB), so all count.
 */
export function estimateFromHistory(db: Database.Database, provider: MeasuredProvider, type: string, params: HistoryWork): HistoryEstimate {
  if (type === 'audio_tts' || type === 'audio_generate') return estimateAudioFromHistory(db, provider, type, params);
  const name = PROVIDER_NAME[provider];
  const work = (width: number, height: number, duration: number | null, refs: number) =>
    width * height * (duration && duration > 0 ? duration : 1) * (1 + refs);
  const refs = params.reference_images?.length ?? 0;
  if (!params.width || !params.height) {
    return { totalUsd: null, sampleCount: 0, basis: 'estimated', reason: `Dimensions are unknown, so no measured ${name} job can bound this one.` };
  }
  const target = work(params.width, params.height, params.duration_s ?? null, refs);
  /*
    Only jobs on the GPU the deployment runs now: the newest measured Modal
    job says which one that is. A benchmark on a dearer GPU would otherwise
    stay the most expensive sample of its work and inflate every forecast.
  */
  const newest = provider === 'modal' ? db.prepare(`SELECT gpu_attempts_json FROM jobs WHERE status = 'done' AND cost_basis = 'measured'
    AND json_extract(params_json, '$.routing.provider') = 'modal' AND gpu_attempts_json IS NOT NULL
    ORDER BY finished_at DESC, id DESC LIMIT 1`).get() as { gpu_attempts_json: string } | undefined : undefined;
  const currentGpu = attemptGpuLabel(newest?.gpu_attempts_json ?? null);
  const rows = (db.prepare(`SELECT cost_usd, gpu_attempts_json,
      json_extract(params_json, '$.width') AS width, json_extract(params_json, '$.height') AS height,
      json_extract(params_json, '$.duration_s') AS duration_s,
      json_extract(params_json, '$.promptGraph."30".class_type') AS graph_node,
      json_extract(params_json, '$.promptGraph."30".inputs.length') AS graph_frames,
      COALESCE(json_array_length(params_json, '$.reference_images'), 0) AS refs
    FROM jobs WHERE type = ? AND status = 'done'
    AND cost_basis = 'measured' AND cost_usd IS NOT NULL AND cost_usd >= 0
    AND json_extract(params_json, '$.routing.provider') = ?
    AND json_extract(params_json, '$.routing.model_id') = ?
    AND json_extract(params_json, '$.width') > 0 AND json_extract(params_json, '$.height') > 0
    ORDER BY created_at DESC, id DESC LIMIT ?`).all(type, provider, params.routing?.model_id ?? '', MODAL_ESTIMATE_SAMPLES) as
    Array<{ cost_usd: number; gpu_attempts_json: string | null; width: number; height: number; duration_s: number | null;
      graph_node: string | null; graph_frames: number | null; refs: number }>)
    .filter((row) => provider !== 'modal' || attemptGpuLabel(row.gpu_attempts_json) === currentGpu);
  if (!rows.length) {
    return { totalUsd: null, sampleCount: 0, basis: 'estimated',
      reason: `No measured ${name} job of this model (${params.routing?.model_id ?? 'unknown model'}) exists yet${provider === 'modal' ? ' on the current GPU' : ''}; run one draft to price the rest.` };
  }
  // Same work, different runs: the most expensive one is the sample.
  const byWork = new Map<number, number>();
  for (const row of rows) {
    /*
      A MiniMax H3 job's work is the frames its graph rendered. A speech-guided
      take once recorded a longer duration_s than its graph rendered, and a
      sample that claims more work than it did would bound new work too low.
    */
    const rendered = row.graph_node?.startsWith('MiniMaxH3') && row.graph_frames && row.graph_frames > 0
      ? row.graph_frames / H3_FPS : row.duration_s;
    const key = work(row.width, row.height, rendered, row.refs);
    byWork.set(key, Math.max(byWork.get(key) ?? 0, row.cost_usd));
  }
  let best: { bound: number; scaled: boolean } | null = null;
  for (const [sampleWork, cost] of byWork) {
    const ratio = target / sampleWork;
    const bound = ratio <= 1 ? cost : cost * ratio * ratio;
    if (!best || bound < best.bound) best = { bound, scaled: ratio > 1 };
  }
  return {
    // Rounded up to 1/100 cent; the epsilon keeps float noise (0.13 x 1.1) from adding one.
    totalUsd: Math.ceil(best!.bound * MODAL_ESTIMATE_MARGIN * 10_000 - 1e-9) / 10_000,
    sampleCount: rows.length, basis: 'estimated',
    reason: `Bounded from ${rows.length} measured ${name} job${rows.length === 1 ? '' : 's'} of this model${best!.scaled ? ', scaled up for larger frames, a longer clip or more references' : ''}, plus ${Math.round((MODAL_ESTIMATE_MARGIN - 1) * 100)}% margin.${EXCLUDES[provider]}`,
  };
}

/**
 * Audio has no frame, so its work is what it makes: seconds of music or sound,
 * characters of speech. The bound is the same as for pictures — equal or less
 * work at its measured cost, more at cost × (work ratio)², plus the margin —
 * from the model's measured jobs on the provider (Modal's on the current GPU).
 */
function estimateAudioFromHistory(db: Database.Database, provider: MeasuredProvider, type: 'audio_tts' | 'audio_generate', params: {
  duration_s?: number; text?: string; routing?: { model_id?: string };
}): { totalUsd: number | null; sampleCount: number; basis: 'estimated'; reason: string } {
  const unitsOf = (row: { duration_s: number | null; text: string | null }) =>
    type === 'audio_tts' ? (row.text ?? '').length : row.duration_s ?? 0;
  const target = unitsOf({ duration_s: params.duration_s ?? null, text: params.text ?? null });
  const name = PROVIDER_NAME[provider];
  if (!(target > 0)) return { totalUsd: null, sampleCount: 0, basis: 'estimated', reason: `The length of this audio is unknown, so no measured ${name} job can bound it.` };
  const newest = provider === 'modal' ? db.prepare(`SELECT gpu_attempts_json FROM jobs WHERE status = 'done' AND cost_basis = 'measured'
    AND json_extract(params_json, '$.routing.provider') = 'modal' AND gpu_attempts_json IS NOT NULL
    ORDER BY finished_at DESC, id DESC LIMIT 1`).get() as { gpu_attempts_json: string } | undefined : undefined;
  const currentGpu = attemptGpuLabel(newest?.gpu_attempts_json ?? null);
  const rows = (db.prepare(`SELECT cost_usd, gpu_attempts_json, json_extract(params_json, '$.duration_s') AS duration_s,
      json_extract(params_json, '$.text') AS text
    FROM jobs WHERE type = ? AND status = 'done' AND cost_basis = 'measured' AND cost_usd IS NOT NULL AND cost_usd >= 0
    AND json_extract(params_json, '$.routing.provider') = ?
    AND json_extract(params_json, '$.routing.model_id') = ?
    ORDER BY created_at DESC, id DESC LIMIT ?`).all(type, provider, params.routing?.model_id ?? '', MODAL_ESTIMATE_SAMPLES) as
    Array<{ cost_usd: number; gpu_attempts_json: string | null; duration_s: number | null; text: string | null }>)
    .filter((row) => (provider !== 'modal' || attemptGpuLabel(row.gpu_attempts_json) === currentGpu) && unitsOf(row) > 0);
  if (!rows.length) return { totalUsd: null, sampleCount: 0, basis: 'estimated', reason: `No measured ${name} job of this model exists yet.` };
  let best: number | null = null;
  for (const row of rows) {
    const ratio = target / unitsOf(row);
    const bound = ratio <= 1 ? row.cost_usd : row.cost_usd * ratio * ratio;
    if (best === null || bound < best) best = bound;
  }
  return {
    totalUsd: Math.ceil(best! * MODAL_ESTIMATE_MARGIN * 10_000 - 1e-9) / 10_000,
    sampleCount: rows.length, basis: 'estimated',
    reason: `Bounded from ${rows.length} measured ${name} job${rows.length === 1 ? '' : 's'} of this model, plus ${Math.round((MODAL_ESTIMATE_MARGIN - 1) * 100)}% margin.${EXCLUDES[provider]}`,
  };
}

/** NVIDIA RTX PRO 6000 Blackwell, Modal list rate ($0.000842/s). The GPU we run. */
export const GPU_RATE_PER_SECOND = 0.000842;

/** Modal's published component rates, the other two things a GPU container bills. */
export const CPU_RATE_PER_CORE_SECOND = 0.0000131;
export const MEMORY_RATE_PER_GIB_SECOND = 0.00000222;

/**
 * What the container actually uses, which is what it actually bills.
 *
 * Modal bills `max(reserved, used)`. We set neither `cpu=` nor `memory=` on the
 * GPU class, so the reservation is Modal's default floor - 0.125 cores and 128
 * MiB - and every second of real work is far above it. The billed quantity is
 * therefore usage, and usage is what these two numbers are.
 *
 * Read off the Modal dashboard for the container during a video generation,
 * 2026-08-22 22:42 EDT, one container (`max_containers=1`; the "running calls"
 * figure counts concurrent inputs into it, not containers):
 *
 *   CPU      used 2.36 cores    reserved 0.13 cores
 *   Memory   used 53.50 GiB     reserved 128.00 MiB
 *
 * Which prices out at:
 *
 *   CPU      2.36  x $0.0000131 = $0.0000309/s
 *   Memory   53.50 x $0.00000222 = $0.0001188/s
 *   GPU                            $0.000842/s
 *   all-in                         $0.000992/s
 *
 * That is the number this replaces a flat allowance with. The old
 * CONTAINER_RATE_PER_SECOND was $0.00024, inferred from two balance readings
 * rounded to the cent; this is Modal's own published rates multiplied by Modal's
 * own usage readings, and it lands at $0.00015 for the same two components. The
 * balance calibration put the all-in rate near $0.00108/s and this puts it at
 * $0.000992/s, which is inside what a +/-0.5c reading on a 60-second run can
 * tell apart - so the two agree, and this one can be checked term by term.
 *
 * Still an estimate, and still labelled one: usage moves with the job. A Qwen
 * still holds less than an H3 video does, and the profile here is the video, so
 * a 3-second image is slightly overstated - by a fraction of a cent on a job
 * that costs a third of one.
 *
 * Recalibrate by reading the same two panels during a generation.
 */
export const BILLED_CPU_CORES = 2.36;
export const BILLED_MEMORY_GIB = 53.5;

export const CPU_RATE_PER_SECOND = CPU_RATE_PER_CORE_SECOND * BILLED_CPU_CORES;
export const MEMORY_RATE_PER_SECOND = MEMORY_RATE_PER_GIB_SECOND * BILLED_MEMORY_GIB;

/**
 * `scaledown_window` on the Modal class - must match
 * GPU_SCALEDOWN_WINDOW_SECONDS in modal/valryn_h3/config.py.
 */
/*
  Thirty seconds, and the ten-second version is a reversal worth recording.

  Ten was chosen to avoid paying a tail on an empty queue, and the tail it saves
  is real: 20s x $0.000992 is about 2c per idle stretch. What it risks is far
  larger. Between two jobs the worker must download the finished media, run
  ffmpeg for a poster frame and insert the row before its next 1.5s tick reaches
  the backend; on a 15s 768p clip that can exceed ten seconds. The container
  then goes, and the next job pays a cold boot plus a 30-60s reload of a 19.5 GB
  checkpoint - 3-6c of GPU to save 2c of idle, and slower besides.

  This is not measured either way. Thirty is the value the cost model was
  calibrated against and the safer side of an unmeasured trade.
*/
export const SCALEDOWN_WINDOW_S = 30;

/** What a second of this container costs: GPU, CPU and memory together. */
export const BILLED_RATE_PER_SECOND =
  GPU_RATE_PER_SECOND + CPU_RATE_PER_SECOND + MEMORY_RATE_PER_SECOND;

/** Format dollar amounts cleanly (e.g. $0.0006, $0.157, $1.25) */
export function formatUsd(usd: number): string {
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(4)}`;
}

/** A per-second rate, at the precision the smallest of them needs. */
export function formatRate(usdPerSecond: number): string {
  return `$${usdPerSecond.toFixed(6)}/s`;
}

/**
 * The arithmetic, spelled out, term by term:
 *
 *   `212.7s x ($0.000842/s GPU + $0.000031/s CPU + $0.000119/s RAM)`
 *
 * Showing the multiplication rather than the product alone is the point, and
 * showing the three components rather than their sum is the rest of it: a single
 * blended rate cannot be checked against anything, while each of these is a
 * published Modal rate times a quantity read off Modal's own dashboard.
 */
export function costBreakdown(seconds: number): string {
  const s = Math.max(0, seconds);
  return (
    `${s.toFixed(1)}s x ${formatRate(BILLED_RATE_PER_SECOND)}` +
    ` (GPU ${formatRate(GPU_RATE_PER_SECOND).replace("/s", "")}` +
    ` + CPU ${formatRate(CPU_RATE_PER_SECOND).replace("/s", "")}` +
    ` + RAM ${formatRate(MEMORY_RATE_PER_SECOND).replace("/s", "")})`
  );
}

/**
 * The headline of a finished job's cost line: what it is, what it cost, and
 * for a video how long the clip is and what each second of it cost.
 * `Video · $0.187 · 5.2s clip · $0.036/s`.
 */
export function jobCostTitle(label: string, usd: number | null, clipSeconds?: number | null): string {
  if (usd === null) return `${label} · cost unavailable`;
  const parts = [label, formatUsd(usd)];
  if (clipSeconds && clipSeconds > 0) {
    parts.push(`${Number(clipSeconds.toFixed(1))}s clip`, `${formatUsd(usd / clipSeconds)}/s`);
  }
  return parts.join(" · ");
}

export function costOf(seconds: number): number {
  return Math.max(0, seconds) * BILLED_RATE_PER_SECOND;
}

/**
 * Modal's published per-second rates for the GPUs a deployment can target
 * (VALRYN_GPU in modal/valryn_h3/runtime.py), matched against the device name
 * the container reports (`torch.cuda.get_device_name`, e.g. "NVIDIA B200").
 */
export const MODAL_GPU_RATES: ReadonlyArray<{ match: RegExp; label: string; rate: number }> = [
  { match: /RTX PRO 6000/i, label: "RTX PRO 6000", rate: GPU_RATE_PER_SECOND },
  { match: /\bB200\b/i, label: "B200", rate: 0.001736 },
];

/**
 * The GPU rate for a reported device. No name means the attempt predates GPU
 * reporting, when RTX PRO 6000 was the only GPU the container could run on. A
 * name that matches no published rate is unknown: `null`, never a guess.
 */
export function modalGpuRate(gpu?: string | null): { label: string; rate: number } | null {
  if (!gpu) return MODAL_GPU_RATES[0];
  return MODAL_GPU_RATES.find((entry) => entry.match.test(gpu)) ?? null;
}

/** Container seconds on a reported GPU, at that GPU's rate plus CPU and memory. */
export function costOnGpu(seconds: number, gpu?: string | null): number | null {
  const gpuRate = modalGpuRate(gpu);
  if (!gpuRate) return null;
  return Math.max(0, seconds) * (gpuRate.rate + CPU_RATE_PER_SECOND + MEMORY_RATE_PER_SECOND);
}

/** `costBreakdown` on a reported GPU, naming it; null when the GPU has no known rate. */
export function costBreakdownOnGpu(seconds: number, gpu?: string | null): string | null {
  const gpuRate = modalGpuRate(gpu);
  if (!gpuRate) return null;
  const s = Math.max(0, seconds);
  const total = gpuRate.rate + CPU_RATE_PER_SECOND + MEMORY_RATE_PER_SECOND;
  return (
    `${s.toFixed(1)}s x ${formatRate(total)}` +
    ` (${gpuRate.label} ${formatRate(gpuRate.rate).replace("/s", "")}` +
    ` + CPU ${formatRate(CPU_RATE_PER_SECOND).replace("/s", "")}` +
    ` + RAM ${formatRate(MEMORY_RATE_PER_SECOND).replace("/s", "")})`
  );
}

// ---------------------------------------------------------------------------
// FAL.AI Pricing & Estimates
// ---------------------------------------------------------------------------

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
    return { totalUsd: null, breakdown: `Estimate unavailable: no MiniMax H3 rate applies to ${params.modelId}`, provenance: { rateSource: "", retrievalDate: "", verified: false } };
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
  if (isRef2V && refCount > 0) breakdown += ` + ${billableRefs} image ref${billableRefs === 1 ? "" : "s"} beyond ${includedRefs} free x ${formatUsd(additionalRefRate)}`;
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
export function estimateFalAudioCost(kind: 'music' | 'sfx', durationS: number, synced = false): FalCostEstimate {
  const fixture = synced && kind === 'sfx' ? FAL_SYNC_SFX_FIXTURE : AUDIO_GENERATION[kind].fixture;
  const provenance = { rateSource: fixture.docUrl, retrievalDate: fixture.retrievalDate, verified: true };
  const rates = fixture.pricing.rates;
  if (rates.perGeneration !== undefined) return { totalUsd: Number(rates.perGeneration), breakdown: `${formatUsd(Number(rates.perGeneration))} per generation`, provenance };
  const valid = Number.isFinite(durationS) && durationS > 0;
  if (rates.perTenSeconds !== undefined) {
    const blocks = Math.ceil(durationS / 10 - 1e-9);
    return { totalUsd: valid ? Number((blocks * Number(rates.perTenSeconds)).toFixed(4)) : null,
      breakdown: `${blocks} x 10 s x ${formatUsd(Number(rates.perTenSeconds))}`, provenance };
  }
  const rate = Number(rates.perSecond);
  return { totalUsd: valid ? Math.ceil(durationS * rate * 10_000 - 1e-9) / 10_000 : null,
    breakdown: `${durationS}s x ${formatRate(rate)}`, provenance };
}

/** BiRefNet on FAL bills compute seconds, which are not known before the run: the estimate is always unknown. */
export function estimateFalBackgroundRemovalCost(): FalCostEstimate {
  const rate = Number(FAL_BIREFNET_VIDEO_FIXTURE.pricing.rates.perComputeSecond);
  return { totalUsd: null, breakdown: `Unknown before the run: ${formatUsd(rate)} per compute second`,
    provenance: { rateSource: FAL_BIREFNET_VIDEO_FIXTURE.docUrl, retrievalDate: FAL_BIREFNET_VIDEO_FIXTURE.retrievalDate, verified: true } };
}
