import { saveAudioNode } from './save-audio';

/*
  Hunyuan Video Foley, the sound effects model on Local and Modal, through phazei's
  ComfyUI-HunyuanVideo-Foley nodes (github.com/phazei/ComfyUI-HunyuanVideo-Foley,
  a fork of Tencent Hunyuan's HunyuanVideo-Foley; ComfyUI has no official
  template for it). Built from that pack's example workflow,
  `example_workflows/HunyuanVideoFoleyExample.json`: HunyuanModelLoader (bf16,
  quantization auto) and HunyuanDependenciesLoader (DAC-VAE, Synchformer) →
  HunyuanFoleySampler (CFG 4.5, 50 steps, euler, batch 1) → its first audio.
  Stated deviations:
  - the fp8 (e4m3fn) main model, not fp16: the same weights stored in fp8,
    which the loader's auto quantization keeps in fp8, so the XXL model fits
    a 16 GB card beside the extractors;
  - the take is read by ComfyUI's own LoadVideo and GetVideoComponents,
    not VideoHelperSuite's loader, and the sampler
    takes the take's own frame rate from it;
  - the negative prompt is empty: the template's is written for its sample
    clip, and Valryn sends no text the caller did not write;
  - force_offload on, so the GPU is free for the next H3 render;
  - torch.compile and BlockSwap are left out, as optional accelerators.
  Without a take it renders from the prompt alone (the sampler's
  text-to-audio mode). The SigLIP2 and CLAP encoders are fetched by the nodes
  into the Hugging Face cache on their first run.
*/

/** Files under ComfyUI's models/foley/, from phazei/HunyuanVideo-Foley. */
export const FOLEY_MODEL_FILE = 'hunyuanvideo_foley_fp8_e4m3fn.safetensors';
export const FOLEY_VAE_FILE = 'vae_128d_48k_fp16.safetensors';
export const FOLEY_SYNCHFORMER_FILE = 'synchformer_state_dict_fp16.safetensors';
/** The shortest and longest the sampler renders, in seconds. */
export const FOLEY_DURATION_RANGE_S: [number, number] = [1, 60];

export interface HunyuanFoleyGraphInput {
  prompt: string;
  duration: number;
  seed: number;
  sourceVideoPath?: string;
}

export function buildHunyuanFoleyGraph(input: HunyuanFoleyGraphInput): Record<string, any> {
  const { prompt } = input;
  if (!prompt.trim()) throw new Error('Hunyuan Video Foley requires a prompt.');
  const [shortest, longest] = FOLEY_DURATION_RANGE_S;
  if (!(input.duration >= shortest && input.duration <= longest)) {
    throw new Error(`Hunyuan Video Foley renders ${shortest} to ${longest} s; asked for ${input.duration} s.`);
  }
  const sampler: Record<string, any> = {
    hunyuan_model: ['10', 0],
    hunyuan_deps: ['11', 0],
    frame_rate: 24,
    duration: input.duration,
    prompt,
    negative_prompt: '',
    cfg_scale: 4.5,
    steps: 50,
    sampler: 'euler',
    batch_size: 1,
    seed: input.seed,
    force_offload: true,
  };
  const graph: Record<string, any> = {
    '10': { class_type: 'HunyuanModelLoader', inputs: { model_name: FOLEY_MODEL_FILE, precision: 'bf16', quantization: 'auto' } },
    '11': { class_type: 'HunyuanDependenciesLoader', inputs: { vae_name: FOLEY_VAE_FILE, synchformer_name: FOLEY_SYNCHFORMER_FILE } },
    '30': { class_type: 'HunyuanFoleySampler', inputs: sampler },
    '40': saveAudioNode(['30', 0], 'Valryn_SFX'),
  };
  if (input.sourceVideoPath) {
    graph['20'] = { class_type: 'LoadVideo', inputs: { file: input.sourceVideoPath } };
    graph['21'] = { class_type: 'GetVideoComponents', inputs: { video: ['20', 0] } };
    sampler.image = ['21', 0];
    sampler.frame_rate = ['21', 2];
  }
  return graph;
}
