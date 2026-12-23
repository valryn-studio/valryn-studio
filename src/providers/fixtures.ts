/**
 * Canonical endpoint fixtures and capability definitions.
 *
 * Captures reviewed provider endpoint metadata, billing units, supported parameters,
 * and known unknowns for release and development routes.
 *
 * Rules:
 * - Never store credentials, API keys, or signed URLs in fixtures.
 * - Rates here serve as the baseline provenance for cost estimators.
 * - Distinguish verified capabilities from known unknowns.
 */

export interface EndpointFixture {
  endpointId: string;
  provider: "fal" | "modal";
  purpose:
    | "reference_video"
    | "frame_video"
    | "image_edit"
    | "image_text"
    | "planning_and_review"
    | "audio_tts"
    | "audio_music"
    | "audio_sfx"
    | "background_removal";
  retrievalDate: string; // ISO-8601 date of documentation verification
  docUrl: string;
  pricing: {
    unit:
      "output_second" | "image_tier" | "token_m" | "characters_1k" | "input_second" | "compute_minute" | "compute_second" | "generation";
    rates: Record<string, any>;
    verifiedRates: Record<string, any>;
    notes?: string;
    examples?: Array<{
      size?: string;
      quality?: string;
      costUsd: number;
      retrievalDate?: string;
      status?: string;
      [key: string]: any;
    }>;
    /**
     * Whether every rate in this group is attributable to the fixture's cited
     * source (`docUrl`). A group with even one invented number is
     * `false` — never mix a cited rate and a guessed one under `true`. A
     * `false` group must have a matching `knownUnknowns` entry naming what
     * is unverified.
     */
    verified: boolean;
  };
  supportedParams: {
    resolutions?: string[];
    aspectRatios?: string[];
    durationRangeS?: [number, number];
    qualities?: string[];
    promptExpansionModes?: string[];
    frameModes?: string[];
    maxInputReferences?: number;
  };
  behavioralNotes: {
    promptExpansion: string;
    audio: string;
    knownUnknowns: string[];
  };
}

export const FAL_H3_REFERENCE_VIDEO_FIXTURE: EndpointFixture = {
  endpointId: "minimax/h3/reference-to-video",
  provider: "fal",
  purpose: "reference_video",
  retrievalDate: "2026-10-11",
  docUrl: "https://fal.ai/models/minimax/h3/reference-to-video",
  pricing: {
    unit: "output_second",
    rates: {
      "480p": 0.05,
      "768p": 0.06,
      "2K": 0.13,
      additionalImageRefRate: 0.08,
      includedFreeImageRefs: 5,
    },
    verifiedRates: {
      "480p": true,
      "768p": true,
      "2K": true,
      additionalImageRefRate: true,
      includedFreeImageRefs: true,
    },
    notes:
      "$0.05/s at 480p, $0.06/s at 768p and $0.13/s at 2K ($0.16/s at 4K, unused; 2K and 4K upscale a 768p render). The first five image references are free; each additional image is $0.08.",
    verified: true,
  },
  supportedParams: {
    resolutions: ["480P", "768P", "2K", "4K"],
    aspectRatios: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    durationRangeS: [5, 15],
    promptExpansionModes: ["fast", "balanced", "quality"],
    frameModes: ["Ref2VA", "FL2VA", "I2VA", "L2VA"],
    maxInputReferences: 10,
  },
  behavioralNotes: {
    promptExpansion:
      "Prompt expansion is active upstream by default (balanced). No documented 'none' or 'off' bypass exists. Visible authored prompt remains byte-for-byte in Valryn database; any expanded prompt returned in output payload is stored separately as take provenance.",
    audio: "Native H3 audio generated with speech and sound effects. 32 kHz stereo. Non-diegetic music off by default.",
    knownUnknowns: [
      "Billing rates for video/audio reference inputs not separately published by FAL.",
      "Exact reference image rejection behavior when zero valid images are provided.",
    ],
  },
};

export const FAL_SUNBURST_IMAGE_EDIT_FIXTURE: EndpointFixture = {
  endpointId: "openai/gpt-image-2.6/sunburst/edit",
  provider: "fal",
  purpose: "image_edit",
  retrievalDate: "2026-12-12",
  docUrl: "https://fal.ai/models/openai/gpt-image-2.6/sunburst/edit",
  pricing: {
    unit: "token_m",
    rates: {
      textInputPerM: 5.0,
      textCachedPerM: 1.25,
      textOutputPerM: 10.0,
      imageInputPerM: 8.0,
      imageCachedPerM: 2.0,
      imageOutputPerM: 30.0,
    },
    verifiedRates: {
      textInputPerM: true,
      textCachedPerM: true,
      textOutputPerM: true,
      imageInputPerM: true,
      imageCachedPerM: true,
      imageOutputPerM: true,
    },
    examples: [
      { size: "1920x1072", quality: "low", costUsd: 0.01851, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "1920x1072", quality: "medium", costUsd: 0.03138, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "1920x1072", quality: "high", costUsd: 0.03945, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "2560x1440", quality: "low", costUsd: 0.02583, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "2560x1440", quality: "medium", costUsd: 0.04731, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "2560x1440", quality: "high", costUsd: 0.05529, retrievalDate: "2026-12-12", status: "illustrative" },
    ],
    notes:
      "Token-metered pricing ($5/$1.25/$10 text per M, $8/$2/$30 image per M). Published canonical examples (image output only, before reasoning text) are illustrative, not flat rates.",
    verified: true,
  },
  supportedParams: {
    resolutions: ["1080p", "2K"],
    qualities: ["low", "medium", "high", "xhigh", "max"],
    aspectRatios: ["16:9", "9:16", "1:1"],
    maxInputReferences: 16,
  },
  behavioralNotes: {
    promptExpansion: "No internal prompt expansion mechanism.",
    audio: "N/A (Still image generation)",
    knownUnknowns: ["Exact token consumption depends on prompt length, complexity, and reference image resolution."],
  },
};

export const FAL_SUNBURST_TEXT_TO_IMAGE_FIXTURE: EndpointFixture = {
  endpointId: "openai/gpt-image-2.6/sunburst/text-to-image",
  provider: "fal",
  purpose: "image_text",
  retrievalDate: "2026-12-12",
  docUrl: "https://fal.ai/models/openai/gpt-image-2.6/sunburst/text-to-image",
  pricing: {
    unit: "token_m",
    rates: {
      textInputPerM: 5.0,
      textCachedPerM: 1.25,
      textOutputPerM: 10.0,
      imageInputPerM: 8.0,
      imageCachedPerM: 2.0,
      imageOutputPerM: 30.0,
    },
    verifiedRates: {
      textInputPerM: true,
      textCachedPerM: true,
      textOutputPerM: true,
      imageInputPerM: true,
      imageCachedPerM: true,
      imageOutputPerM: true,
    },
    examples: [
      { size: "1920x1072", quality: "low", costUsd: 0.01851, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "1920x1072", quality: "medium", costUsd: 0.03138, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "1920x1072", quality: "high", costUsd: 0.03945, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "2560x1440", quality: "low", costUsd: 0.02583, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "2560x1440", quality: "medium", costUsd: 0.04731, retrievalDate: "2026-12-12", status: "illustrative" },
      { size: "2560x1440", quality: "high", costUsd: 0.05529, retrievalDate: "2026-12-12", status: "illustrative" },
    ],
    notes:
      "Token-metered pricing ($5/$1.25/$10 text per M, $8/$2/$30 image per M). Published canonical examples (image output only, before reasoning text) are illustrative, not flat rates.",
    verified: true,
  },
  supportedParams: {
    resolutions: ["1080p", "2K"],
    qualities: ["low", "medium", "high", "xhigh", "max"],
    aspectRatios: ["16:9", "9:16", "1:1"],
  },
  behavioralNotes: {
    promptExpansion: "No internal prompt expansion mechanism.",
    audio: "N/A (Still image generation)",
    knownUnknowns: ["Exact token consumption depends on prompt length, complexity, and output dimensions."],
  },
};

export const FAL_H3_FRAME_VIDEO_FIXTURE: EndpointFixture = {
  endpointId: "minimax/h3/image-to-video",
  provider: "fal",
  purpose: "frame_video",
  retrievalDate: "2026-10-11",
  docUrl: "https://fal.ai/models/minimax/h3/image-to-video",
  pricing: {
    unit: "output_second",
    rates: { "480p": 0.05, "768p": 0.06, "2K": 0.13 },
    verifiedRates: { "480p": true, "768p": true, "2K": true },
    notes: "$0.05/s at 480p, $0.06/s at 768p and $0.13/s at 2K ($0.16/s at 4K, unused; 2K and 4K upscale a 768p render).",
    verified: true,
  },
  supportedParams: {
    resolutions: ["480P", "768P", "2K", "4K"],
    durationRangeS: [5, 15],
    promptExpansionModes: ["fast", "balanced", "quality"],
  },
  behavioralNotes: {
    promptExpansion: "Balanced expansion mode default.",
    audio: "Native audio supported.",
    knownUnknowns: ["Exact behavior of an omitted opening image is provider-defined."],
  },
};

export const FAL_H3_TEXT_VIDEO_FIXTURE: EndpointFixture = {
  endpointId: "minimax/h3/text-to-video",
  provider: "fal",
  purpose: "frame_video",
  retrievalDate: "2026-09-23",
  docUrl: "https://fal.ai/models/minimax/h3/text-to-video",
  pricing: {
    unit: "output_second",
    rates: { "480p": 0.05, "768p": 0.06, "2K": 0.13 },
    verifiedRates: { "480p": true, "768p": true, "2K": true },
    notes: "$0.05/s at 480p, $0.06/s at 768p and $0.13/s at 2K ($0.16/s at 4K, unused; 2K and 4K upscale a 768p render).",
    verified: true,
  },
  supportedParams: {
    resolutions: ["480P", "768P", "2K", "4K"],
    aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    durationRangeS: [5, 15],
    promptExpansionModes: ["disabled", "fast", "balanced", "quality"],
  },
  behavioralNotes: {
    promptExpansion: "Balanced expansion mode default.",
    audio: "Native audio supported.",
    knownUnknowns: ["Valryn does not send target_audio_url; driving speech from a supplied clip is untested."],
  },
};

/** Qwen3-TTS on FAL: speech in a cloned voice, from a speaker embedding. */
export const FAL_QWEN_TTS_FIXTURE: EndpointFixture = {
  endpointId: "fal-ai/qwen-3-tts/text-to-speech/1.7b",
  provider: "fal",
  purpose: "audio_tts",
  retrievalDate: "2026-09-30",
  docUrl: "https://fal.ai/models/fal-ai/qwen-3-tts/text-to-speech/1.7b",
  pricing: {
    unit: "characters_1k",
    rates: { perThousandCharacters: 0.09 },
    verifiedRates: { perThousandCharacters: true },
    notes: "$0.09 per 1,000 input characters.",
    verified: true,
  },
  supportedParams: {},
  behavioralNotes: {
    promptExpansion: "N/A",
    audio: "24 kHz mono MP3.",
    knownUnknowns: ["Provider rounding and minimum billable character increments are not published."],
  },
};

/** Qwen3-TTS voice cloning on FAL: a sample and its transcript become a speaker embedding. */
export const FAL_QWEN_VOICE_CLONE_FIXTURE: EndpointFixture = {
  endpointId: "fal-ai/qwen-3-tts/clone-voice/1.7b",
  provider: "fal",
  purpose: "audio_tts",
  retrievalDate: "2026-09-30",
  docUrl: "https://fal.ai/models/fal-ai/qwen-3-tts/clone-voice/1.7b",
  pricing: {
    unit: "compute_minute",
    rates: { perMinute: 0.0008 },
    verifiedRates: { perMinute: true },
    notes: "$0.0008 per minute of processing; made once per voice and cached.",
    verified: true,
  },
  supportedParams: {},
  behavioralNotes: {
    promptExpansion: "N/A",
    audio: "A safetensors speaker embedding.",
    knownUnknowns: ["Processing minutes are not reported, so the clone is not priced."],
  },
};

/** Qwen3-TTS voice design on FAL: a new voice described in words. */
export const FAL_QWEN_VOICE_DESIGN_FIXTURE: EndpointFixture = {
  ...FAL_QWEN_TTS_FIXTURE,
  endpointId: "fal-ai/qwen-3-tts/voice-design/1.7b",
  docUrl: "https://fal.ai/models/fal-ai/qwen-3-tts/voice-design/1.7b",
};

/** BiRefNet on video: the model Local runs through ComfyUI's own BiRefNet nodes. */
export const FAL_BIREFNET_VIDEO_FIXTURE: EndpointFixture = {
  endpointId: "fal-ai/birefnet/v2/video",
  provider: "fal",
  purpose: "background_removal",
  retrievalDate: "2026-10-05",
  docUrl: "https://fal.ai/models/fal-ai/birefnet/v2/video",
  pricing: {
    unit: "compute_second",
    rates: { perComputeSecond: 0.0008 },
    verifiedRates: { perComputeSecond: true },
    notes:
      "$0.0008 per compute second (FAL pricing API, 2026-10-05). Compute time is not known before the run, so a job's cost is unknown until FAL bills it.",
    verified: true,
  },
  supportedParams: {},
  behavioralNotes: {
    promptExpansion: "N/A",
    audio: "VP9 WebM with alpha (`video_output_type: VP9 (.webm)`).",
    knownUnknowns: ["Compute seconds per video second are not published; a 2 s 768p take took at most 45 s in spike S5."],
  },
};

/**
 * Google Lyria 3.5 on FAL: one prompt, nothing else. Its length, structure,
 * vocals and lyrics are all written in the prompt; it has no lyrics, duration
 * or seed input, so Valryn sends the prompt alone.
 */
export const FAL_MUSIC_FIXTURE: EndpointFixture = {
  endpointId: "google/lyria-3.5",
  provider: "fal",
  purpose: "audio_music",
  retrievalDate: "2026-10-26",
  docUrl: "https://fal.ai/models/google/lyria-3.5",
  pricing: {
    unit: "generation",
    rates: { perGeneration: 0.1 },
    verifiedRates: { perGeneration: true },
    notes: "$0.10 per generation, whatever its length (FAL pricing API, 2026-10-26).",
    verified: true,
  },
  supportedParams: { durationRangeS: [5, 300] },
  behavioralNotes: {
    promptExpansion: "None; the prompt is sent as written.",
    audio: "44.1 kHz stereo MP3. A prompt asking for 3 minutes in timestamped sections returned 2:53 in 22 s.",
    knownUnknowns: [
      "Length follows the prompt, not duration_s.",
      "Published vocal languages are English, German, Spanish, French, Hindi, Japanese, Korean and Portuguese; Chinese is not among them.",
    ],
  },
};
export const FAL_SFX_FIXTURE: EndpointFixture = {
  endpointId: "fal-ai/mmaudio-v2/text-to-audio",
  provider: "fal",
  purpose: "audio_sfx",
  retrievalDate: "2026-09-26",
  docUrl: "https://fal.ai/models/fal-ai/mmaudio-v2/text-to-audio",
  pricing: { unit: "output_second", rates: { perSecond: 0.001 }, verifiedRates: { perSecond: true }, verified: true },
  supportedParams: { durationRangeS: [1, 30] },
  behavioralNotes: { promptExpansion: "None.", audio: "FLAC audio.", knownUnknowns: ["Provider rounding is not published."] },
};
/** Sound for a take on FAL: Hunyuan Video Foley, which hears the picture better than MMAudio but cannot work from text alone. */
export const FAL_SYNC_SFX_FIXTURE: EndpointFixture = {
  endpointId: "fal-ai/hunyuan-video-foley",
  provider: "fal",
  purpose: "audio_sfx",
  retrievalDate: "2026-10-26",
  docUrl: "https://fal.ai/models/fal-ai/hunyuan-video-foley",
  pricing: {
    unit: "output_second",
    rates: { perTenSeconds: 0.1 },
    verifiedRates: { perTenSeconds: true },
    notes: "$0.10 per 10 seconds of video (FAL pricing API, 2026-10-26); estimated per started 10 s.",
    verified: true,
  },
  supportedParams: { durationRangeS: [1, 30] },
  behavioralNotes: {
    promptExpansion: "None.",
    audio:
      "New video with synchronized audio over the whole uploaded take; Valryn extracts audio without replacing the source take and trims it to duration_s.",
    knownUnknowns: ["Whether a part of 10 s is billed whole is not published."],
  },
};

/** Bounds/defaults verified from each endpoint's public OpenAPI schema. */
export const AUDIO_GENERATION = {
  music: { fixture: FAL_MUSIC_FIXTURE, defaultDuration: 60, maxSeed: Number.MAX_SAFE_INTEGER },
  sfx: { fixture: FAL_SFX_FIXTURE, defaultDuration: 8, maxSeed: 65535 },
} as const;

export const ENDPOINT_FIXTURES: Record<string, EndpointFixture> = {
  [FAL_MUSIC_FIXTURE.endpointId]: FAL_MUSIC_FIXTURE,
  [FAL_SFX_FIXTURE.endpointId]: FAL_SFX_FIXTURE,
  [FAL_SYNC_SFX_FIXTURE.endpointId]: FAL_SYNC_SFX_FIXTURE,
  "minimax/h3/reference-to-video": FAL_H3_REFERENCE_VIDEO_FIXTURE,
  "openai/gpt-image-2.6/sunburst/edit": FAL_SUNBURST_IMAGE_EDIT_FIXTURE,
  "openai/gpt-image-2.6/sunburst/text-to-image": FAL_SUNBURST_TEXT_TO_IMAGE_FIXTURE,
  "minimax/h3/text-to-video": FAL_H3_TEXT_VIDEO_FIXTURE,
  "minimax/h3/image-to-video": FAL_H3_FRAME_VIDEO_FIXTURE,
  [FAL_QWEN_TTS_FIXTURE.endpointId]: FAL_QWEN_TTS_FIXTURE,
  [FAL_QWEN_VOICE_CLONE_FIXTURE.endpointId]: FAL_QWEN_VOICE_CLONE_FIXTURE,
  [FAL_QWEN_VOICE_DESIGN_FIXTURE.endpointId]: FAL_QWEN_VOICE_DESIGN_FIXTURE,
  [FAL_BIREFNET_VIDEO_FIXTURE.endpointId]: FAL_BIREFNET_VIDEO_FIXTURE,
};

/**
 * FAL endpoint ids, read from the fixtures above so no consumer restates them.
 * Endpoint ids are owned here so routing and pricing cannot drift independently.
 */
export const FAL_ENDPOINTS = {
  imageEdit: FAL_SUNBURST_IMAGE_EDIT_FIXTURE.endpointId,
  imageTextToImage: FAL_SUNBURST_TEXT_TO_IMAGE_FIXTURE.endpointId,
  videoReference: FAL_H3_REFERENCE_VIDEO_FIXTURE.endpointId,
  videoFrames: FAL_H3_FRAME_VIDEO_FIXTURE.endpointId,
  videoText: FAL_H3_TEXT_VIDEO_FIXTURE.endpointId,
  backgroundRemoval: FAL_BIREFNET_VIDEO_FIXTURE.endpointId,
  audioTts: FAL_QWEN_TTS_FIXTURE.endpointId,
  voiceClone: FAL_QWEN_VOICE_CLONE_FIXTURE.endpointId,
  voiceDesign: FAL_QWEN_VOICE_DESIGN_FIXTURE.endpointId,
  audioMusic: FAL_MUSIC_FIXTURE.endpointId,
  audioSfx: FAL_SFX_FIXTURE.endpointId,
  audioSyncSfx: FAL_SYNC_SFX_FIXTURE.endpointId,
} as const;

/** The stills model the ComfyUI providers (Local and Modal) render with, for reference sheets and storyboards alike. */
export const QWEN_STILLS_MODEL = "qwen-image-2.1";
/** Qwen Image 2.1 Turbo on the same providers: a separate id so a job's routing records which drew it. */
export const QWEN_STILLS_TURBO_MODEL = "qwen-image-2.1-turbo";

/**
 * The video models Local, Modal and RunningHub render in ComfyUI: MiniMax H3 at
 * its full steps, or with the Turbo LoRAs. Separate ids so a job's routing
 * snapshot records which it was, and forecasts price each from its own runs.
 */
export const H3_MODEL = "MiniMax-H3";
export const H3_TURBO_MODEL = "MiniMax-H3-Turbo";

/** The audio models Local and Modal render in ComfyUI. */
export const QWEN_TTS_MODEL = "qwen3-tts-1.7b";
/** Speech with Breeze TTS 2 (`engine: "breeze"`), through saganaki22's ComfyUI-Breeze-TTS-2 nodes, on any ComfyUI provider. */
export const BREEZE_TTS_MODEL = "breeze-tts-2";
/** Speech with Fish Audio Drama 3 (`engine: "drama"`), on any ComfyUI provider: the W4A8 build through PedroMarinhoDev's ComfyUI-Drama3 nodes on Local, Fish Audio's FP8 checkpoint through RunningHub's ComfyUI-RH-Drama-3 nodes elsewhere. It clones only; it designs no voice. */
export const DRAMA3_TTS_MODEL = "fish-drama-3";
export const SPEECH_ENGINES = ["qwen", "breeze", "drama"] as const;
export type SpeechEngine = (typeof SPEECH_ENGINES)[number];
/** The speech engines that run only in ComfyUI, so FAL refuses them, and the model each fixes. */
export const COMFY_SPEECH_ENGINES = {
  breeze: { model_id: BREEZE_TTS_MODEL, name: "Breeze TTS 2" },
  drama: { model_id: DRAMA3_TTS_MODEL, name: "Drama 3" },
} as const;
/** The model a speech engine fixes on a ComfyUI provider; Qwen3-TTS by default. */
export function speechModelId(engine: SpeechEngine | undefined): string {
  return engine && engine !== "qwen" ? COMFY_SPEECH_ENGINES[engine].model_id : QWEN_TTS_MODEL;
}
/** Music on ComfyUI providers by default: ACE Music v1 Flash, ComfyUI's own nodes (ComfyUI after 0.48.0). */
export const ACE_MUSIC_MODEL = "ace-music-v1-flash";
/** Music with YuE2 3B (`engine: "yue2"`), ComfyUI's own nodes. On Modal an instrumental is refused (intake.ts). Its weights are CC-BY-NC-4.0. */
export const YUE2_MUSIC_MODEL = "yue2-3b";
/** The music engines of the ComfyUI providers, the first the default. FAL renders Lyria 3.5 and runs neither. */
export const MUSIC_ENGINES = ["ace", "yue2"] as const;
export type MusicEngine = (typeof MUSIC_ENGINES)[number];
export const COMFY_MUSIC_ENGINES = {
  ace: { model_id: ACE_MUSIC_MODEL, name: "ACE Music Flash" },
  yue2: { model_id: YUE2_MUSIC_MODEL, name: "YuE2" },
} as const satisfies Record<MusicEngine, { model_id: string; name: string }>;
/** The model a music engine fixes on a ComfyUI provider; ACE Music Flash by default. */
export function musicModelId(engine: MusicEngine | undefined): string {
  return COMFY_MUSIC_ENGINES[engine ?? "ace"].model_id;
}

/**
 * A project's built-in stills and video models on the ComfyUI providers
 * (`image_engine`, `video_engine` in valryn.json): Qwen Image 2.1 and MiniMax
 * H3 at full steps, or their Turbo builds. FAL renders neither Turbo build.
 */
export const IMAGE_ENGINES = ["qwen", "qwen-turbo"] as const;
export type ImageEngine = (typeof IMAGE_ENGINES)[number];
export const VIDEO_ENGINES = ["h3", "h3-turbo"] as const;
export type VideoEngine = (typeof VIDEO_ENGINES)[number];
/** Sound effects on Local and Modal: Hunyuan Video Foley, through phazei's ComfyUI-HunyuanVideo-Foley nodes, from text or a take. */
export const HUNYUAN_FOLEY_MODEL = "hunyuan-video-foley";

/** Voice enhancement on Local: Tencent Hunyuan's AuK base, as a process of its own or, for another machine's ComfyUI, through its official ComfyUI-AuK nodes. */
export const AUK_ENHANCE_MODEL = "auk-base";

/** Speech recognition, on this machine whatever the provider: Whisper large-v3-turbo through whisper.cpp's `whisper-cli` executable, run by the worker on the CPU. */
export const WHISPER_MODEL = "whisper-large-v3-turbo";

/** Face measurement (face_check) on this machine's CPU whatever the provider: InsightFace buffalo_l (RetinaFace, ArcFace, 106-point landmarks) through scripts/faces.py. */
export const FACE_CHECK_MODEL = "insightface-buffalo-l";
/** Face fix (face_fix) on Local: inswapper_128 with CodeFormer through scripts/faces.py, after RTX VSR 2x in Local ComfyUI for a small face. */
export const FACE_FIX_MODEL = "inswapper-128-codeformer";

/** Background removal on Local: BiRefNet through ComfyUI's own nodes. */
export const BIREFNET_MODEL = "birefnet";

/** Motion graphics: HyperFrames, rendered in headless Chrome on this machine whatever the provider. */
export const HYPERFRAMES_MODEL = "hyperframes";

/** Upscaling on this computer, the default: Topaz Video's Proteus (prob-4) through the Topaz app's own ffmpeg. */
export const PROTEUS_MODEL = "topaz-proteus";
/** Upscaling on Local without Topaz: NVIDIA RTX Video Super Resolution through Comfy-Org's RTX node. */
export const RTX_VSR_MODEL = "rtx-vsr";
/** The upscalers an upscale may name, in the order `auto` tries them. */
export const UPSCALERS = [PROTEUS_MODEL, RTX_VSR_MODEL] as const;
export type Upscaler = (typeof UPSCALERS)[number];
/** What an upscale or the studio default may choose: an upscaler, or `auto` (Proteus when Topaz is ready, else RTX VSR), decided once when the job is queued. */
export const UPSCALER_CHOICES = ["auto", ...UPSCALERS] as const;
export type UpscalerChoice = (typeof UPSCALER_CHOICES)[number];

/** The detail pass before the upscaler, when an upscale asks for detail: SeedVR2 7B INT8 through ComfyUI's native nodes. */
export const SEEDVR2_MODEL = "seedvr2-7b-int8";
/** Topaz Video's Starlight Precise 2.6 (slp-26) run at source resolution through neuroserver as a pre-upscale detailer. */
export const STARLIGHT_MODEL = "topaz-starlight";
/** The detailers an upscale may run before the upscaler. */
export const DETAILERS = [SEEDVR2_MODEL, STARLIGHT_MODEL] as const;
export type Detailer = (typeof DETAILERS)[number];
/** What an upscale or Export may ask for as its detail pass: none, SeedVR2 7B, or Topaz Starlight 2.6. */
export const DETAIL_CHOICES = ["none", "seedvr2", "starlight"] as const;
export type DetailChoice = (typeof DETAIL_CHOICES)[number];

/*
  RunningHub (runninghub.ai) bills in credits: 0.17 credits per second on the
  24 GB tier (`default`), model loading included (measured 2026-11-08), and
  reports the credits each task used. A credit's dollar price is the plan's:
  Basic monthly, $18.90 for 12,800 credits (2026-11-08), the dearest credit of
  the plans that keep an API key, so a credit is never cheaper than this unless
  the plan is. Settings `runninghub_credit_usd` overrides it for another plan.
*/
export const RUNNINGHUB_CREDIT_USD = 18.9 / 12800;
/** A task settled from an older coin balance: Pro monthly, $14.90 for 54,000 coins (2026-10-28). */
export const RUNNINGHUB_COIN_USD = 14.9 / 54000;
/** The GPU tier every task asks for: 24 GB. 48 GB (`plus`) costs twice as much and measured no faster. */
export const RUNNINGHUB_INSTANCE = "default" as const;
/**
 * `create` requires a workflow id even when the request carries the whole graph,
 * which replaces it. Any workflow the key can open will do; this is a public
 * MiniMax H3 workflow (2026-10-28). Settings `runninghub_workflow_id` overrides it.
 */
export const RUNNINGHUB_CARRIER_WORKFLOW_ID = "2114623502035980289";
