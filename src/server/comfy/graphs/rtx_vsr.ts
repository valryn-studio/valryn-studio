/*
  RTX Video Super Resolution upscaling, built from the official template of
  Comfy-Org's NVIDIA RTX nodes (workflow/RTX Video Super Resolution Upscale
  Video.json): LoadVideo → GetVideoComponents → RTXVideoSuperResolution
  (ULTRA, strength 1, 8-bit RGB) → CreateVideo (the source's fps) →
  SaveVideo, the template's nodes and defaults. Stated deviations:
  - `target dimensions` in place of `scale by multiplier` 2: the frame covers
    the target exactly, at whatever factor the source needs (the effect goes
    up to 4x);
  - no audio into CreateVideo: the original is muxed back untouched.
  The effect runs frame by frame on the card's Tensor Cores with no weights
  to download; it needs an RTX GPU and the `comfyui_nvidia_rtx_nodes` custom
  node with its `nvidia-vfx` package.
*/

/** The template's quality level, the effect's best. */
export const RTX_VSR_QUALITY = "ULTRA";
/** The largest factor the effect upscales by. */
export const RTX_VSR_MAX_SCALE = 4;

/**
 * The size the effect renders a `source` frame at so it covers `frame`:
 * scaled uniformly, rounded up to the 8-pixel grid the node rounds to, at
 * most RTX_VSR_MAX_SCALE (the last fit scales the rest). Null when the source
 * already covers the frame: there is nothing to upscale.
 */
export function rtxVsrSize(
  source: { width: number; height: number },
  frame: { width: number; height: number },
): { width: number; height: number } | null {
  const cover = Math.max(frame.width / source.width, frame.height / source.height);
  if (cover <= 1) return null;
  const scale = Math.min(cover, RTX_VSR_MAX_SCALE);
  const grid = (value: number) => Math.ceil(value / 8) * 8;
  return { width: grid(source.width * scale), height: grid(source.height * scale) };
}

export function buildRtxVsrGraph(options: { video: string; width: number; height: number; prefix: string }): Record<string, any> {
  return {
    "6": { class_type: "LoadVideo", inputs: { file: options.video } },
    "7": { class_type: "GetVideoComponents", inputs: { video: ["6", 0] } },
    "1": {
      class_type: "RTXVideoSuperResolution",
      inputs: {
        images: ["7", 0],
        resize_type: "target dimensions",
        "resize_type.width": options.width,
        "resize_type.height": options.height,
        quality: RTX_VSR_QUALITY,
        strength: 1,
        image_encoding: "8-bit RGB",
      },
    },
    "8": { class_type: "CreateVideo", inputs: { images: ["1", 0], fps: ["7", 2] } },
    "9": { class_type: "SaveVideo", inputs: { video: ["8", 0], filename_prefix: options.prefix, format: "auto", codec: "auto" } },
  };
}
