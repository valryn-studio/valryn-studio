import { saveAudioNode } from "./save-audio";

/**
 * Breeze TTS 2 ComfyUI graph builder, for saganaki22's ComfyUI-Breeze-TTS-2
 * nodes (https://github.com/saganaki22/ComfyUI-Breeze-TTS-2), from the pack's
 * example workflow (example_workflows/breeze_tts2_example_workflow.json).
 *
 * Like Qwen3-TTS: design makes a voice from a description, clone speaks in the
 * voice of a sample given its exact transcript. A voice's sample and transcript
 * are the same whichever engine speaks it, so a character keeps one voice.
 *
 * The loader finds its checkpoint under ComfyUI's models/breezetts2/ by the
 * model label below; the folder name is the manifest's record of what to
 * download, not a graph input.
 */

/** The model folder under ComfyUI's models/breezetts2/. */
export const BREEZE_TTS_FOLDER = "drbaph_Breeze-TTS-2-comfyui";
/** The int8 hybrid build: bf16 speed in about 5.5 GiB, the pack's recommended build. */
const MODEL_LABEL = "int8 hybrid (recommended)";
/** The template's sampling defaults for every generate node. */
const CONTROLS = {
  max_new_tokens: 1500,
  temperature: 0.9,
  top_k: 50,
  top_p: 1,
  repetition_penalty: 1.1,
  depth_temperature: 0.9,
  depth_top_k: 50,
  depth_top_p: 1,
};
/** The template's guidance: 1 clones the reference as it is, 4 follows a description. */
const CLONE_CFG = 1;
const DESIGN_CFG = 4;
/** The node's seed range; 0 means "random", so a seed is folded into 1..2^31-1. */
const SEED_MAX = 2 ** 31 - 1;

export type BreezeTtsGraphInput =
  | { mode: "design"; text: string; description: string; seed: number }
  | { mode: "clone"; text: string; referenceAudioPath: string; referenceText: string; seed: number };

export function breezeSeed(seed: number): number {
  return (Math.abs(Math.trunc(seed)) % (SEED_MAX - 1)) + 1;
}

export function buildBreezeTtsGraph(input: BreezeTtsGraphInput): Record<string, any> {
  const text = input.text.trim();
  if (!text) throw new Error("Breeze TTS 2 requires speech text.");
  const graph: Record<string, any> = {
    "10": {
      class_type: "BreezeTTS2LoadModel",
      /*
        Eager decode, not the template's cuda_graphs: CUDA graphs pin the
        weights in VRAM, and ComfyUI must be able to evict them for the next
        H3 render. Weights are installed by Valryn, never fetched mid-render.
      */
      inputs: { model: MODEL_LABEL, dtype: "auto", device: "auto", attention: "auto", decode_mode: "eager", download_if_missing: false },
    },
  };
  const common = { breeze_model: ["10", 0], text, ...CONTROLS, seed: breezeSeed(input.seed) };
  if (input.mode === "design") {
    const description = input.description.trim();
    if (!description) throw new Error("Breeze TTS 2 voice design requires a voice description.");
    graph["30"] = { class_type: "BreezeTTS2VoiceDesign", inputs: { ...common, instruction: description, cfg_scale: DESIGN_CFG } };
  } else {
    const referenceText = input.referenceText.trim();
    if (!input.referenceAudioPath || !referenceText)
      throw new Error("Breeze TTS 2 voice cloning requires a sample and its exact transcript.");
    graph["20"] = { class_type: "LoadAudio", inputs: { audio: input.referenceAudioPath } };
    graph["30"] = {
      class_type: "BreezeTTS2VoiceClone",
      inputs: { ...common, reference_audio: ["20", 0], reference_text: referenceText, cfg_scale: CLONE_CFG },
    };
  }
  graph["40"] = saveAudioNode(["30", 0], "Valryn_Speech");
  return graph;
}
