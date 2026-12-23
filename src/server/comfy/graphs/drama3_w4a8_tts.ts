import { saveAudioNode } from "./save-audio";

/**
 * Fish Audio Drama 3 on Local: ComfyUI graph builder for PedroMarinhoDev's
 * ComfyUI-Drama3 nodes (https://github.com/PedroMarinhoDev/ComfyUI-Drama3),
 * from the pack's voice-cloning example
 * (example_workflows/drama3_voice_clone.json), with the W4A8 build of the
 * weights.
 *
 * It speaks as `drama3_tts.ts` does on Modal and RunningHub: cloning only,
 * from a sample and its exact transcript, the line sent as written with its
 * directions and cues. The routed experts (17 GiB) stay in system RAM and
 * stream to the GPU, so it runs on a 16 GB card with 32 GB of RAM.
 */

/** The checkpoint and codec, by the filenames the loaders pick them by. */
export const DRAMA3_W4A8_MODEL = "drama3_w4a8experts_bf16.safetensors";
export const DRAMA3_CODEC_MODEL = "drama3_codec.safetensors";
/**
 * The template's loader, its experts not pinned: pinning fails with a CUDA
 * out-of-memory error where Windows caps shared GPU memory below them, and
 * keeps them held until ComfyUI restarts.
 */
const LOADER = { experts: "in RAM", expert_cache_gb: 0, second_gpu: "none", split_layer: 0, pin_experts: false };
/** The template's sampling, which is the node's own default (Fish Audio's server and Space). */
const CONTROLS = {
  temperature: 1.0,
  top_p: 0.9,
  top_k: 0,
  /** 0 sizes each chunk's cap from its text. */
  max_frames: 0,
  split_long_text: true,
  speakers: "one take per line",
  voice_guidance: 0,
};

export interface Drama3W4A8TtsGraphInput {
  text: string;
  referenceAudioPath: string;
  referenceText: string;
  seed: number;
}

export function buildDrama3W4A8TtsGraph(input: Drama3W4A8TtsGraphInput): Record<string, any> {
  const text = input.text.trim();
  if (!text) throw new Error("Drama 3 requires speech text.");
  const referenceText = input.referenceText.trim();
  if (!input.referenceAudioPath || !referenceText) throw new Error("Drama 3 voice cloning requires a sample and its exact transcript.");
  return {
    "1": { class_type: "LoadAudio", inputs: { audio: input.referenceAudioPath } },
    "2": { class_type: "Drama3CodecLoader", inputs: { codec_name: DRAMA3_CODEC_MODEL } },
    "3": { class_type: "Drama3EncodeVoice", inputs: { codec: ["2", 0], audio: ["1", 0], transcript: referenceText } },
    "4": { class_type: "Drama3Loader", inputs: { model_name: DRAMA3_W4A8_MODEL, ...LOADER } },
    "5": {
      class_type: "Drama3Generate",
      inputs: { model: ["4", 0], text, "voices.voice0": ["3", 0], seed: Math.abs(Math.trunc(input.seed)), ...CONTROLS },
    },
    "6": { class_type: "Drama3Decode", inputs: { codec: ["2", 0], codes: ["5", 0], shorten_long_pauses: true } },
    "7": saveAudioNode(["6", 0], "Valryn_Speech"),
  };
}
