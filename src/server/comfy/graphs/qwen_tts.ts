import { saveAudioNode } from "./save-audio";

/**
 * Qwen3-TTS ComfyUI graph builder, for flybirdxx's ComfyUI-Qwen-TTS nodes
 * (https://github.com/flybirdxx/ComfyUI-Qwen-TTS).
 *
 * Design makes a voice from a description; clone speaks in the voice of a
 * sample, given its exact transcript. A character's voice is always a clone,
 * so its lines keep one voice; design is how its sample is first made.
 *
 * The nodes pick a model folder under ComfyUI's models/qwen-tts/ by size and
 * kind, not by a file list, so the folder names below are the manifest's
 * record of what to download, not graph inputs.
 */

/** Model folders under ComfyUI's models/qwen-tts/. */
export const QWEN_TTS_DESIGN_MODEL = "Qwen3-TTS-12Hz-1.7B-VoiceDesign";
export const QWEN_TTS_CLONE_MODEL = "Qwen3-TTS-12Hz-1.7B-Base";
/** The size the nodes load; both folders above are 1.7B. */
const MODEL_CHOICE = "1.7B";

/** The languages the model names; anything else is left to its own detection. */
const LANGUAGES = ["Chinese", "English", "German", "Italian", "Portuguese", "Spanish", "Japanese", "Korean", "French", "Russian"];

export type QwenTtsGraphInput =
  | { mode: "design"; text: string; description: string; language?: string | null; seed: number }
  | { mode: "clone"; text: string; referenceAudioPath: string; referenceText: string; language?: string | null; seed: number };

export function qwenTtsLanguage(language: string | null | undefined): string {
  const match = LANGUAGES.find((name) => name.toLowerCase() === (language ?? "").trim().toLowerCase());
  return match ?? "Auto";
}

export function buildQwenTtsGraph(input: QwenTtsGraphInput): Record<string, any> {
  const text = input.text.trim();
  if (!text) throw new Error("Qwen3-TTS requires speech text.");
  /*
    The nodes load outside ComfyUI's model management, so ComfyUI cannot evict
    them for the next H3 render; unloading after each line gives the GPU back.
  */
  const common = {
    model_choice: MODEL_CHOICE,
    device: "auto",
    precision: "bf16",
    language: qwenTtsLanguage(input.language),
    seed: input.seed,
    unload_model_after_generate: true,
  };
  const graph: Record<string, any> = {};
  if (input.mode === "design") {
    const description = input.description.trim();
    if (!description) throw new Error("Qwen3-TTS voice design requires a voice description.");
    graph["30"] = { class_type: "FB_Qwen3TTSVoiceDesign", inputs: { ...common, text, instruct: description } };
  } else {
    const referenceText = input.referenceText.trim();
    if (!input.referenceAudioPath || !referenceText) throw new Error("Qwen3-TTS voice cloning requires a sample and its exact transcript.");
    graph["20"] = { class_type: "LoadAudio", inputs: { audio: input.referenceAudioPath } };
    graph["30"] = {
      class_type: "FB_Qwen3TTSVoiceClone",
      inputs: { ...common, target_text: text, ref_audio: ["20", 0], ref_text: referenceText },
    };
  }
  graph["40"] = saveAudioNode(["30", 0], "Valryn_Speech");
  return graph;
}
