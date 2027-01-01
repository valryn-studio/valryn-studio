import { downloadStatusOf, downloadToFile } from "../media/download";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { fal } from "@fal-ai/client";
import { getSetting } from "../db/accessors/settings";
import { resolveFalImageDimensions } from "../../media/dims";
import { FAL_ENDPOINTS } from "../../providers/fixtures";
import { falErrorMessage } from "./error-message";
import { buildFalWorkflowInput } from "../workflows/plugins";

/**
 * Retrieve the FAL_KEY from the database settings or process environment.
 */
export function resolveFalApiKey(db?: Database.Database): string | null {
  try {
    const key = getSetting("fal_api_key", db);
    if (key && key.trim().length > 0) return key.trim();
  } catch {}
  return process.env.FAL_KEY || null;
}

const UPLOAD_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
};

/**
 * Upload a file a job names to FAL storage.
 *
 * A missing file is refused, never skipped: the prompt is sent byte-for-byte and
 * numbers its pictures, so dropping one would shift every label after it onto
 * the wrong file in a render that is still paid for.
 */
async function uploadToFal(filePath: string, name: string): Promise<string> {
  if (!fs.existsSync(filePath)) throw new Error(`A file this render needs is missing: ${path.basename(filePath)}`);
  const extension = path.extname(filePath).toLowerCase();
  // A file-backed blob: a take is streamed to FAL, never read whole on the server's thread.
  const file = new File([await fs.openAsBlob(filePath)], `${name}${extension}`, {
    type: UPLOAD_TYPES[extension] ?? "application/octet-stream",
  });
  return fal.storage.upload(file);
}

async function uploadAll(paths: string[], name: string): Promise<string[]> {
  const urls: string[] = [];
  for (const [index, filePath] of paths.entries()) urls.push(await uploadToFal(filePath, `${name}_${index}`));
  return urls;
}

/** The video URL a FAL result carries, as an object or a one-item list. */
function resultVideoUrl(data: any): string | undefined {
  const video = data?.video;
  return Array.isArray(video) ? video[0]?.url : video?.url;
}

/** The image URL a FAL result carries, as a list or a single object. */
function resultImageUrl(data: any): string | undefined {
  return data?.images?.[0]?.url ?? data?.image?.url;
}

/** What FAL says a request cost, for the models that report it (`usage.cost`, USD); null when it does not. */
export function reportedFalCost(data: any): number | null {
  const cost = data?.usage?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/** The prompt FAL actually rendered, when it expanded the one it was sent. */
function expandedPromptOf(data: any, sent?: string): string | undefined {
  return (
    data?.expanded_prompt ||
    data?.actual_prompt ||
    data?.revised_prompt ||
    (sent !== undefined && data?.prompt && data.prompt !== sent ? data.prompt : undefined)
  );
}

export interface FalProgressCallback {
  (message: string, progressFraction?: number): void;
}

export async function generateAudioWithFal(options: {
  kind: "music" | "sfx";
  endpoint: string;
  prompt: string;
  lyrics?: string;
  durationS: number;
  seed: number;
  sourceVideoPath?: string;
  falKey: string;
  /** The last look before FAL is asked, after any upload: it throws for a job canceled meanwhile. */
  beforeSubmit?: () => void;
  onRequestEnqueued?: (id: string) => void;
  onProgress?: FalProgressCallback;
}): Promise<{ audioUrl?: string; videoUrl?: string }> {
  const expected =
    options.kind === "music" ? FAL_ENDPOINTS.audioMusic : options.sourceVideoPath ? FAL_ENDPOINTS.audioSyncSfx : FAL_ENDPOINTS.audioSfx;
  if (options.endpoint !== expected) throw new Error("Audio endpoint disagrees with the immutable routing.");
  fal.config({ credentials: options.falKey });
  let input: Record<string, any>;
  if (options.kind === "music") {
    // Lyria 3.5 reads length, structure and any lyrics from the prompt; it has no other input (intake refuses lyrics for it).
    input = { prompt: options.prompt };
  } else if (options.sourceVideoPath) {
    // Hunyuan Video Foley renders the whole take; the worker trims the audio to the requested length.
    input = { video_url: await uploadToFal(options.sourceVideoPath, "source"), text_prompt: options.prompt, seed: options.seed };
  } else {
    input = { prompt: options.prompt, duration: options.durationS, seed: options.seed };
  }
  options.beforeSubmit?.();
  const result = await fal.subscribe(expected, {
    input,
    logs: true,
    onEnqueue: (id) => options.onRequestEnqueued?.(id),
    onQueueUpdate: (update) => {
      if (update.status === "IN_PROGRESS") options.onProgress?.("Generating audio…", 0.5);
    },
  });
  const data = result.data as any;
  const audioUrl = data?.audio?.url as string | undefined;
  const videoUrl = data?.video?.url as string | undefined;
  if (!audioUrl && !videoUrl) throw new Error("FAL did not return audio or a synchronized video.");
  return { audioUrl, videoUrl };
}

/*
  Qwen3-TTS on FAL stops at `max_new_tokens` codec frames (12 per second) and
  defaults to 200, about 16 seconds: a voice's 20-second passage came back cut
  off. Allow far longer than any line Valryn sends.
*/
const QWEN_MAX_NEW_TOKENS = 1200;

function fallbackLanguage(language: string | null | undefined): string | undefined {
  const value = (language ?? "").trim().toLowerCase();
  if (["zh", "zh-cn", "cmn-cn", "chinese", "mandarin"].includes(value)) return "Chinese";
  if (["en", "en-us", "en-gb", "english"].includes(value)) return "English";
  return undefined;
}

function queueOptions(options: { onRequestEnqueued?: (requestId: string) => void; onProgress?: FalProgressCallback }, message: string) {
  return {
    logs: true,
    onEnqueue: (requestId: string) => options.onRequestEnqueued?.(requestId),
    onQueueUpdate: (update: any) => {
      if (update.status === "IN_PROGRESS") options.onProgress?.(update.logs?.at(-1)?.message || message, 0.5);
    },
  };
}

/** A voice sample and its exact transcript, made into a Qwen3-TTS speaker embedding; returns its URL. */
export async function cloneVoiceWithFal(options: {
  samplePath: string;
  transcript: string;
  falKey: string;
  beforeSubmit?: () => void;
  onRequestEnqueued?: (requestId: string) => void;
}): Promise<string> {
  fal.config({ credentials: options.falKey });
  const audio_url = await uploadToFal(options.samplePath, "voice");
  options.beforeSubmit?.();
  const result = await fal.subscribe(FAL_ENDPOINTS.voiceClone, {
    input: { audio_url, reference_text: options.transcript },
    ...queueOptions(options, "Cloning voice…"),
  });
  const url = (result.data as any)?.speaker_embedding?.url;
  if (!url) throw new Error("FAL.AI did not return a speaker embedding.");
  return url;
}

/** Speech in a cloned voice: `embeddingPath` is the voice's cached speaker embedding. */
export async function generateSpeechWithFal(options: {
  text: string;
  embeddingPath: string;
  transcript: string;
  languageCode?: string | null;
  falKey: string;
  beforeSubmit?: () => void;
  onRequestEnqueued?: (requestId: string) => void;
  onProgress?: FalProgressCallback;
}): Promise<string> {
  fal.config({ credentials: options.falKey });
  const embedding = await uploadToFal(options.embeddingPath, "speaker");
  const language = fallbackLanguage(options.languageCode);
  options.beforeSubmit?.();
  const result = await fal.subscribe(FAL_ENDPOINTS.audioTts, {
    input: {
      text: options.text,
      speaker_voice_embedding_file_url: embedding,
      reference_text: options.transcript,
      max_new_tokens: QWEN_MAX_NEW_TOKENS,
      ...(language ? { language } : {}),
    },
    ...queueOptions(options, "Generating speech…"),
  });
  const audioUrl = (result.data as any)?.audio?.url;
  if (!audioUrl) throw new Error("FAL.AI did not return an audio URL.");
  return audioUrl;
}

/** Speech in a new voice described in words. */
export async function designVoiceWithFal(options: {
  text: string;
  description: string;
  languageCode?: string | null;
  falKey: string;
  beforeSubmit?: () => void;
  onRequestEnqueued?: (requestId: string) => void;
  onProgress?: FalProgressCallback;
}): Promise<string> {
  fal.config({ credentials: options.falKey });
  const language = fallbackLanguage(options.languageCode);
  options.beforeSubmit?.();
  const result = await fal.subscribe(FAL_ENDPOINTS.voiceDesign, {
    input: { text: options.text, prompt: options.description, max_new_tokens: QWEN_MAX_NEW_TOKENS, ...(language ? { language } : {}) },
    ...queueOptions(options, "Designing voice…"),
  });
  const audioUrl = (result.data as any)?.audio?.url;
  if (!audioUrl) throw new Error("FAL.AI did not return an audio URL.");
  return audioUrl;
}

/** How long an account read (the key check, the balance) may take: Settings waits for it. */
const FAL_ACCOUNT_TIMEOUT_MS = 10_000;

/**
 * Test if a FAL.ai API key is valid by reading the pricing endpoint.
 *
 * GET https://api.fal.ai/v1/models/pricing for the image edit endpoint
 * returns 200 without writing files or spending any credits.
 */
export async function testFalApiKey(falKey: string): Promise<{ valid: boolean; error?: string }> {
  try {
    const res = await fetch(`https://api.fal.ai/v1/models/pricing?endpoint_id=${FAL_ENDPOINTS.imageEdit}`, {
      method: "GET",
      headers: {
        Authorization: `Key ${falKey}`,
      },
      signal: AbortSignal.timeout(FAL_ACCOUNT_TIMEOUT_MS),
    });
    if (res.ok) {
      return { valid: true };
    }
    if (res.status === 401 || res.status === 403) {
      return { valid: false, error: "Key rejected" };
    }
    return { valid: false, error: `FAL API returned status ${res.status}: ${res.statusText}` };
  } catch (err: any) {
    if (
      err.status === 401 ||
      err.status === 403 ||
      err.message?.toLowerCase().includes("unauthorized") ||
      err.message?.toLowerCase().includes("forbidden")
    ) {
      return { valid: false, error: "Key rejected" };
    }
    return { valid: false, error: err.message || "Failed to verify key with FAL.ai" };
  }
}

export interface FalImageGenerateOptions {
  /** FAL_ENDPOINTS.imageEdit or FAL_ENDPOINTS.imageTextToImage; chosen by reference count when omitted. */
  modelId?: string;
  prompt: string;
  referenceImagePaths?: string[];
  aspectRatio?: string;
  resolution?: "1080p" | "2K" | string;
  quality?: "low" | "medium" | "high" | string;
  falKey: string;
  beforeSubmit?: () => void;
  onProgress?: FalProgressCallback;
  onRequestEnqueued?: (requestId: string) => void | Promise<void>;
}

/**
 * Generate an image using FAL.AI endpoints:
 * - OpenAI GPT Image 2.6 Sunburst text-to-image (zero references): openai/gpt-image-2.6/sunburst/text-to-image
 * - OpenAI GPT Image 2.6 Sunburst edit (one or more references): openai/gpt-image-2.6/sunburst/edit
 */
export async function generateImageWithFal(options: FalImageGenerateOptions): Promise<string> {
  const {
    modelId,
    prompt,
    referenceImagePaths = [],
    aspectRatio = "16:9",
    resolution = "1080p",
    quality = "high",
    falKey,
    onProgress,
    onRequestEnqueued,
  } = options;

  fal.config({
    credentials: falKey,
  });

  const rawRefCount = referenceImagePaths?.length ?? 0;
  const endpoint = modelId || (rawRefCount > 0 ? FAL_ENDPOINTS.imageEdit : FAL_ENDPOINTS.imageTextToImage);
  if (endpoint !== FAL_ENDPOINTS.imageEdit && endpoint !== FAL_ENDPOINTS.imageTextToImage) {
    throw new Error(`Unsupported FAL image endpoint '${endpoint}'.`);
  }
  if (endpoint === FAL_ENDPOINTS.imageEdit && rawRefCount === 0) {
    throw new Error("FAL edit endpoint requires at least one reference image");
  } else if (endpoint === FAL_ENDPOINTS.imageTextToImage && rawRefCount > 0) {
    throw new Error("FAL text-to-image endpoint does not accept reference images");
  }

  if (rawRefCount > 0) onProgress?.("Uploading reference images to FAL.ai storage...", 0.1);
  const imageUrls = await uploadAll(referenceImagePaths, "ref");

  const input: Record<string, any> = {
    prompt,
    num_images: 1,
    output_format: "png",
  };

  if (imageUrls.length > 0) input.image_urls = imageUrls;

  input.quality = quality === "low" || quality === "medium" || quality === "high" ? quality : "high";
  input.image_size = resolveFalImageDimensions(aspectRatio, resolution);
  // FAL's default is high reasoning; low is what Valryn's stills were tested and priced at.
  input.reasoning_effort = "low";

  onProgress?.("Starting GPT Image 2.6 Sunburst generation on FAL.ai...", 0.25);

  options.beforeSubmit?.();
  const result = await fal.subscribe(endpoint, {
    input,
    logs: true,
    onEnqueue: (requestId) => {
      onRequestEnqueued?.(requestId);
    },
    onQueueUpdate: (update) => {
      if (update.status === "IN_PROGRESS") {
        const lastLog = update.logs?.[update.logs.length - 1]?.message;
        if (lastLog) {
          onProgress?.(`FAL.ai: ${lastLog}`, 0.5);
        } else {
          onProgress?.("FAL.ai: Rendering image...", 0.5);
        }
      }
    },
  });

  const imageUrl = resultImageUrl(result.data);
  if (!imageUrl) {
    throw new Error(`FAL.ai did not return an image URL. Response: ${JSON.stringify(result.data)}`);
  }

  return imageUrl;
}

export interface FalVideoResult {
  videoUrl: string;
  expandedPrompt?: string;
  requestId?: string;
  rawResponse?: any;
}

/**
 * A take from a FAL workflow plugin: the queued body with the shot's values
 * filled, frames and references uploaded first. The prompt is sent as written;
 * any expanded prompt FAL returns is kept as provenance.
 */
export async function generateVideoWithFalWorkflow(options: {
  endpoint: string;
  body: Record<string, string | number | boolean>;
  values: { prompt: string; seed?: number; duration_s: number; resolution: string; aspect_ratio?: string | null };
  startFramePath?: string;
  endFramePath?: string;
  referenceImagePaths?: string[];
  referenceVideoPaths?: string[];
  referenceAudioPaths?: string[];
  falKey: string;
  beforeSubmit?: () => void;
  onProgress?: FalProgressCallback;
  onRequestEnqueued?: (requestId: string) => void;
}): Promise<string & FalVideoResult> {
  fal.config({ credentials: options.falKey });
  options.onProgress?.("Uploading conditioning to FAL.ai storage...", 0.1);
  const input = buildFalWorkflowInput(options.body, {
    ...options.values,
    start_frame: options.startFramePath ? await uploadToFal(options.startFramePath, "start_frame") : undefined,
    end_frame: options.endFramePath ? await uploadToFal(options.endFramePath, "end_frame") : undefined,
    reference_images: options.referenceImagePaths?.length ? await uploadAll(options.referenceImagePaths, "reference") : undefined,
    reference_videos: options.referenceVideoPaths?.length ? await uploadAll(options.referenceVideoPaths, "reference_video") : undefined,
    reference_audio: options.referenceAudioPaths?.length ? await uploadAll(options.referenceAudioPaths, "reference_audio") : undefined,
  });
  options.onProgress?.("Starting generation on FAL.ai...", 0.25);
  let capturedRequestId: string | undefined;
  options.beforeSubmit?.();
  const result = await fal.subscribe(options.endpoint, {
    input,
    logs: true,
    onEnqueue: (requestId) => {
      capturedRequestId = requestId;
      options.onRequestEnqueued?.(requestId);
    },
    onQueueUpdate: (update) => {
      if (update.status === "IN_PROGRESS") options.onProgress?.("FAL.ai: Rendering video frames...", 0.5);
    },
  });
  const videoUrl = resultVideoUrl(result.data);
  if (!videoUrl) throw new Error(`FAL.ai did not return a video URL. Response: ${JSON.stringify(result.data)}`);
  return Object.assign(new String(videoUrl), {
    videoUrl,
    expandedPrompt: expandedPromptOf(result.data, options.values.prompt),
    requestId: capturedRequestId,
    rawResponse: result.data,
  }) as unknown as string & FalVideoResult;
}

/** A still from a FAL workflow plugin: the queued body with its values filled and its references uploaded, and the cost FAL reports. */
export async function generateImageWithFalWorkflow(options: {
  endpoint: string;
  body: Record<string, string | number | boolean>;
  values: { prompt: string; seed?: number; resolution: string; aspect_ratio?: string | null };
  referenceImagePaths: string[];
  falKey: string;
  beforeSubmit?: () => void;
  onProgress?: FalProgressCallback;
  onRequestEnqueued?: (requestId: string) => void;
}): Promise<{ imageUrl: string; costUsd: number | null }> {
  fal.config({ credentials: options.falKey });
  const input = buildFalWorkflowInput(options.body, {
    ...options.values,
    reference_images: await uploadAll(options.referenceImagePaths, "reference"),
  });
  options.beforeSubmit?.();
  const result = await fal.subscribe(options.endpoint, { input, ...queueOptions(options, "FAL.ai: Rendering image...") });
  const imageUrl = resultImageUrl(result.data);
  if (!imageUrl) throw new Error(`FAL.ai did not return an image URL. Response: ${JSON.stringify(result.data)}`);
  return { imageUrl, costUsd: reportedFalCost(result.data) };
}

export interface FalRecoverResult {
  status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED";
  videoUrl?: string;
  imageUrl?: string;
  audioUrl?: string;
  expandedPrompt?: string;
  error?: string;
  /** The whole result, for jobs that read their own keys from it. */
  data?: unknown;
}

/**
 * Determines whether an error is an authentication or authorization failure
 * (e.g. HTTP 401 Unauthorized, HTTP 403 Forbidden, invalid or revoked API key).
 */
export function isAuthFalError(error: any): boolean {
  // A file's own server answered, not FAL: it says nothing about the key.
  if (!error || downloadStatusOf(error) !== undefined) return false;

  const status = error.status ?? error.statusCode ?? error.response?.status;
  if (status === 401 || status === 403) {
    return true;
  }

  const message = typeof error.message === "string" ? error.message : String(error);
  if (/\b(401|403)\b/.test(message)) {
    return true;
  }
  if (/unauthorized|forbidden|invalid api key|bad api key|unauthenticated|authentication failure|not authorized/i.test(message)) {
    return true;
  }

  return false;
}

/**
 * Determines whether an error returned by FAL is a confirmed terminal execution
 * failure (e.g. HTTP 422 Unprocessable Entity, 400 Bad Request, validation error,
 * content policy violation) where the job cannot succeed on retry.
 *
 * Note: Authentication and authorization failures (HTTP 401 / 403) are NOT terminal
 * execution failures for an accepted request; they preserve the remote request and pause
 * recovery until credentials are corrected. Transient errors (network drop, 502/503/504, 429, 408)
 * are also not terminal.
 */
export function isTerminalFalError(error: any): boolean {
  // Nor about the request, which finished: recovery collects the file, and `outputIsGone` decides when it never will.
  if (!error || downloadStatusOf(error) !== undefined) return false;

  // Authentication or authorization errors must never be treated as terminal execution failures
  if (isAuthFalError(error)) {
    return false;
  }

  const status = error.status ?? error.statusCode ?? error.response?.status;
  if (typeof status === "number") {
    // 422 (Unprocessable Entity), 400 (Bad Request), 404 (Not Found / expired), 405 (Method Not Allowed)
    if (status === 422 || status === 400 || status === 404 || status === 405) {
      return true;
    }
  }

  if (error.name === "ValidationError") {
    return true;
  }

  if (error.body && (error.body.detail || error.body.message)) {
    if (typeof status === "number" && (status === 422 || status === 400 || status === 404 || status === 405)) {
      return true;
    }
  }

  const message = typeof error.message === "string" ? error.message : String(error);

  // Transient network/transport/server errors must never be classified as terminal
  if (
    /ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EPIPE|EAI_AGAIN|fetch failed|socket hang up|AbortError|TimeoutError/i.test(message) ||
    /\b(500|502|503|504|429|408)\b/.test(message)
  ) {
    return false;
  }

  if (
    /\b(422|400|404|405)\b/.test(message) ||
    /unprocessable|validation error|bad request|not found|invalid argument|content moderation|safety policy/i.test(message)
  ) {
    return true;
  }

  return false;
}

/**
 * Check and recover a previously enqueued FAL request without resubmitting.
 */
export async function recoverFalJob(endpoint: string, requestId: string, falKey: string): Promise<FalRecoverResult> {
  fal.config({
    credentials: falKey,
  });

  let statusRes: any;
  try {
    statusRes = await fal.queue.status(endpoint, {
      requestId,
      logs: false,
    });
  } catch (err: any) {
    if (isTerminalFalError(err)) {
      return {
        status: "FAILED",
        error: `Remote FAL status check failed with terminal error: ${falErrorMessage(err)}`,
      };
    }
    throw err;
  }

  if (statusRes.status === "COMPLETED") {
    let result: any;
    try {
      result = await fal.queue.result(endpoint, {
        requestId,
      });
    } catch (err: any) {
      if (isTerminalFalError(err)) {
        return {
          status: "FAILED",
          error: `Remote FAL execution failed with terminal error: ${falErrorMessage(err)}`,
        };
      }
      throw err;
    }

    const videoUrl = resultVideoUrl(result.data);

    const imageUrl = resultImageUrl(result.data);
    const audioUrl = (result.data as any)?.audio?.url as string | undefined;

    const expandedPrompt = expandedPromptOf(result.data);

    return {
      status: "COMPLETED",
      videoUrl,
      imageUrl,
      audioUrl,
      expandedPrompt,
      data: result.data,
    };
  } else if ((statusRes.status as string) === "FAILED") {
    return {
      status: "FAILED",
      error: (statusRes as any).error || "Remote FAL execution reported failure.",
    };
  } else {
    return {
      status: statusRes.status as any,
    };
  }
}

/**
 * Cancel a running or queued request on FAL.ai.
 */
export async function cancelFalJob(endpoint: string, requestId: string, falKey: string): Promise<void> {
  fal.config({
    credentials: falKey,
  });
  try {
    await fal.queue.cancel(endpoint, {
      requestId,
    });
  } catch (error: any) {
    // FAL answers 400 ALREADY_COMPLETED or 404 NOT_FOUND when nothing is left to cancel: settled, not an outage to retry.
    const status = error?.status ?? error?.statusCode ?? error?.response?.status;
    if (status !== 400 && status !== 404) throw error;
  }
}

/** Stream a remote media URL to a local file, bounded and cancellable. */
export async function downloadMediaFile(url: string, destination: string, signal?: AbortSignal): Promise<void> {
  return downloadToFile(url, destination, { signal });
}

export interface FalBillingInfo {
  current_balance: number | null;
  currency: string;
  is_admin: boolean;
  username?: string;
  error?: string;
}

/*
  Keyed by the credential, because a balance belongs to an account.

  The cache held one entry with no key, so changing the API key in Settings went
  on showing the previous account's balance for up to a minute -- a measurement
  attributed to the wrong account, which is worse than no number at all.
*/
let cachedFalBilling: { key: string; data: FalBillingInfo; expiresAt: number } | null = null;
const FAL_BILLING_CACHE_TTL_MS = 60_000;

/**
 * Retrieve account billing and credit balance from FAL.AI.
 * Note: fal.ai requires an Admin API key to access this endpoint.
 */
export async function getFalBilling(falKey: string, forceRefresh = false): Promise<FalBillingInfo | null> {
  const now = Date.now();
  if (!forceRefresh && cachedFalBilling && cachedFalBilling.key === falKey && cachedFalBilling.expiresAt > now) {
    return cachedFalBilling.data;
  }

  try {
    const res = await fetch("https://api.fal.ai/v1/account/billing?expand=credits", {
      headers: {
        Authorization: `Key ${falKey}`,
      },
      signal: AbortSignal.timeout(FAL_ACCOUNT_TIMEOUT_MS),
    });

    if (res.status === 401 || res.status === 403) {
      // Key is not an Admin key or not permitted for account billing
      const data: FalBillingInfo = {
        current_balance: null,
        currency: "USD",
        is_admin: false,
        error: "Admin API key required for balance",
      };
      cachedFalBilling = { key: falKey, data, expiresAt: now + FAL_BILLING_CACHE_TTL_MS };
      return data;
    }

    if (!res.ok) {
      return null;
    }

    const json = await res.json();
    const balance = json?.credits && typeof json.credits.current_balance === "number" ? json.credits.current_balance : null;

    const data: FalBillingInfo = {
      current_balance: balance,
      currency: json?.credits?.currency || "USD",
      is_admin: true,
      username: json?.username,
    };
    cachedFalBilling = { key: falKey, data, expiresAt: now + FAL_BILLING_CACHE_TTL_MS };
    return data;
  } catch {
    return null;
  }
}
