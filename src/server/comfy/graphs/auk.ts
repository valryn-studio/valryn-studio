import path from "node:path";
import { saveAudioNode } from "./save-audio";

/*
  AuK speech enhancement, built from the official template of Tencent
  Hunyuan's ComfyUI-AuK nodes (comfyui/workflows/auk.json in
  github.com/Tencent-Hunyuan/AuK): AuKModelLoader (AuK base, cuda:0, bf16) →
  LoadAudio → AuKGenerateEdit → SaveAudioAdvanced (MP3, save-audio.ts), with the
  template's sampler settings (32 steps, CFG 2, sway -1, seed 42) and its
  Prompt Enhancer off. Stated deviations:
  - the instruction is the AuK cookbook's "Enhance speech" task, and
    generation_seconds the piece's own length: a same-length edit has nothing
    to estimate;
  - cpu_offload on: the Qwen encoder and the DiT take turns on the GPU, so
    base AuK peaks near 10.5 GB and fits a 16 GB card (about a second more a
    piece);
  - the weights are named by absolute path under the connection's models
    folder (`models/auk/`), or, for a connection that names none, relative
    to AUK_HOME, which must then be that folder.
  The Prompt Enhancer stays off because it calls a language model, and
  Valryn makes none. AuK reads its instruction through the Qwen2.5-Omni-3B
  encoder; nothing is generated as text.

  AuK holds a piece's source and its output in one 30-second sequence, so a
  piece is at most AUK_PIECE_MAX_S; the job (`queue/media/voice.ts`) splits a
  longer file at its pauses. It answers at 24 kHz.

  A job on this computer runs the same settings without ComfyUI
  (`media/auk.ts`), so AuK's memory goes when it is done; the two models take
  turns there without `cpu_offload`.
*/

/** The AuK cookbook's speech-enhancement instruction, sent as written. */
export const AUK_ENHANCE_INSTRUCTION = "Preserve all speakers, remove noise and reverberation, and output clean speech of the same length.";
/** Where the weights live, under ComfyUI's models folder: AuK base and its Qwen2.5-Omni-3B encoder, each a folder the node loads whole. */
export const AUK_FOLDER = "auk";
export const AUK_CHECKPOINT_FOLDER = "AuK";
export const AUK_ENCODER_FOLDER = "Qwen2.5-Omni-3B";
export const AUK_CHECKPOINT_FILE = "auk_base.safetensors";
/** The longest piece: source and output share a 30 s sequence, less a margin for the model's frame rounding. */
export const AUK_PIECE_MAX_S = 14;
/** The rate AuK writes. */
export const AUK_SAMPLE_RATE = 24000;
/** The template's loader, with cpu_offload on (above). */
export const AUK_LOADER = { device: "cuda:0", dtype: "bf16", cpu_offload: true };
/** The template's sampler and seed. */
export const AUK_SAMPLING = { seed: 42, nfe_steps: 32, cfg_strength: 2.0, sway_sampling_coef: -1.0 };

/** The checkpoint and encoder paths the loader reads: absolute under `modelsDir`, else relative to AUK_HOME. */
export function aukWeightPaths(modelsDir: string | null): { checkpoint: string; encoder: string } {
  const relative = { checkpoint: `${AUK_CHECKPOINT_FOLDER}/${AUK_CHECKPOINT_FILE}`, encoder: AUK_ENCODER_FOLDER };
  if (!modelsDir) return relative;
  const base = path.join(modelsDir, AUK_FOLDER);
  return { checkpoint: path.join(base, relative.checkpoint), encoder: path.join(base, relative.encoder) };
}

export function buildAukEnhanceGraph(options: {
  audio: string;
  seconds: number;
  modelsDir: string | null;
  prefix: string;
}): Record<string, any> {
  if (!(options.seconds > 0 && options.seconds <= AUK_PIECE_MAX_S)) {
    throw new Error(`AuK enhances at most ${AUK_PIECE_MAX_S} s at a time; this piece is ${options.seconds} s.`);
  }
  const weights = aukWeightPaths(options.modelsDir);
  return {
    "1": {
      class_type: "AuKModelLoader",
      inputs: { checkpoint_path: weights.checkpoint, config_path: "", qwen_path: weights.encoder, ...AUK_LOADER },
    },
    "2": { class_type: "LoadAudio", inputs: { audio: options.audio } },
    "3": {
      class_type: "AuKGenerateEdit",
      inputs: {
        engine: ["1", 0],
        input_audio: ["2", 0],
        instruction: AUK_ENHANCE_INSTRUCTION,
        generation_seconds: options.seconds,
        use_prompt_enhancer: false,
        ...AUK_SAMPLING,
      },
    },
    "5": saveAudioNode(["3", 0], options.prefix),
  };
}
