/**
 * Every resolution and duration the app can produce.
 *
 * The choices are deliberately few — two aspects, two quality tiers per medium,
 * a duration slider. Anything outside that set either the model rejects or the
 * sampler silently rounds, so it is not offered.
 *
 * H3 does not accept arbitrary frame counts or pixel dimensions. The reference
 * workflow (workflow/Minimax H3 Reference to Video.json) computes length with:
 *
 *   max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17
 *
 * which snaps to the 17k+5 grid, and takes width/height from a
 * ResolutionSelector with multiple=32.
 */

export const H3_FPS = 24;
export const H3_FRAME_PERIOD = 17;
export const H3_FRAME_OFFSET = 5;
export const H3_DIM_MULTIPLE = 32;
export const QWEN_IMAGE_DIM_MULTIPLE = 32;

// ---------------------------------------------------------------------------
// Aspect ratios
// ---------------------------------------------------------------------------

/** A film has one frame shape. Two options, landscape and portrait. */
export const ASPECT_RATIOS = ["16:9", "9:16"] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

export function isAspectRatio(value: string): value is AspectRatio {
  return (ASPECT_RATIOS as readonly string[]).includes(value);
}

export function coerceAspectRatio(value: string | null | undefined): AspectRatio {
  return value && isAspectRatio(value) ? value : "16:9";
}

// ---------------------------------------------------------------------------
// Quality tiers
// ---------------------------------------------------------------------------

/**
 * Video tiers name the SHORT side: a project's tier, which each model renders
 * natively or refuses. A workflow plugin names what it sends for each (HappyWan:
 * 480p, 720p, 1080p).
 */
export const VIDEO_QUALITIES = ["480p", "768p", "1088p", "1080p"] as const;
export type VideoQuality = (typeof VIDEO_QUALITIES)[number];

/**
 * MiniMax H3's tiers on its required 32-grid: its native 480p and 768p
 * canvases, and 1088p (1920×1088, about 2 MP), which our own ComfyUI renders
 * (Local, Modal, RunningHub) and which held detail and identity in testing; FAL's
 * H3 is a workflow plugin with its own tiers. Larger delivery is an upscale of the
 * kept take (`UPSCALE_TARGETS`).
 */
export const H3_VIDEO_QUALITIES = ["480p", "768p", "1088p"] as const satisfies readonly VideoQuality[];

/** Whether H3 renders this tier. */
export function isH3VideoQuality(quality: string): boolean {
  return (H3_VIDEO_QUALITIES as readonly string[]).includes(quality);
}

/** Why H3 will not render a tier: it is never rendered at another size. */
export function h3QualityRefusal(quality: string): string {
  return `MiniMax H3 renders 480p, 768p or 1088p, not ${quality}. Pass one of those and upscale the take you keep, or render with a workflow that makes ${quality} natively, such as HappyWan on FAL.AI.`;
}

/**
 * Landscape frames, taken from the vendor size table rather than computed —
 * 768×16/9 rounds to either 1344 or 1376 on the 32-grid, and the template
 * ships 1344; its 0.4 MP row is 864×480. Portrait is the same pair swapped.
 */
const VIDEO_FRAME: Record<VideoQuality, [number, number]> = {
  "480p": [864, 480],
  "768p": [1344, 768],
  // 1080 is not on the 32-grid; H3's 2 MP frame lands on 1088.
  "1088p": [1920, 1088],
  // Never an H3 frame; a plugin's own 1080p.
  "1080p": [1920, 1080],
};

/**
 * Upscale targets: the delivered frame, landscape [long, short], exactly the
 * aspect's shape (a 1344×768 film becomes 1920×1080). The upscaler covers the
 * target; the last frame-exact fit crops the few pixels the source's 32-grid
 * shape differs by.
 */
export const UPSCALE_TARGETS = {
  "1080p": [1920, 1080],
  "1440p": [2560, 1440],
  "2160p": [3840, 2160],
} as const satisfies Record<string, readonly [number, number]>;
export type UpscaleTarget = keyof typeof UPSCALE_TARGETS;

/**
 * Export targets: set on the export (`assemble({cut: true, target})`), not on
 * `valryn.json` (`video_quality` is generation-only). `preview` is fast 720p
 * in the exact project aspect (16:9 -> 1280×720) with plain scaling and no
 * upscaling; `1080p`, `1440p`, and `2160p` are final delivery targets.
 */
export const EXPORT_TARGETS = ["preview", "1080p", "1440p", "2160p"] as const;
export type ExportTarget = (typeof EXPORT_TARGETS)[number];

export const EXPORT_FRAMES = {
  preview: [1280, 720],
  ...UPSCALE_TARGETS,
} as const satisfies Record<ExportTarget, readonly [number, number]>;

/** An upscale target's delivered frame for a project's aspect. */
export function resolveUpscaleDimensions(aspect: string, target: UpscaleTarget): Dimensions {
  return orient([UPSCALE_TARGETS[target][0], UPSCALE_TARGETS[target][1]], coerceAspectRatio(aspect));
}

/**
 * An upscale target's delivered frame for one clip, preserving the source's
 * aspect ratio with even dimensions (short side at the target's short side:
 * 1080, 1440 or 2160).
 */
export function resolveClipUpscaleDimensions(source: { width: number; height: number }, target: UpscaleTarget): Dimensions {
  const short = UPSCALE_TARGETS[target][1];
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  const [width, height] =
    source.width >= source.height
      ? [even((source.width / source.height) * short), short]
      : [short, even((source.height / source.width) * short)];
  return {
    width,
    height,
    megapixels: (width * height) / 1e6,
    label: `${width}×${height}`,
  };
}

/** Whether a single clip is smaller than an upscale target's short side (so there is something to upscale). */
export function clipNeedsUpscale(source: { width: number; height: number }, target: UpscaleTarget): boolean {
  return Math.min(source.width, source.height) < UPSCALE_TARGETS[target][1];
}

/** An export target's delivered frame for a project's aspect. */
export function resolveExportDimensions(aspect: string, target: ExportTarget = "preview"): Dimensions {
  return orient([EXPORT_FRAMES[target][0], EXPORT_FRAMES[target][1]], coerceAspectRatio(aspect));
}

export const IMAGE_QUALITIES = ["1080p", "2K"] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];

/**
 * Storyboards are drawn at this size whatever the project's video or image
 * quality: it already matches a 1080p take, and the take scales it down.
 * A call may ask for 2K for a board to review closely.
 */
export const STORYBOARD_IMAGE_QUALITY: ImageQuality = "1080p";

/**
 * Per-call review presets; never change the project's saved defaults. A
 * video's final is H3's largest native canvas, as its draft is.
 */
export const RENDER_PRESETS = {
  draft: { image_quality: "1080p", video_quality: "768p", fal_image_quality: "low" },
  final: { image_quality: "2K", video_quality: "768p", fal_image_quality: "high" },
} as const;

/**
 * Qwen Image needs multiples of 32, and 1080 is not one — the frame lands on 1088.
 * The 2K frame stays within the model's native 2K support.
 */
const IMAGE_FRAME: Record<ImageQuality, [number, number]> = {
  "1080p": [1920, 1088],
  "2K": [2560, 1440],
};

export function coerceVideoQuality(value: string | null | undefined): VideoQuality {
  return value && (VIDEO_QUALITIES as readonly string[]).includes(value) ? (value as VideoQuality) : "768p";
}

export function coerceImageQuality(value: string | null | undefined): ImageQuality {
  return value && (IMAGE_QUALITIES as readonly string[]).includes(value) ? (value as ImageQuality) : "1080p";
}

// ---------------------------------------------------------------------------
// Duration
// ---------------------------------------------------------------------------

/**
 * MiniMax H3 is trained on about 5-15 s, but its ComfyUI nodes render shorter
 * clips, so takes go down to 2 s. A workflow plugin names its own shortest
 * take (`duration_s`) and refuses anything under it.
 */
export const MIN_DURATION_S = 2;
export const MAX_DURATION_S = 15;
export const DEFAULT_DURATION_S = 5;

export function clampDuration(seconds: number): number {
  if (!Number.isFinite(seconds)) return DEFAULT_DURATION_S;
  return Math.min(MAX_DURATION_S, Math.max(MIN_DURATION_S, Math.round(seconds)));
}

// ---------------------------------------------------------------------------
// Frame grid
// ---------------------------------------------------------------------------

/**
 * Snap a duration to a valid H3 frame count on the 17k+5 grid. Mirrors the
 * vendor expression exactly, including its Python-style modulo on a negative.
 */
export function snapFrameLength(durationS: number, fps: number = H3_FPS): number {
  const raw = Math.max(H3_FRAME_OFFSET, Math.round(durationS * fps));
  const remainder = raw % H3_FRAME_PERIOD;
  const pad = (((H3_FRAME_OFFSET - remainder) % H3_FRAME_PERIOD) + H3_FRAME_PERIOD) % H3_FRAME_PERIOD;
  return raw + pad;
}

export function isValidFrameLength(frames: number): boolean {
  return frames >= H3_FRAME_OFFSET && (frames - H3_FRAME_OFFSET) % H3_FRAME_PERIOD === 0;
}

/** The clip length a snapped frame count actually produces. */
export function frameLengthToSeconds(frames: number, fps: number = H3_FPS): number {
  return frames / fps;
}

/**
 * What the user asked for versus what the grid delivers. Requesting 5s yields
 * 124 frames — 5.17s — and the prompt must state the real number.
 */
export function resolveDuration(requestedS: number, fps: number = H3_FPS) {
  const requested = clampDuration(requestedS);
  const frames = snapFrameLength(requested, fps);
  const actual = frameLengthToSeconds(frames, fps);
  return { requested, frames, actual, fps };
}

// ---------------------------------------------------------------------------
// Dimensions
// ---------------------------------------------------------------------------

export interface Dimensions {
  width: number;
  height: number;
  megapixels: number;
  /** "1344×768" for display. */
  label: string;
}

function orient([long, short]: [number, number], aspect: AspectRatio): Dimensions {
  const width = aspect === "16:9" ? long : short;
  const height = aspect === "16:9" ? short : long;
  return {
    width,
    height,
    megapixels: (width * height) / 1e6,
    label: `${width}×${height}`,
  };
}

/** Legal H3 output for a project's frame shape and quality tier. */
export function resolveVideoDimensions(aspect: string, quality: string): Dimensions {
  return orient(VIDEO_FRAME[coerceVideoQuality(quality)], coerceAspectRatio(aspect));
}

/** Legal Qwen Image output for an aspect and quality tier. */
export function resolveImageDimensions(aspect: string, quality: string): Dimensions {
  return orient(IMAGE_FRAME[coerceImageQuality(quality)], coerceAspectRatio(aspect));
}

// ---------------------------------------------------------------------------
// Role defaults
// ---------------------------------------------------------------------------

export type AssetImageRole = "face" | "body" | "full" | "view" | "location" | "object";

/**
 * What an image is for still picks its default framing — the user only reaches
 * for the control when they disagree.
 *
 * Asset reference images are horizontal 16:9 sheets or plates. A character
 * sheet sets its panels side by side, so inheriting portrait delivery framing
 * makes every panel unnecessarily narrow.
 */
export function defaultImageSettings(_role: AssetImageRole): {
  aspect: AspectRatio;
  quality: ImageQuality;
} {
  return { aspect: "16:9", quality: "1080p" };
}

/**
 * Shared FAL image dimensions helper.
 * Selects canonical width and height for FAL GPT Image 2.6 Sunburst, whose
 * sides must be multiples of 16 (so 1080p is 1920x1072, as FAL prices it).
 */
export function resolveFalImageDimensions(aspectRatio?: string, resolution?: "1080p" | "2K" | string): { width: number; height: number } {
  const res = resolution === "2K" || resolution === "2k" ? "2K" : "1080p";
  if (res === "2K") {
    if (aspectRatio === "16:9") return { width: 2560, height: 1440 };
    if (aspectRatio === "9:16") return { width: 1440, height: 2560 };
    return { width: 2048, height: 2048 };
  }
  if (aspectRatio === "16:9") return { width: 1920, height: 1072 };
  if (aspectRatio === "9:16") return { width: 1072, height: 1920 };
  return { width: 1072, height: 1072 };
}

/** The shortest and longest clip Hunyuan Foley makes sound for. */
export const FOLEY_DURATION_RANGE_S: [number, number] = [1, 60];
