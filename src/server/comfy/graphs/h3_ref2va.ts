import { DEFAULT_DURATION_S, H3_DIM_MULTIPLE, H3_FPS, snapFrameLength } from "../../../media/dims";
import { H3_FULL_STEPS, H3_TURBO, H3_VIDEO_VAE, applyH3Turbo } from "./h3_base";

/**
 * Ref2VA graph. Node contract verified against workflow/Minimax H3 Reference to Video.json:
 *
 *   MiniMaxH3ReferenceToVideo inputs:
 *     clip, vae, audio_vae,
 *     ref_images.ref_image_N, ref_videos.ref_video_N,
 *     ref_video_audios.ref_video_audio_N, ref_audios.ref_audio_N,
 *     prompt, width, height, length, ref_image_size
 *
 * The dynamic reference inputs are dotted and ZERO-indexed. The node takes the
 * video and audio VAEs directly — they are not only decoder inputs.
 */

export type RefImageRole = "character" | "location" | "object" | "face" | "full_body" | "view";

export interface Ref2VAImageRef {
  filename: string;
  role: RefImageRole;
  /** 1-based label index as it appears in the prompt (<Picture 1>, …). */
  labelIndex: number;
}

export interface Ref2VAVideoRef {
  filename: string;
  labelIndex: number;
  /** Include the clip's own soundtrack as a paired ref_video_audio. */
  withAudio?: boolean;
  /**
   * Decimate the clip to this many frames before handing it to H3.
   *
   * H3 reads reference frames as 24 fps unconditionally — the node has no rate
   * input, and it timestamps the frames it samples for the text encoder at a
   * hardcoded 0.5s apart on that assumption. Feed it 30 fps and every gesture
   * is described to the model as 25% slower than it is.
   *
   * `VideoFrameSample` drops frames during decode rather than re-encoding, so
   * this is the core-node equivalent of VHS's `force_rate` and costs nothing on
   * disk. Omit to pass the clip through untouched.
   */
  sampleFrames?: number | null;
}

export interface Ref2VAAudioRef {
  filename: string;
  labelIndex: number;
}

export interface Ref2VAGraphInput {
  prompt: string;
  width?: number;
  height?: number;
  duration_s?: number;
  fps?: number;
  steps?: number;
  seed?: number;
  sampler?: string;
  scheduler?: string;
  /** "match" scales refs to output size (faster); "max" keeps 2048px short edge. */
  refImageSize?: "match" | "max";
  imageReferences: Ref2VAImageRef[];
  videoReferences?: Ref2VAVideoRef[];
  audioReferences?: Ref2VAAudioRef[];
  /** The shot's speech anchors the output soundtrack, separate from reference audio. */
  guideAudioFilename?: string;
  modelFilename?: string;
  clipFilename?: string;
  videoVaeFilename?: string;
  audioVaeFilename?: string;
  /** Render with the ref2v Turbo LoRA at its template's steps; `steps` still wins when given. */
  turbo?: boolean;
}

export const REF2VA_MAX_IMAGES = 9;
export const REF2VA_MAX_VIDEOS = 3;
export const REF2VA_MAX_AUDIO = 3;
export const REF2VA_MAX_FILES = 12;

export function buildH3Ref2VAGraph(input: Ref2VAGraphInput): Record<string, any> {
  const width = input.width || 1344;
  const height = input.height || 768;
  if (width % H3_DIM_MULTIPLE !== 0 || height % H3_DIM_MULTIPLE !== 0) {
    throw new Error(
      `H3 needs dimensions that are multiples of ${H3_DIM_MULTIPLE}; got ${width}x${height}. ` +
        "Resolve them through resolveVideoDimensions().",
    );
  }
  const fps = input.fps || H3_FPS;
  const length = snapFrameLength(input.duration_s ?? DEFAULT_DURATION_S, fps);
  // Same step rule as the base graph: 20, or the Turbo LoRA's.
  const steps = input.steps || (input.turbo ? H3_TURBO.ref2va.steps : H3_FULL_STEPS);
  const seed = input.seed !== undefined && input.seed !== null ? input.seed : Math.floor(Math.random() * 1000000000);

  const modelFilename = input.modelFilename || "minimax_h3_ref2va_pruned_int8_convrot.safetensors";
  const clipFilename = input.clipFilename || "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors";
  const videoVaeFilename = input.videoVaeFilename || H3_VIDEO_VAE;
  const audioVaeFilename = input.audioVaeFilename || "minimax_h3_audio_vae_fp32.safetensors";

  /*
    Slot order IS label order.

    `ref_image_0` is what the prompt calls `<Picture 1>`, and the only thing
    tying them together is that both are counted from the same sequence. Taking
    the arrays in whatever order the caller happened to build them worked only
    while the caller built them by filtering an already-ordered list — one
    reordered filter and `<Picture 2>` would be wired to the picture the prompt
    calls `<Picture 1>`, silently, with every file present and nothing to see.
    Sort on the index the prompt actually printed.
  */
  const byLabel = <T extends { labelIndex: number }>(a: T, b: T) => a.labelIndex - b.labelIndex;
  const images = [...input.imageReferences].sort(byLabel);
  const videos = [...(input.videoReferences || [])].sort(byLabel);
  const audios = [...(input.audioReferences || [])].sort(byLabel);

  /*
    Over the per-kind cap is refused, not trimmed.

    These were `.slice(0, MAX)`. Ten pictures therefore wired nine and dropped
    the tenth without a word, while the prompt — sent byte-for-byte, and so not
    ours to rewrite — still said `<Picture 10>`. The render was paid for, came
    back describing something the model had never been shown, and nothing
    anywhere said why. The file-budget check below already refuses rather than
    trims; these now agree with it, so the caller drops a reference knowingly.
  */
  for (const [kind, list, max] of [
    ["image", images, REF2VA_MAX_IMAGES],
    ["video", videos, REF2VA_MAX_VIDEOS],
    ["audio", audios, REF2VA_MAX_AUDIO],
  ] as const) {
    if (list.length > max) {
      throw new Error(
        `Ref2VA accepts at most ${max} ${kind} references; got ${list.length}. ` +
          "Remove one before rendering — the prompt already numbers them all.",
      );
    }
  }

  if (images.length + videos.length + audios.length > REF2VA_MAX_FILES) {
    throw new Error(
      `Ref2VA reference budget exceeded: ${images.length} images + ${videos.length} videos + ${audios.length} audio > ${REF2VA_MAX_FILES} files.`,
    );
  }

  const graph: Record<string, any> = {
    "10": {
      class_type: "UNETLoader",
      inputs: { unet_name: modelFilename, weight_dtype: "default" },
    },
    "11": {
      class_type: "CLIPLoader",
      inputs: { clip_name: clipFilename, type: "minimax", device: "default" },
    },
    "12": {
      class_type: "VAELoader",
      inputs: { vae_name: videoVaeFilename },
    },
    "13": {
      class_type: "VAELoader",
      inputs: { vae_name: audioVaeFilename },
    },
    "20": {
      class_type: "KSamplerSelect",
      // res_multistep is what the vendor template ships; euler degrades ref adherence.
      inputs: { sampler_name: input.sampler || "res_multistep" },
    },
    "21": {
      class_type: "BasicScheduler",
      inputs: {
        scheduler: input.scheduler || "simple",
        steps,
        denoise: 1.0,
        model: ["10", 0],
      },
    },
    "22": {
      class_type: "RandomNoise",
      inputs: { noise_seed: seed },
    },
    "30": {
      class_type: "MiniMaxH3ReferenceToVideo",
      inputs: {
        prompt: input.prompt,
        width,
        height,
        length,
        ref_image_size: input.refImageSize || "match",
        clip: ["11", 0],
        vae: ["12", 0],
        audio_vae: ["13", 0],
      },
    },
    "35": {
      class_type: "BasicGuider",
      inputs: { model: ["10", 0], conditioning: ["30", 0] },
    },
    "40": {
      class_type: "SamplerCustomAdvanced",
      inputs: {
        noise: ["22", 0],
        guider: ["35", 0],
        sampler: ["20", 0],
        sigmas: ["21", 0],
        latent_image: ["30", 1],
      },
    },
    // Both decoders read the same packed latent; each pulls its own half.
    "50": {
      class_type: "VAEDecode",
      inputs: { samples: ["40", 0], vae: ["12", 0] },
    },
    "51": {
      class_type: "VAEDecodeAudio",
      inputs: { samples: ["40", 0], vae: ["13", 0] },
    },
    "60": {
      class_type: "CreateVideo",
      inputs: { images: ["50", 0], audio: ["51", 0], fps, bit_depth: 8, color_space: "sRGB", codec: "none" },
    },
    "70": {
      class_type: "SaveVideo",
      inputs: {
        video: ["60", 0],
        filename_prefix: "valryn/Valryn_H3_Ref2VA",
        format: "auto",
        codec: "auto",
      },
    },
  };

  if (input.guideAudioFilename) {
    graph["82"] = { class_type: "LoadAudio", inputs: { audio: input.guideAudioFilename } };
    graph["36"] = {
      class_type: "MiniMaxH3AddGuide",
      inputs: {
        positive: ["30", 0],
        latent: ["30", 1],
        vae: ["12", 0],
        audio_vae: ["13", 0],
        audio: ["82", 0],
        frame_idx: 0,
      },
    };
    graph["35"].inputs.conditioning = ["36", 0];
  }

  images.forEach((ref, index) => {
    const nodeId = String(100 + index);
    graph[nodeId] = { class_type: "LoadImage", inputs: { image: ref.filename } };
    graph["30"].inputs[`ref_images.ref_image_${index}`] = [nodeId, 0];
  });

  videos.forEach((ref, index) => {
    // Ten ids per clip: the loader, the resampler, and one decoder per branch.
    const base = 120 + index * 10;
    const loadId = String(base);
    const compId = String(base + 1);
    graph[loadId] = { class_type: "LoadVideo", inputs: { file: ref.filename } };
    graph[compId] = { class_type: "GetVideoComponents", inputs: { video: [loadId, 0] } };

    /*
      Frames and soundtrack come off the clip by different routes.

      Decimating to 24 fps is a visual correction, and running the audio through
      the same resampled video would make the soundtrack's fate depend on
      whether `VideoFrameSample` carries an audio track through — which is not
      something the node documents. So the audio is decoded from the untouched
      clip and the frames from the resampled one. Two decoders on one loader,
      and neither branch can surprise the other.
    */
    let framesFrom = compId;
    if (ref.sampleFrames && ref.sampleFrames > 0) {
      const sampleId = String(base + 2);
      const sampledCompId = String(base + 3);
      graph[sampleId] = {
        class_type: "VideoFrameSample",
        inputs: { video: [loadId, 0], num_frames: ref.sampleFrames, strategy: "uniform", seed: 0 },
      };
      graph[sampledCompId] = { class_type: "GetVideoComponents", inputs: { video: [sampleId, 0] } };
      framesFrom = sampledCompId;
    }

    // GetVideoComponents returns (images, audio, fps, bit_depth); images is slot 0.
    graph["30"].inputs[`ref_videos.ref_video_${index}`] = [framesFrom, 0];

    if (ref.withAudio) {
      // audio is slot 1, taken from the clip as it arrived.
      graph["30"].inputs[`ref_video_audios.ref_video_audio_${index}`] = [compId, 1];
    }
  });

  audios.forEach((ref, index) => {
    // 200+ rather than 140+: three video clips reach 150, and the ids must not collide.
    const nodeId = String(200 + index);
    graph[nodeId] = { class_type: "LoadAudio", inputs: { audio: ref.filename } };
    graph["30"].inputs[`ref_audios.ref_audio_${index}`] = [nodeId, 0];
  });

  if (input.turbo) applyH3Turbo(graph, H3_TURBO.ref2va.lora);

  return graph;
}
