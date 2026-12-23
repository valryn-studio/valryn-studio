import { QWEN_IMAGE_DIM_MULTIPLE } from "../../../media/dims";

export interface QwenImageGraphInput {
  prompt: string;
  width: number;
  height: number;
  seed?: number;
  steps?: number;
  /** Qwen Image 2.1 Turbo: its own checkpoint on its fixed 8-step schedule; `steps` does not apply. */
  turbo?: boolean;
  /**
   * Stored project media paths, in the order the prompt names them. The first
   * is `<image1>`, the second `<image2>`, and so on — the prompt text is the
   * only place that says what each one is for.
   */
  referenceImages?: string[];
}

/*
  Qwen Image 2.1, the vendor template's weights. Filenames are the ComfyUI
  Comfy-Org release; config/models.json lists the same three files.
*/
export const QWEN_IMAGE_MODEL = "qwen_image_2.1_int8_convrot.safetensors";
export const QWEN_IMAGE_TEXT_ENCODER = "qwen3vl_8b_int8_convrot.safetensors";
export const QWEN_IMAGE_VAE = "qwen_image_2.1_vae_bf16.safetensors";

/*
  Qwen Image 2.1 Turbo, as ComfyUI's official Turbo templates (Text to Image
  and Image Edit) run it: the distilled int8 checkpoint in place of the base
  one, the same encoder and VAE, euler at cfg 1, and the checkpoint's own
  8-step schedule through ManualSigmas. The templates' prompt enhancer is off
  by default and is not run (no LLM inside Valryn).
*/
export const QWEN_IMAGE_TURBO_MODEL = "qwen_image_2.1_turbo_int8_convrot.safetensors";
export const QWEN_IMAGE_TURBO_SIGMAS = "1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0";

/**
 * The vendor note allows ten references (`<image1>`..`<image10>`), although
 * the node's autogrow input accepts sixteen. Ten is the documented contract;
 * past it the prompt tags stop being meaningful to the model. Refused rather
 * than trimmed, like every other builder cap.
 */
export const QWEN_IMAGE_MAX_REFERENCE_IMAGES = 10;

/**
 * Qwen's own default (Qwen-Image-2.1 model card and repository: 40 steps); the
 * ComfyUI template ships 25 for speed. In an 8-pair A/B on real storyboards
 * (2026-10-27), 25 tied on seven and drew a duplicate object on one, for about
 * 25% less time; at 25 another storyboard ignored its requested action.
 */
export const QWEN_IMAGE_DEFAULT_STEPS = 40;

/** References are resized to about this many pixels square before encoding. */
const REFERENCE_RESOLUTION = 1024;

const REF_NODE_BASE = 800;

/**
 * Text-to-image and reference-conditioned stills on Qwen Image 2.1.
 *
 * One graph covers both: with no references the encoder sees text only; with
 * references each is loaded and handed to the encoder's `images` autogrow
 * input, which splices them into the sequence as VAE latents. The canvas is
 * always an empty latent at the requested frame, never the first reference's
 * encode — a storyboard is a new picture at the video's frame, not an edit of
 * a reference sheet, and following image_1's aspect would hand H3 an anchor
 * it has to stretch.
 *
 * The vendor template samples with KSampler. This is the same computation
 * spelled with RandomNoise + CFGGuider + BasicScheduler, so the seed lives on
 * `noise_seed` like every other graph here and `reseedGraph` needs no special
 * case. At cfg 1 the guider skips the negative branch, exactly as KSampler
 * does, so the empty negative prompt is inert plumbing.
 */
export function buildQwenImageGraph(input: QwenImageGraphInput): Record<string, any> {
  const { width, height } = input;
  if (width % QWEN_IMAGE_DIM_MULTIPLE !== 0 || height % QWEN_IMAGE_DIM_MULTIPLE !== 0) {
    throw new Error(`Qwen Image needs dimensions that are multiples of ${QWEN_IMAGE_DIM_MULTIPLE}; got ${width}x${height}.`);
  }
  const refs = (input.referenceImages || []).filter(Boolean);
  if (refs.length > QWEN_IMAGE_MAX_REFERENCE_IMAGES) {
    throw new Error(
      `Qwen Image conditions on at most ${QWEN_IMAGE_MAX_REFERENCE_IMAGES} reference images; got ${refs.length}. ` +
        "Remove one before rendering.",
    );
  }
  const seed = input.seed ?? Math.floor(Math.random() * 1000000000);
  if (input.turbo && input.steps !== undefined) {
    throw new Error("Qwen Image Turbo runs its own 8-step schedule; steps cannot be set.");
  }
  const steps = input.steps ?? QWEN_IMAGE_DEFAULT_STEPS;

  const encoderInputs: Record<string, any> = {
    clip: ["11", 0],
    prompt: input.prompt,
    negative_prompt: "",
    resolution: REFERENCE_RESOLUTION,
    vae: ["12", 0],
  };

  const graph: Record<string, any> = {
    "10": {
      class_type: "UNETLoader",
      inputs: { unet_name: input.turbo ? QWEN_IMAGE_TURBO_MODEL : QWEN_IMAGE_MODEL, weight_dtype: "default" },
    },
    "13": { class_type: "QwenImage21Cache", inputs: { model: ["10", 0], device: "auto", dtype: "default" } },
    "11": { class_type: "CLIPLoader", inputs: { clip_name: QWEN_IMAGE_TEXT_ENCODER, type: "qwen_image", device: "default" } },
    "12": { class_type: "VAELoader", inputs: { vae_name: QWEN_IMAGE_VAE } },
    "20": { class_type: "TextEncodeQwenImage21", inputs: encoderInputs },
    "21": {
      class_type: "CFGGuider",
      inputs: { model: ["13", 0], positive: ["20", 0], negative: ["20", 1], cfg: 1.0 },
    },
    "30": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
    "31": input.turbo
      ? { class_type: "ManualSigmas", inputs: { sigmas: QWEN_IMAGE_TURBO_SIGMAS } }
      : { class_type: "BasicScheduler", inputs: { model: ["13", 0], scheduler: "simple", steps, denoise: 1.0 } },
    "32": { class_type: "RandomNoise", inputs: { noise_seed: seed } },
    "40": { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } },
    "50": {
      class_type: "SamplerCustomAdvanced",
      inputs: { noise: ["32", 0], guider: ["21", 0], sampler: ["30", 0], sigmas: ["31", 0], latent_image: ["40", 0] },
    },
    "60": { class_type: "VAEDecode", inputs: { samples: ["50", 0], vae: ["12", 0] } },
    "70": { class_type: "SaveImage", inputs: { filename_prefix: "Valryn_QwenImage", images: ["60", 0] } },
  };

  refs.forEach((file, idx) => {
    const loadId = String(REF_NODE_BASE + idx);
    graph[loadId] = { class_type: "LoadImage", inputs: { image: file } };
    // Autogrow inputs are keyed `<input>.<slot>` in the API format.
    encoderInputs[`images.image_${idx + 1}`] = [loadId, 0];
  });

  return graph;
}
