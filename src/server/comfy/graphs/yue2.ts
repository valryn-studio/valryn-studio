import { saveAudioNode } from "./save-audio";

/**
 * YuE2 ComfyUI graph builders, from ComfyUI's official template (audio_yue2_text2music).
 * Uses core ComfyUI nodes: CheckpointLoaderSimple + YuE2GenerateABC + YuE2GenerateMusic +
 * EmptyYuE2LatentAudio + ConditioningZeroOut + KSampler + VAEDecodeAudio + SaveAudioAdvanced,
 * and the template's PreviewAny to read the planned score back.
 *
 * The template's default path: ABC planning in full mode writes a melody-and-chords
 * score first, and the music is generated from that score. One seed drives the
 * planner, the music tokens and the sampler, as the template's SeedNode does.
 * Sampling stays at the template's values: the planner at temperature 0.7,
 * top_p 0.9, top_k 30; the music at temperature 1.0, top_p 0.95, top_k 100,
 * repetition penalty 1.2; 32 dpm_2 steps on sgm_uniform at cfg 1. The template
 * saves FLAC; Valryn saves MP3 (save-audio.ts).
 *
 * An instrumental runs that path in two prompts, as YuE2's own instrumental
 * workflow does: the planner alone, then the music from the planned score with
 * its Vocal notes moved to Ins (yue2-score.ts). The template's music node takes
 * a supplied score in place of the planner's.
 */

export const YUE2_CHECKPOINT = "yue2_3b_int8_convrot.safetensors";
/** The PreviewAny node whose text is the planned score. */
export const YUE2_PLAN_NODE = "14";

export interface YuE2GraphInput {
  /** The music description, sent as YuE2's style. */
  style: string;
  /** Lyrics with section tags, section tags alone for an instrumental, or empty. */
  lyrics: string;
  /** A maximum: YuE2 can end the piece earlier. */
  duration?: number;
  seed?: number;
  /** A score to render in place of the planner's, with the mode it was written in. */
  abc?: { score: string; mode: "full" | "melody" };
}

function planNode(input: YuE2GraphInput, seed: number) {
  return {
    class_type: "YuE2GenerateABC",
    inputs: {
      clip: ["15", 1],
      style: input.style,
      lyrics: input.lyrics,
      seed,
      mode: "full",
      max_abc_tokens: 8192,
      temperature: 0.7,
      top_p: 0.9,
      top_k: 30,
      repetition_penalty: 1.005,
      penalty_window: 100,
    },
  };
}

/** The planner alone: its score is read back from the PreviewAny's text. */
export function buildYuE2PlanGraph(input: Omit<YuE2GraphInput, "duration" | "abc">): Record<string, any> {
  if (!input.style.trim()) throw new Error("YuE2 requires a style prompt.");
  const seed = input.seed ?? Math.floor(Math.random() * 1000000000);
  return {
    "15": {
      class_type: "CheckpointLoaderSimple",
      inputs: { ckpt_name: YUE2_CHECKPOINT },
    },
    "24": planNode(input, seed),
    [YUE2_PLAN_NODE]: {
      class_type: "PreviewAny",
      inputs: { source: ["24", 0] },
    },
  };
}

export function buildYuE2Graph(input: YuE2GraphInput): Record<string, any> {
  if (!input.style.trim()) throw new Error("YuE2 requires a style prompt.");
  if (input.abc && !input.abc.score.trim()) throw new Error("YuE2 was given an empty score.");
  const duration = input.duration ?? 60;
  const seed = input.seed ?? Math.floor(Math.random() * 1000000000);

  return {
    "15": {
      class_type: "CheckpointLoaderSimple",
      inputs: { ckpt_name: YUE2_CHECKPOINT },
    },
    ...(input.abc ? {} : { "24": planNode(input, seed) }),
    "25": {
      class_type: "YuE2GenerateMusic",
      inputs: {
        clip: ["15", 1],
        style: input.style,
        lyrics: input.lyrics,
        abc: input.abc ? input.abc.score : ["24", 0],
        seed,
        mode: input.abc ? input.abc.mode : "full",
        max_duration: duration,
        temperature: 1.0,
        top_p: 0.95,
        top_k: 100,
        repetition_penalty: 1.2,
      },
    },
    "18": {
      class_type: "ConditioningZeroOut",
      inputs: { conditioning: ["25", 0] },
    },
    "5": {
      class_type: "EmptyYuE2LatentAudio",
      inputs: { seconds: ["25", 1], batch_size: 1 },
    },
    "8": {
      class_type: "KSampler",
      inputs: {
        model: ["15", 0],
        seed,
        steps: 32,
        cfg: 1,
        sampler_name: "dpm_2",
        scheduler: "sgm_uniform",
        positive: ["25", 0],
        negative: ["18", 0],
        latent_image: ["5", 0],
        denoise: 1,
      },
    },
    "9": {
      class_type: "VAEDecodeAudio",
      inputs: { samples: ["8", 0], vae: ["15", 2] },
    },
    "10": saveAudioNode(["9", 0], "Valryn_Music"),
  };
}
