import { KREA_IMAGE_DIM_MULTIPLE } from "../dims";

/*
  Krea 2 Turbo, as ComfyUI's official "Krea-2 Turbo: Text to Image" int8
  template runs it (workflow/Krea 2 Turbo Text to Image.json): its distilled
  int8 checkpoint, Qwen3-VL 4B as the text encoder, Qwen Image's first VAE,
  euler on the simple schedule for 8 steps at cfg 1 with a zeroed negative. The
  template's prompt enhancer is an LLM and is not run, and its style LoRA is
  off by default and left out.
*/
export const KREA_IMAGE_MODEL = "krea2_turbo_int8_convrot.safetensors";
export const KREA_IMAGE_TEXT_ENCODER = "qwen3vl_4b_fp8_scaled.safetensors";
export const KREA_IMAGE_VAE = "qwen_image_vae.safetensors";
export const KREA_IMAGE_STEPS = 8;

/**
 * Text-to-image stills on Krea 2 Turbo. It takes no references: they are
 * refused, never dropped.
 *
 * The template samples with KSampler. Like the Qwen Image builder this spells
 * the same computation with RandomNoise, CFGGuider and BasicScheduler, so the
 * seed lives on `noise_seed` and `reseedGraph` needs no special case.
 */
export function buildKreaImageGraph(input: { prompt: string; width: number; height: number; seed?: number; referenceImages?: string[] }): Record<string, any> {
  const { width, height } = input;
  if (width % KREA_IMAGE_DIM_MULTIPLE !== 0 || height % KREA_IMAGE_DIM_MULTIPLE !== 0) {
    throw new Error(`Krea 2 Turbo needs dimensions that are multiples of ${KREA_IMAGE_DIM_MULTIPLE}; got ${width}x${height}.`);
  }
  if (input.referenceImages?.length) {
    throw new Error("Krea 2 Turbo draws from text alone; remove the reference images or use Qwen Image.");
  }
  return {
    "10": { class_type: "UNETLoader", inputs: { unet_name: KREA_IMAGE_MODEL, weight_dtype: "default" } },
    "11": { class_type: "CLIPLoader", inputs: { clip_name: KREA_IMAGE_TEXT_ENCODER, type: "krea2", device: "default" } },
    "12": { class_type: "VAELoader", inputs: { vae_name: KREA_IMAGE_VAE } },
    "20": { class_type: "CLIPTextEncode", inputs: { clip: ["11", 0], text: input.prompt } },
    "21": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["20", 0] } },
    "22": { class_type: "CFGGuider", inputs: { model: ["10", 0], positive: ["20", 0], negative: ["21", 0], cfg: 1.0 } },
    "30": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
    "31": { class_type: "BasicScheduler", inputs: { model: ["10", 0], scheduler: "simple", steps: KREA_IMAGE_STEPS, denoise: 1.0 } },
    "32": { class_type: "RandomNoise", inputs: { noise_seed: input.seed ?? Math.floor(Math.random() * 1000000000) } },
    "40": { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } },
    "50": {
      class_type: "SamplerCustomAdvanced",
      inputs: { noise: ["32", 0], guider: ["22", 0], sampler: ["30", 0], sigmas: ["31", 0], latent_image: ["40", 0] },
    },
    "60": { class_type: "VAEDecode", inputs: { samples: ["50", 0], vae: ["12", 0] } },
    "70": { class_type: "SaveImage", inputs: { filename_prefix: "Valryn_Krea2", images: ["60", 0] } },
  };
}
