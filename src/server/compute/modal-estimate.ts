import type Database from "better-sqlite3";
import {
  ASPECT_RATIOS,
  IMAGE_QUALITIES,
  VIDEO_QUALITIES,
  resolveDuration,
  resolveImageDimensions,
  resolveVideoDimensions,
} from "../comfy/dims";
import { estimateFromHistory, type MeasuredProvider } from "../cost";
import { SPEECH_ENGINES, speechModelId, HUNYUAN_FOLEY_MODEL, YUE2_MUSIC_MODEL, STILLS_MODELS, type SpeechEngine, type StillsModel } from "../providers/fixtures";
import { resolveGenerationRouting, RUNNINGHUB_REFUSAL } from "../providers/routing";

/**
 * The Create bar's Modal or RunningHub price: the same forecast intake reserves
 * against the project's budget, built from the bar's settings instead of a queued job.
 */
export function modalEstimateForSettings(input: {
  kind: string | null;
  aspectRatio: string | null;
  quality: string | null;
  durationS?: string | null;
  references?: string | null;
  /** Speech: how many characters the line has. */
  characters?: string | null;
  /** Modal unless RunningHub is named. */
  provider?: string | null;
  /** MiniMax H3 Turbo or Qwen Image Turbo, priced from Turbo runs only. */
  turbo?: boolean;
  /** Stills: `krea` prices Krea 2 Turbo from its own runs. */
  model?: string | null;
  /** Speech: `breeze` prices Breeze TTS 2 and `drama` Drama 3, each from its own runs. */
  engine?: string | null;
}, db: Database.Database): { estimate_usd: number | null; reason: string } {
  const bad = (message: string) => Object.assign(new Error(message), { status: 400 });
  const provider: MeasuredProvider = input.provider === "runninghub" ? "runninghub" : "modal";
  const name = provider === "runninghub" ? "RunningHub" : "Modal";
  if (provider === "runninghub" && input.kind !== "image" && input.kind !== "video" && input.kind !== "speech") throw bad(RUNNINGHUB_REFUSAL);
  if (provider === "modal" && input.kind === "music") {
    // YuE2, priced from its own measured Modal runs by length.
    const amount = Number(input.durationS);
    if (!Number.isFinite(amount) || amount < 0) throw bad("duration_s must be a nonnegative number.");
    const estimate = estimateFromHistory(db, provider, "audio_generate", { routing: { model_id: YUE2_MUSIC_MODEL }, duration_s: amount });
    return { estimate_usd: estimate.totalUsd, reason: estimate.reason };
  }
  if (input.kind === "speech" || input.kind === "sfx") {
    const speech = input.kind === "speech";
    const amount = Number(speech ? input.characters : input.durationS);
    if (!Number.isFinite(amount) || amount < 0) throw bad(speech ? "characters must be a nonnegative number." : "duration_s must be a nonnegative number.");
    if (input.engine && !SPEECH_ENGINES.includes(input.engine as SpeechEngine)) throw bad("engine must be qwen, breeze or drama.");
    const model_id = !speech ? HUNYUAN_FOLEY_MODEL : speechModelId((input.engine || undefined) as SpeechEngine | undefined);
    const estimate = estimateFromHistory(db, provider, speech ? "audio_tts" : "audio_generate", {
      routing: { model_id }, ...(speech ? { text: "x".repeat(Math.min(amount, 100_000)) } : { duration_s: amount }),
    });
    return { estimate_usd: estimate.totalUsd, reason: estimate.reason };
  }
  if (input.kind !== "image" && input.kind !== "video") throw bad("kind must be image, video, speech, music or sfx.");
  if (!(ASPECT_RATIOS as readonly string[]).includes(input.aspectRatio ?? "")) throw bad("Unknown aspect_ratio.");
  const qualities: readonly string[] = input.kind === "video" ? VIDEO_QUALITIES : IMAGE_QUALITIES;
  if (!qualities.includes(input.quality ?? "")) throw bad("Unknown quality.");
  const references = Number(input.references ?? 0);
  if (!Number.isInteger(references) || references < 0) throw bad("references must be a nonnegative integer.");

  if (input.model && !STILLS_MODELS.includes(input.model as StillsModel)) throw bad("model must be krea.");

  let routing;
  try {
    routing = resolveGenerationRouting({ kind: input.kind, provider, turbo: input.turbo, model: (input.model || undefined) as StillsModel | undefined }, db);
  } catch (error: any) {
    return { estimate_usd: null, reason: error?.message || `${name} is not connected.` };
  }
  const dims = input.kind === "video"
    ? resolveVideoDimensions(input.aspectRatio!, input.quality!)
    : resolveImageDimensions(input.aspectRatio!, input.quality!);
  const duration = input.kind === "video" ? resolveDuration(Number(input.durationS)).actual : undefined;
  const estimate = estimateFromHistory(db, provider, input.kind === "video" ? "video_generate" : "image_generate", {
    routing, ...dims, duration_s: duration, reference_images: Array(references).fill(null),
  });
  return { estimate_usd: estimate.totalUsd, reason: estimate.reason };
}
