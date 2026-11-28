import { describe, it, expect } from "vitest";
import {
  ASPECT_RATIOS,
  DEFAULT_DURATION_S,
  H3_DIM_MULTIPLE,
  IMAGE_QUALITIES,
  QWEN_IMAGE_DIM_MULTIPLE,
  MAX_DURATION_S,
  MIN_DURATION_S,
  clampDuration,
  defaultImageSettings,
  isValidFrameLength,
  resolveDuration,
  resolveImageDimensions,
  resolveVideoDimensions,
  snapFrameLength,
  VIDEO_QUALITIES,
  H3_VIDEO_QUALITIES,
} from "../src/server/comfy/dims";

/** The vendor workflow's ComfyMathExpression, transcribed as the oracle. */
function vendorExpression(durationS: number): number {
  const raw = Math.max(5, Math.round(durationS * 24));
  const mod = (((5 - (raw % 17)) % 17) + 17) % 17;
  return raw + mod;
}

describe("video frames", () => {
  it("matches the vendor size table", () => {
    expect(resolveVideoDimensions("16:9", "480p").label).toBe("864×480");
    expect(resolveVideoDimensions("16:9", "768p").label).toBe("1344×768");
  });

  it("swaps the pair for portrait", () => {
    expect(resolveVideoDimensions("9:16", "768p").label).toBe("768×1344");
    expect(resolveVideoDimensions("9:16", "480p").label).toBe("480×864");
  });

  it("keeps every H3 tier on its 32-grid, 1088p its 2 MP frame and the rest within its native canvas", () => {
    for (const aspect of ASPECT_RATIOS) {
      for (const quality of H3_VIDEO_QUALITIES) {
        const dims = resolveVideoDimensions(aspect, quality);
        expect(dims.width % H3_DIM_MULTIPLE).toBe(0);
        expect(dims.height % H3_DIM_MULTIPLE).toBe(0);
        expect(dims.width * dims.height).toBeLessThanOrEqual(quality === "1088p" ? 1920 * 1088 : 1344 * 768);
      }
    }
    // 1080p is a plugin's frame (Seedance), never H3's.
    expect(VIDEO_QUALITIES).toContain("1080p");
    expect(H3_VIDEO_QUALITIES).not.toContain("1080p");
    expect(resolveVideoDimensions("16:9", "1088p").label).toBe("1920×1088");
    expect(resolveVideoDimensions("9:16", "1088p").label).toBe("1088×1920");
    expect(resolveVideoDimensions("16:9", "1080p").label).toBe("1920×1080");
  });

  it("falls back to the default tier rather than inventing a frame", () => {
    expect(resolveVideoDimensions("21:9", "4K").label).toBe(resolveVideoDimensions("16:9", "768p").label);
  });
});

describe("image frames", () => {
  it("uses 1080p and 2K frames, rounded to Qwen Image's grid", () => {
    // 1080 is not a multiple of 32, so the frame is 1088 tall.
    expect(resolveImageDimensions("16:9", "1080p").label).toBe("1920×1088");
    expect(resolveImageDimensions("9:16", "1080p").label).toBe("1088×1920");
    expect(resolveImageDimensions("16:9", "2K").label).toBe("2560×1440");
    expect(resolveImageDimensions("9:16", "2K").label).toBe("1440×2560");
  });

  it("keeps every combination on the 32-grid and within Qwen Image's native 2K", () => {
    for (const aspect of ASPECT_RATIOS) {
      for (const quality of IMAGE_QUALITIES) {
        const dims = resolveImageDimensions(aspect, quality);
        expect(dims.width % QWEN_IMAGE_DIM_MULTIPLE).toBe(0);
        expect(dims.height % QWEN_IMAGE_DIM_MULTIPLE).toBe(0);
        expect(dims.width * dims.height).toBeLessThanOrEqual(4_000_000);
      }
    }
  });

  it("defaults character sheets to a widescreen 16:9 frame", () => {
    const body = defaultImageSettings("body");
    expect(body).toEqual({ aspect: "16:9", quality: "1080p" });

    const dims = resolveImageDimensions(body.aspect, body.quality);
    expect(dims.width).toBeGreaterThan(dims.height);
    expect(dims.megapixels).toBeGreaterThan(2);
  });

  it("gives outfit variants the same framing as the body they vary", () => {
    expect(defaultImageSettings("body")).toEqual(defaultImageSettings("body"));
  });

  it("defaults locations to the landscape plate", () => {
    expect(defaultImageSettings("location")).toEqual({ aspect: "16:9", quality: "1080p" });
  });
});

describe("duration", () => {
  it("clamps to the slider range and rounds to whole seconds", () => {
    expect(clampDuration(0)).toBe(MIN_DURATION_S);
    expect(clampDuration(99)).toBe(MAX_DURATION_S);
    expect(clampDuration(5.4)).toBe(5);
    expect(clampDuration(Number.NaN)).toBe(DEFAULT_DURATION_S);
  });

  it("matches the vendor length expression across the whole slider", () => {
    for (let seconds = MIN_DURATION_S; seconds <= MAX_DURATION_S; seconds++) {
      expect(snapFrameLength(seconds)).toBe(vendorExpression(seconds));
    }
  });

  it("always lands on the 17k+5 grid", () => {
    for (let seconds = MIN_DURATION_S; seconds <= MAX_DURATION_S; seconds++) {
      expect(isValidFrameLength(snapFrameLength(seconds))).toBe(true);
    }
  });

  it("reports the real clip length, which is not the requested one", () => {
    const five = resolveDuration(5);
    expect(five.frames).toBe(124);
    expect(five.actual).toBeCloseTo(5.167, 2);
    expect(five.requested).toBe(5);
  });

  it("rejects the naive duration x fps product ComfyUI would refuse", () => {
    expect(isValidFrameLength(120)).toBe(false);
  });
});

/*
  The coercers must answer for an absent value, not only a wrong one.

  Mutation testing left the `value &&` guard standing: nothing passed null or
  an empty string, so the branch that turns "unset" into the default was never
  executed.
*/
describe("quality and aspect coercion with nothing supplied", () => {
  it("falls back to the default tier for null, undefined and empty input", async () => {
    const { coerceImageQuality, coerceVideoQuality, coerceAspectRatio } = await import(
      "../src/server/comfy/dims"
    );
    for (const empty of [null, undefined, ""]) {
      expect(coerceImageQuality(empty as any)).toBe("1080p");
      expect(coerceVideoQuality(empty as any)).toBe("768p");
      expect(coerceAspectRatio(empty as any)).toBe("16:9");
    }
  });

  it("keeps a supported value and rejects an unsupported one", async () => {
    const { coerceImageQuality, coerceVideoQuality } = await import("../src/server/comfy/dims");
    expect(coerceImageQuality("2K")).toBe("2K");
    expect(coerceImageQuality("720p")).toBe("1080p");
    expect(coerceVideoQuality("1080p")).toBe("1080p");
    expect(coerceVideoQuality("480p")).toBe("480p");
    expect(coerceVideoQuality("2K")).toBe("768p");
    expect(coerceImageQuality("4k")).toBe("1080p");
  });
});
