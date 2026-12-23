/*
  The SeedVR2 7B detail pass: SeedVR2 run at the source's own size, so it
  only restores and adds detail, before the upscaler (Proteus or RTX VSR)
  takes the result to the target. Measured 2026-11-14 on four 1344x768 H3
  takes on an RTX 5080: at the source size it takes about 16 s of GPU per
  second of video, a fifth of a direct 2x, and leaves no seam where a direct
  2x left one on flat metal; it redraws more of the picture than Proteus
  alone (lower fidelity to the take, more shimmer), so it stays an opt-in
  finishing pass. Built from
  ComfyUI's official template "SeedVR2 3B Int8: Upscale Video"
  (workflow/SeedVR2 3B Int8 Upscale Video.json), its subgraph flattened:
  LoadVideo → GetVideoComponents → ResizeImageMaskNode (lanczos, the source's
  size) → SeedVR2Preprocess → VAEEncodeTiled → SeedVR2TemporalChunk →
  SeedVR2Conditioning → KSampler (1 step, cfg 1, euler/simple, denoise 1,
  the template's fixed seed) → SeedVR2TemporalMerge → VAEDecodeTiled →
  SeedVR2PostProcessing → CreateVideo (the source's fps) → SaveVideo. Stated
  deviations from the template:
  - the 7B INT8 weights (Comfy-Org's `seedvr2_7b_int8_convrot`), same VAE: 3B
    was harsher (over-sharpened, blotchy skin) and less steady;
  - tiles of 1024 (overlap 128, temporal 64/8) for encode and decode;
  - temporal chunking on, manual, 21 frames with an overlap of 2, so a
    segment fits a 16 GB card;
  - LAB colour correction against the source frames (the template has none);
  - no audio into CreateVideo: the original is muxed back untouched.
  The caller pads each clip with mirrored warm-up and tail frames to 4n+1
  frames (`detailPadding`) and trims them off the output.
*/

/** Comfy-Org's weights (ComfyUI/models/diffusion_models and models/vae), the manifest's `detail` pack. */
export const SEEDVR2_UNET = "seedvr2_7b_int8_convrot.safetensors";
export const SEEDVR2_VAE = "seedvr2_ema_vae_fp16.safetensors";
/** The template's sampler seed, fixed. */
export const SEEDVR2_SEED = 959948902156062;
/** Frames per temporal chunk in the sampler, and the overlap between chunks. */
export const SEEDVR2_CHUNK_FRAMES = 21;
export const SEEDVR2_CHUNK_OVERLAP = 2;
/** Mirrored frames put before a clip so the model's first real frame is not its cold start. */
export const SEEDVR2_WARMUP_FRAMES = 4;

/**
 * The mirrored frames a clip of `frames` is padded with: up to
 * SEEDVR2_WARMUP_FRAMES before it, and after it at least a chunk's worth so
 * the padded clip is 4n+1 frames, the length the model's VAE takes.
 */
export function detailPadding(frames: number): { head: number; tail: number } {
  const head = Math.min(SEEDVR2_WARMUP_FRAMES, Math.max(0, frames - 1));
  let tail = SEEDVR2_CHUNK_FRAMES;
  while ((head + frames + tail) % 4 !== 1) tail++;
  return { head, tail };
}

export function buildSeedVR2Graph(options: { video: string; width: number; height: number; prefix: string }): Record<string, any> {
  const tiles = { tile_size: 1024, overlap: 128, temporal_size: 64, temporal_overlap: 8 };
  return {
    "73": { class_type: "LoadVideo", inputs: { file: options.video } },
    "74": { class_type: "GetVideoComponents", inputs: { video: ["73", 0] } },
    "51": { class_type: "VAELoader", inputs: { vae_name: SEEDVR2_VAE } },
    "52": { class_type: "UNETLoader", inputs: { unet_name: SEEDVR2_UNET, weight_dtype: "default" } },
    "57": {
      class_type: "ResizeImageMaskNode",
      inputs: {
        input: ["74", 0],
        resize_type: "scale dimensions",
        "resize_type.width": options.width,
        "resize_type.height": options.height,
        "resize_type.crop": "center",
        scale_method: "lanczos",
      },
    },
    "58": { class_type: "SeedVR2Preprocess", inputs: { resized_images: ["57", 0] } },
    "48": { class_type: "VAEEncodeTiled", inputs: { pixels: ["58", 0], vae: ["51", 0], ...tiles } },
    "99": {
      class_type: "SeedVR2TemporalChunk",
      inputs: {
        latent: ["48", 0],
        temporal_overlap: SEEDVR2_CHUNK_OVERLAP,
        chunking_mode: "manual",
        "chunking_mode.frames_per_chunk": SEEDVR2_CHUNK_FRAMES,
      },
    },
    "61": { class_type: "SeedVR2Conditioning", inputs: { model: ["52", 0], vae_conditioning: ["99", 0] } },
    "54": {
      class_type: "KSampler",
      inputs: {
        model: ["52", 0],
        positive: ["61", 0],
        negative: ["61", 1],
        latent_image: ["99", 0],
        seed: SEEDVR2_SEED,
        steps: 1,
        cfg: 1,
        sampler_name: "euler",
        scheduler: "simple",
        denoise: 1,
      },
    },
    "100": { class_type: "SeedVR2TemporalMerge", inputs: { latents: ["54", 0], temporal_overlap: ["99", 1] } },
    "55": { class_type: "VAEDecodeTiled", inputs: { samples: ["100", 0], vae: ["51", 0], ...tiles } },
    "59": {
      class_type: "SeedVR2PostProcessing",
      inputs: { images: ["55", 0], original_resized_images: ["57", 0], color_correction_method: "lab" },
    },
    "75": { class_type: "CreateVideo", inputs: { images: ["59", 0], fps: ["74", 2] } },
    "76": { class_type: "SaveVideo", inputs: { video: ["75", 0], filename_prefix: options.prefix, format: "auto", codec: "auto" } },
  };
}
