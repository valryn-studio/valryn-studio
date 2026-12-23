import { downloadToFile } from "../media/download";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { fal } from "@fal-ai/client";
import { getSetting } from "../db/accessors/settings";
import { resolveFalImageDimensions } from "../../media/dims";
import { FAL_ENDPOINTS, FAL_H3_REFERENCE_VIDEO_FIXTURE } from "../../providers/fixtures";
import { buildFalWorkflowInput } from "../workflows/plugins";
import { falH3ResolutionParam } from "../../providers/fal-cost";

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
  onRequestEnqueued?: (requestId: string) => void;
}): Promise<string> {
  fal.config({ credentials: options.falKey });
  const audio_url = await uploadToFal(options.samplePath, "voice");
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
  onRequestEnqueued?: (requestId: string) => void;
  onProgress?: FalProgressCallback;
}): Promise<string> {
  fal.config({ credentials: options.falKey });
  const embedding = await uploadToFal(options.embeddingPath, "speaker");
  const language = fallbackLanguage(options.languageCode);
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
  onRequestEnqueued?: (requestId: string) => void;
  onProgress?: FalProgressCallback;
}): Promise<string> {
  fal.config({ credentials: options.falKey });
  const language = fallbackLanguage(options.languageCode);
  const result = await fal.subscribe(FAL_ENDPOINTS.voiceDesign, {
    input: { text: options.text, prompt: options.description, max_new_tokens: QWEN_MAX_NEW_TOKENS, ...(language ? { language } : {}) },
    ...queueOptions(options, "Designing voice…"),
  });
  const audioUrl = (result.data as any)?.audio?.url;
  if (!audioUrl) throw new Error("FAL.AI did not return an audio URL.");
  return audioUrl;
}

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

  const images = (result.data as any)?.images;
  let imageUrl: string | undefined;
  if (Array.isArray(images) && images[0]?.url) {
    imageUrl = images[0].url;
  } else if ((result.data as any)?.image?.url) {
    imageUrl = (result.data as any).image.url;
  }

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

export interface FalReferenceVideoGenerateOptions {
  prompt: string;
  duration?: number;
  seed?: number;
  resolution?: "480P" | "768P" | "2K" | string;
  aspectRatio?: string;
  referenceImagePaths?: string[];
  referenceVideoPaths?: string[];
  referenceAudioPaths?: string[];
  promptExpansionMode?: "fast" | "balanced" | "quality";
  falKey: string;
  onProgress?: FalProgressCallback;
  onRequestEnqueued?: (requestId: string) => void | Promise<void>;
}

/**
 * Generate a video using MiniMax H3 Reference-to-Video on FAL.ai:
 * minimax/h3/reference-to-video
 */
export async function generateReferenceVideoWithFal(options: FalReferenceVideoGenerateOptions): Promise<string & FalVideoResult> {
  const {
    prompt,
    duration = 5,
    seed,
    resolution = "768P",
    aspectRatio = "16:9",
    referenceImagePaths = [],
    referenceVideoPaths = [],
    referenceAudioPaths = [],
    promptExpansionMode = "balanced",
    falKey,
    onProgress,
    onRequestEnqueued,
  } = options;

  fal.config({
    credentials: falKey,
  });

  const clampedDuration = Math.max(5, Math.min(15, Math.round(duration)));

  if (referenceImagePaths.length > 0) onProgress?.("Uploading reference images to FAL.ai storage...", 0.1);
  const refImageUrls = await uploadAll(referenceImagePaths, "ref_image");
  const refVideoUrls = await uploadAll(referenceVideoPaths, "ref_video");
  const refAudioUrls = await uploadAll(referenceAudioPaths, "ref_audio");

  const validAspectRatios = FAL_H3_REFERENCE_VIDEO_FIXTURE.supportedParams.aspectRatios ?? [];
  const aspect_ratio = validAspectRatios.includes(aspectRatio) ? aspectRatio : "16:9";

  const input: Record<string, any> = {
    prompt,
    duration: clampedDuration,
    resolution: falH3ResolutionParam(resolution),
    aspect_ratio,
    prompt_expansion_mode: promptExpansionMode,
    enable_safety_checker: true,
  };

  if (refImageUrls.length > 0) {
    input.reference_image_urls = refImageUrls;
  }
  if (refVideoUrls.length > 0) {
    input.reference_video_urls = refVideoUrls;
  }
  if (refAudioUrls.length > 0) {
    input.reference_audio_urls = refAudioUrls;
  }
  if (seed !== undefined && seed !== null) {
    input.seed = seed;
  }

  onProgress?.("Starting MiniMax H3 Reference-to-Video generation on FAL.ai...", 0.25);

  let capturedRequestId: string | undefined;
  const result = await fal.subscribe(FAL_ENDPOINTS.videoReference, {
    input,
    logs: true,
    onEnqueue: (requestId) => {
      capturedRequestId = requestId;
      onRequestEnqueued?.(requestId);
    },
    onQueueUpdate: (update) => {
      if (update.status === "IN_PROGRESS") {
        const lastLog = update.logs?.[update.logs.length - 1]?.message;
        if (lastLog) {
          onProgress?.(`FAL.ai: ${lastLog}`, 0.5);
        } else {
          onProgress?.("FAL.ai: Rendering video from references...", 0.5);
        }
      }
    },
  });

  const videoUrl = resultVideoUrl(result.data);
  if (!videoUrl) {
    throw new Error(`FAL.ai did not return a video URL. Response: ${JSON.stringify(result.data)}`);
  }
  const expandedPrompt = expandedPromptOf(result.data, prompt);

  return Object.assign(new String(videoUrl), {
    videoUrl,
    expandedPrompt,
    requestId: capturedRequestId,
    rawResponse: result.data,
  }) as unknown as string & FalVideoResult;
}

export interface FalVideoGenerateOptions {
  modelId?: string;
  prompt: string;
  duration?: number;
  seed?: number;
  startFramePath?: string;
  endFramePath?: string;
  resolution?: "480P" | "768P" | "2K" | string;
  /** Text-to-video only; the image endpoint takes its canvas from the frames. */
  aspectRatio?: string;
  /** Image-to-video only: text-to-video is always sent with expansion disabled. */
  promptExpansionMode?: "balanced" | "quality";
  falKey: string;
  onProgress?: FalProgressCallback;
  onRequestEnqueued?: (requestId: string) => void | Promise<void>;
  referenceVideoPaths?: string[];
  referenceAudioPaths?: string[];
}

/**
 * Generate a MiniMax H3 video from frames (image-to-video) or from text alone
 * (text-to-video), whichever endpoint the routing snapshot captured.
 */
export async function generateVideoWithFal(options: FalVideoGenerateOptions): Promise<string & FalVideoResult> {
  if (options.referenceVideoPaths?.length || options.referenceAudioPaths?.length) {
    throw new Error("Frame-based video generation on FAL does not support video or audio references.");
  }

  const {
    modelId = FAL_ENDPOINTS.videoFrames,
    prompt,
    duration = 5,
    seed,
    startFramePath,
    endFramePath,
    resolution = "768P",
    promptExpansionMode = "balanced",
    falKey,
    onProgress,
    onRequestEnqueued,
  } = options;

  fal.config({
    credentials: falKey,
  });

  const clampedDuration = Math.max(5, Math.min(15, Math.round(duration)));

  const endpoint = modelId === FAL_ENDPOINTS.videoText ? FAL_ENDPOINTS.videoText : FAL_ENDPOINTS.videoFrames;
  if (endpoint === FAL_ENDPOINTS.videoText && (startFramePath || endFramePath)) {
    throw new Error("Text-to-video on FAL takes no frames; route framed shots to image-to-video.");
  }
  const input: Record<string, any> = {
    prompt,
    duration: clampedDuration,
    resolution: falH3ResolutionParam(resolution),
    /*
      The prompt is sent byte-for-byte. Text-to-video can switch FAL's own
      rewriting off, so it does; image-to-video and reference-to-video cannot,
      and keep the expanded prompt FAL returns as the take's provenance.
    */
    prompt_expansion_mode: endpoint === FAL_ENDPOINTS.videoText ? "disabled" : promptExpansionMode,
    enable_safety_checker: true,
  };

  if (seed !== undefined && seed !== null) {
    input.seed = seed;
  }
  if (endpoint === FAL_ENDPOINTS.videoText) {
    input.aspect_ratio = options.aspectRatio || "16:9";
  }

  if (startFramePath) {
    onProgress?.("Uploading start frame to FAL.ai storage...", 0.1);
    input.image_url = await uploadToFal(startFramePath, "start_frame");
  }
  if (endFramePath) {
    onProgress?.("Uploading end frame to FAL.ai storage...", 0.15);
    input.end_image_url = await uploadToFal(endFramePath, "end_frame");
  }

  onProgress?.("Starting MiniMax H3 generation on FAL.ai...", 0.25);

  let capturedRequestId: string | undefined;
  const result = await fal.subscribe(endpoint, {
    input,
    logs: true,
    onEnqueue: (requestId) => {
      capturedRequestId = requestId;
      onRequestEnqueued?.(requestId);
    },
    onQueueUpdate: (update) => {
      if (update.status === "IN_PROGRESS") {
        const lastLog = update.logs?.[update.logs.length - 1]?.message;
        if (lastLog) {
          onProgress?.(`FAL.ai: ${lastLog}`, 0.5);
        } else {
          onProgress?.("FAL.ai: Rendering video frames...", 0.5);
        }
      }
    },
  });

  const videoUrl = resultVideoUrl(result.data);
  if (!videoUrl) {
    throw new Error(`FAL.ai did not return a video URL. Response: ${JSON.stringify(result.data)}`);
  }
  const expandedPrompt = expandedPromptOf(result.data, prompt);

  return Object.assign(new String(videoUrl), {
    videoUrl,
    expandedPrompt,
    requestId: capturedRequestId,
    rawResponse: result.data,
  }) as unknown as string & FalVideoResult;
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
  referenceAudioPaths?: string[];
  falKey: string;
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
    reference_audio: options.referenceAudioPaths?.length ? await uploadAll(options.referenceAudioPaths, "reference_audio") : undefined,
  });
  options.onProgress?.("Starting generation on FAL.ai...", 0.25);
  let capturedRequestId: string | undefined;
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
  if (!error) return false;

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
  if (!error) return false;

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
        error: `Remote FAL status check failed with terminal error: ${err.message}`,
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
          error: `Remote FAL execution failed with terminal error: ${err.message}`,
        };
      }
      throw err;
    }

    const videoUrl = resultVideoUrl(result.data);

    const images = (result.data as any)?.images;
    let imageUrl: string | undefined;
    if (Array.isArray(images) && images[0]?.url) {
      imageUrl = images[0].url;
    } else if ((result.data as any)?.image?.url) {
      imageUrl = (result.data as any).image.url;
    }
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
