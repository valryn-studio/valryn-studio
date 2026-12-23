import { DEFAULT_DURATION_S, H3_DIM_MULTIPLE, H3_FPS, snapFrameLength } from "../../../media/dims";

/**
 * Base graph — T2VA / I2VA / FL2VA / L2VA, all on the fl2va checkpoint.
 *
 * Node contract verified against a live ComfyUI /object_info:
 *
 *   MiniMaxH3ImageToVideo
 *     required: clip, vae, prompt, width, height, length
 *     optional: first_frame, last_frame
 *
 * Note the differences from the Ref2VA node: there is NO audio_vae input here
 * (audio is decoded from the packed latent by VAEDecodeAudio downstream), and
 * the anchors are first_frame / last_frame, not start_image / end_image.
 *
 * The optional anchors are what separate the four modes:
 *
 *   T2VA  — no anchors
 *   I2VA  — first_frame only
 *   FL2VA — first_frame + last_frame
 *   L2VA  — last_frame only (the opening is inferred)
 */

export type H3BaseMode = "T2VA" | "I2VA" | "FL2VA" | "L2VA";

/** The video VAE ComfyUI's H3 templates load (int8 convrot, 2.6 GB). */
export const H3_VIDEO_VAE = "minimax_h3_video_vae_int8_convrot.safetensors";

/** Steps for a full render, as ComfyUI's H3 templates ship them. */
export const H3_FULL_STEPS = 20;

/*
  Turbo, as ComfyUI's official H3 templates wire their "Enable Lightning LoRA"
  switch: LoraLoaderModelOnly at strength 1 between the UNET and both the
  scheduler and the guider. Text and Image to Video load lightx2v's fl2v LoRA
  at 8 steps; Reference to Video loads Comfy-Org's ref2v LoRA at 4.
*/
export const H3_TURBO = {
  fl2va: { lora: "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors", steps: 8 },
  ref2va: { lora: "minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors", steps: 4 },
} as const;

/**
 * Put a Turbo LoRA between the UNET (node "10") and everything that samples
 * from it. Shared by both H3 builders so the two cannot wire it differently.
 */
export function applyH3Turbo(graph: Record<string, any>, loraFilename: string): void {
  graph["15"] = {
    class_type: "LoraLoaderModelOnly",
    inputs: { model: ["10", 0], lora_name: loraFilename, strength_model: 1 },
  };
  graph["21"].inputs.model = ["15", 0];
  graph["35"].inputs.model = ["15", 0];
}

export interface H3BaseGraphInput {
  prompt: string;
  mode?: H3BaseMode;
  width?: number;
  height?: number;
  duration_s?: number;
  fps?: number;
  steps?: number;
  seed?: number;
  sampler?: string;
  scheduler?: string;
  startFrameFilename?: string;
  endFrameFilename?: string;
  /** Optional soundtrack guide, anchored with the opening frame at pixel frame 0. */
  guideAudioFilename?: string;
  modelFilename?: string;
  clipFilename?: string;
  videoVaeFilename?: string;
  audioVaeFilename?: string;
  /** Render with the fl2v Turbo LoRA at its template's steps; `steps` still wins when given. */
  turbo?: boolean;
}

export function buildH3BaseGraph(input: H3BaseGraphInput): Record<string, any> {
  const width = input.width || 1344;
  const height = input.height || 768;
  if (width % H3_DIM_MULTIPLE !== 0 || height % H3_DIM_MULTIPLE !== 0) {
    throw new Error(
      `H3 needs dimensions that are multiples of ${H3_DIM_MULTIPLE}; got ${width}x${height}. ` +
        "Resolve them through resolveVideoDimensions().",
    );
  }
  const fps = input.fps || H3_FPS;
  const length = snapFrameLength(input.duration_s ?? DEFAULT_DURATION_S, fps);
  /*
    20 steps, which is what ComfyUI's H3 templates ship for T2V, I2V and R2V
    alike; Turbo renders at its LoRA's. Steps cost close to linearly.
  */
  const steps = input.steps || (input.turbo ? H3_TURBO.fl2va.steps : H3_FULL_STEPS);
  const seed = input.seed !== undefined && input.seed !== null ? input.seed : Math.floor(Math.random() * 1000000000);

  const modelFilename = input.modelFilename || "minimax_h3_fl2va_pruned_int8_convrot.safetensors";
  const clipFilename = input.clipFilename || "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors";
  const videoVaeFilename = input.videoVaeFilename || H3_VIDEO_VAE;
  const audioVaeFilename = input.audioVaeFilename || "minimax_h3_audio_vae_fp32.safetensors";

  const graph: Record<string, any> = {
    "10": {
      class_type: "UNETLoader",
      inputs: { unet_name: modelFilename, weight_dtype: "default" },
    },
    "11": {
      class_type: "CLIPLoader",
      inputs: { clip_name: clipFilename, type: "minimax", device: "default" },
    },
    "12": {
      class_type: "VAELoader",
      inputs: { vae_name: videoVaeFilename },
    },
    "13": {
      class_type: "VAELoader",
      inputs: { vae_name: audioVaeFilename },
    },
    "20": {
      class_type: "KSamplerSelect",
      inputs: { sampler_name: input.sampler || "res_multistep" },
    },
    "21": {
      class_type: "BasicScheduler",
      inputs: {
        scheduler: input.scheduler || "simple",
        steps,
        denoise: 1.0,
        model: ["10", 0],
      },
    },
    "22": {
      class_type: "RandomNoise",
      inputs: { noise_seed: seed },
    },
    "30": {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: {
        prompt: input.prompt,
        width,
        height,
        length,
        clip: ["11", 0],
        // This node takes only the video VAE; audio is pulled out of the
        // packed latent by VAEDecodeAudio below.
        vae: ["12", 0],
      },
    },
    "35": {
      class_type: "BasicGuider",
      inputs: { model: ["10", 0], conditioning: ["30", 0] },
    },
    "40": {
      class_type: "SamplerCustomAdvanced",
      inputs: {
        noise: ["22", 0],
        guider: ["35", 0],
        sampler: ["20", 0],
        sigmas: ["21", 0],
        latent_image: ["30", 1],
      },
    },
    "50": {
      class_type: "VAEDecode",
      inputs: { samples: ["40", 0], vae: ["12", 0] },
    },
    "51": {
      class_type: "VAEDecodeAudio",
      inputs: { samples: ["40", 0], vae: ["13", 0] },
    },
    "60": {
      class_type: "CreateVideo",
      inputs: { images: ["50", 0], audio: ["51", 0], fps, bit_depth: 8, color_space: "sRGB", codec: "none" },
    },
    "70": {
      class_type: "SaveVideo",
      inputs: {
        video: ["60", 0],
        filename_prefix: "valryn/Valryn_H3_Base",
        format: "auto",
        codec: "auto",
      },
    },
  };

  /*
    An anchor is loaded at whatever size the library holds and handed over as-is,
    because the node resizes it itself — and does so per slot, deliberately.

    From `comfy_extras/nodes_minimax_h3.py` at the commit Modal pins:

        if first_frame is not None:
            # geometry anchor: plain stretch to canvas
            img = _resize(first_frame[:1], width, height, "disabled")
        if last_frame is not None:
            # follower: aspect-preserving cover-crop
            img = _resize(last_frame[:1], width, height, "center")

    and `_resize` is `comfy.utils.common_upscale(..., "lanczos", crop)` — the
    same call an `ImageScale` node makes. So an ImageScale in front of this is a
    literal duplicate that resamples twice and overrides the asymmetry on the
    way past. The opening frame is the shot's geometry, so it is stretched
    rather than cropped and no content is lost; the closing frame follows it and
    is cover-cropped to agree.

    There WAS an ImageScale here, on the reasoning that the vendored I2V
    template scales before the node so we must too. The template scales because
    it derives `width`/`height` FROM the image — it needs the size, not the
    resize — and the belief that an unscaled anchor is letterboxed into black
    bars was invented: `crop: "disabled"` stretches, it never pads.

    The live consequence is that an anchor whose aspect differs from the
    project's — a 9:16 still in a 16:9 film — is stretched rather than cropped.
    That is upstream's documented choice, and it is left as upstream's.
  */
  if (input.guideAudioFilename && !input.startFrameFilename) {
    throw new Error("MiniMax H3 guide audio requires an opening frame anchor.");
  }

  if (input.startFrameFilename) {
    graph["80"] = { class_type: "LoadImage", inputs: { image: input.startFrameFilename } };
    if (input.guideAudioFilename) {
      graph["82"] = { class_type: "LoadAudio", inputs: { audio: input.guideAudioFilename } };
      graph["36"] = {
        class_type: "MiniMaxH3AddGuide",
        inputs: {
          positive: ["30", 0],
          vae: ["12", 0],
          audio_vae: ["13", 0],
          latent: ["30", 1],
          image: ["80", 0],
          audio: ["82", 0],
          frame_idx: 0,
        },
      };
      graph["35"].inputs.conditioning = ["36", 0];
    } else {
      graph["30"].inputs.first_frame = ["80", 0];
    }
  }

  if (input.endFrameFilename) {
    graph["81"] = { class_type: "LoadImage", inputs: { image: input.endFrameFilename } };
    graph["30"].inputs.last_frame = ["81", 0];
  }

  if (input.turbo) applyH3Turbo(graph, H3_TURBO.fl2va.lora);

  return graph;
}
