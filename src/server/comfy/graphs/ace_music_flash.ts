import { saveAudioNode } from "./save-audio";

/**
 * ACE Music v1 Flash ComfyUI graph builder, from ComfyUI's official template
 * (audio_ace_music_flash). Uses core ComfyUI nodes (ComfyUI after 0.48.0):
 * CheckpointLoaderSimple + AceMusicFlashGenerateABC + TextEncodeAceMusicFlash +
 * EmptyAceMusicFlashLatentAudio + ConditioningZeroOut + KSampler +
 * VAEDecodeAudio + SaveAudioAdvanced.
 *
 * The template's path: Generate ABC writes a YAML plan and an ABC score from
 * the caption and lyrics, and Generate Music renders from that plan and score.
 * One seed drives the planner, the music tokens and the sampler, as the
 * template's SeedNode does. Sampling stays at the template's values, which are
 * the nodes' own: plan at temperature 1.0, top_k 30, top_p 0.9; the score at
 * 0.7, 30, 0.9, repetition penalty 1.005 over 100 tokens; the music tokens at
 * 1.0, 100, 0.95, 1.2 over 50; two loops; 15 ab3 steps on simple at cfg 1.
 * The template saves MP3 V0; Valryn saves MP3 at 320k (save-audio.ts).
 *
 * An instrumental sends empty lyrics: the model reads them as [Instrumental],
 * so it needs none of YuE2's two-prompt score rewrite. Section tags alone shape
 * an instrumental's structure the same way.
 */

export const ACE_MUSIC_CHECKPOINT = "ace_music_v1_flash_int8_convrot.safetensors";
/** The nodes' own bound on a piece's length, in seconds. */
export const ACE_MUSIC_MAX_DURATION_S = 600;

export interface AceMusicGraphInput {
  /** The music description, sent as ACE's caption. */
  caption: string;
  /** Lyrics with section tags, section tags alone for an instrumental, or empty. */
  lyrics: string;
  /** A maximum: ACE can end the piece earlier. */
  duration?: number;
  seed?: number;
}

const ABC_SAMPLING = { abc_temperature: 0.7, abc_top_k: 30, abc_top_p: 0.9, abc_repetition_penalty: 1.005, abc_penalty_window: 100 };

export function buildAceMusicFlashGraph(input: AceMusicGraphInput): Record<string, any> {
  if (!input.caption.trim()) throw new Error("ACE Music Flash requires a caption.");
  const duration = input.duration ?? 60;
  if (!(duration > 0) || duration > ACE_MUSIC_MAX_DURATION_S)
    throw new Error(`ACE Music Flash renders up to ${ACE_MUSIC_MAX_DURATION_S} seconds.`);
  const seed = input.seed ?? Math.floor(Math.random() * 1000000000);

  return {
    "1": {
      class_type: "CheckpointLoaderSimple",
      inputs: { ckpt_name: ACE_MUSIC_CHECKPOINT },
    },
    "6": {
      class_type: "AceMusicFlashGenerateABC",
      inputs: {
        clip: ["1", 1],
        caption: input.caption,
        lyrics: input.lyrics,
        duration,
        seed,
        plan_mode: "generate",
        "plan_mode.plan_temperature": 1.0,
        "plan_mode.plan_top_k": 30,
        "plan_mode.plan_top_p": 0.9,
        "plan_mode.plan_repetition_penalty": 1.0,
        "plan_mode.plan_penalty_window": 0,
        max_abc_tokens: 8192,
        ...ABC_SAMPLING,
        loop_depth: 2,
      },
    },
    "7": {
      class_type: "TextEncodeAceMusicFlash",
      inputs: {
        clip: ["1", 1],
        caption: input.caption,
        lyrics: input.lyrics,
        duration,
        seed,
        use_abc: false,
        plan_mode: "use supplied plan",
        "plan_mode.plan": ["6", 1],
        abc: ["6", 0],
        music_temperature: 1.0,
        music_top_k: 100,
        music_top_p: 0.95,
        music_repetition_penalty: 1.2,
        music_penalty_window: 50,
        ...ABC_SAMPLING,
        loop_depth: 2,
      },
    },
    "8": {
      class_type: "EmptyAceMusicFlashLatentAudio",
      inputs: { seconds: ["7", 1], batch_size: 1 },
    },
    "9": {
      class_type: "ConditioningZeroOut",
      inputs: { conditioning: ["7", 0] },
    },
    "10": {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0],
        seed,
        steps: 15,
        cfg: 1,
        sampler_name: "ab3",
        scheduler: "simple",
        positive: ["7", 0],
        negative: ["9", 0],
        latent_image: ["8", 0],
        denoise: 1,
      },
    },
    "11": {
      class_type: "VAEDecodeAudio",
      inputs: { samples: ["10", 0], vae: ["1", 2] },
    },
    "13": saveAudioNode(["11", 0], "Valryn_Music"),
  };
}
