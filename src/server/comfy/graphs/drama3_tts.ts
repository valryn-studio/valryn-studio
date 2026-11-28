import { saveAudioNode } from "./save-audio";

/**
 * Fish Audio Drama 3 ComfyUI graph builder, for RunningHub's ComfyUI-RH-Drama-3
 * nodes (https://github.com/RH-RunningHub/ComfyUI-RH-Drama-3), from the pack's
 * voice-cloning example (examples/drama3_clone_api.json).
 *
 * Drama 3 only clones: it speaks in the voice of a sample, given its exact
 * transcript, and has no voice design. A voice's sample and transcript are the
 * same whichever engine speaks it, so a voice Qwen3-TTS or Breeze TTS 2 designed
 * keeps its voice when Drama 3 speaks its lines. The text carries Drama 3's own
 * directions and cues (`[sighs]`, `<whisper>…</whisper>`) as written.
 *
 * The nodes load Fish Audio's official checkpoint, FP8 experts as released,
 * from the fixed folder below; it is the manifest's record of what to
 * download, not a graph input.
 */

/** The model folder under ComfyUI's models/, which the nodes read by this fixed path. */
export const DRAMA3_TTS_FOLDER = "TTS/drama-3";
/** The speaker every line is spoken as: one voice per line, so one reference. */
const SPEAKER_ID = 0;
/**
 * Fish Audio's Drama 3 Space sampling (temperature 1.0, top_p 0.9, no top_k
 * cap), as Local's node defaults. The node's own 0.7 / 0.7 / top_k 30 makes
 * takes flatter and silent at pauses (ComfyUI-Drama3's docs/REFERENCE.md). This
 * node refuses top_k below 1 (0 would be greedy), so its maximum, 4096, stands
 * for no cap.
 */
const CONTROLS = {
  temperature: 1.0,
  top_p: 0.9,
  top_k: 4096,
  /** Acoustic frames per chunk; 1024 is about 47.6 s, the template's cap. */
  max_new_tokens: 1024,
  single_chunk: false,
};
/** The node's seed range, 0 to 2^32 - 1. */
const SEED_RANGE = 2 ** 32;

export interface Drama3TtsGraphInput {
  text: string;
  referenceAudioPath: string;
  referenceText: string;
  seed: number;
}

export function drama3Seed(seed: number): number {
  return Math.abs(Math.trunc(seed)) % SEED_RANGE;
}

export function buildDrama3TtsGraph(input: Drama3TtsGraphInput): Record<string, any> {
  const text = input.text.trim();
  if (!text) throw new Error("Drama 3 requires speech text.");
  const referenceText = input.referenceText.trim();
  if (!input.referenceAudioPath || !referenceText) throw new Error("Drama 3 voice cloning requires a sample and its exact transcript.");
  return {
    "1": { class_type: "LoadAudio", inputs: { audio: input.referenceAudioPath } },
    "2": { class_type: "RHDrama3Reference", inputs: { audio: ["1", 0], transcript: referenceText, speaker_id: SPEAKER_ID } },
    "3": { class_type: "RHDrama3Generate", inputs: { text, seed: drama3Seed(input.seed), ...CONTROLS, references: ["2", 0] } },
    "4": saveAudioNode(["3", 0], "Valryn_Speech"),
  };
}
