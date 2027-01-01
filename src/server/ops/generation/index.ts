import { z } from "zod";
import { defineOp, spendInput } from "../define";
import { AUDIO_GENERATION, FAL_MUSIC_FIXTURE } from "../../../providers/fixtures";
import { ASPECT_RATIOS, IMAGE_QUALITIES, STORYBOARD_IMAGE_QUALITY, VIDEO_QUALITIES } from "../../../media/dims";
import { generateVideos } from "./videos";
import { generateAudio, generateSpeech, generateVoice } from "./audio";
import { generateImages, generateStoryboards } from "./images";
import { estimateWork } from "./prices";

/*
  Generation, for the app's create bar and the film agent alike. Each paid op
  plans every item, skips existing output and queued work, prices what is
  left, and checks the spend guard before anything reaches intake.ts (see
  ./batch.ts). The app sends `rerender`, `queue_behind` and
  `allow_unknown_cost` with a click, which is the user's intent; the agent
  sends them only after asking.
*/

const spend = {
  ...spendInput,
  provider: z
    .enum(["local", "modal", "fal", "runninghub"])
    .optional()
    .describe(
      "Render this call on this provider in place of the selected one, priced and guarded as that provider; it must be available. The selected provider is not changed. Use it when the user asks, or to spread planned work across providers when the brief and budget allow its cost.",
    ),
  rerender: z
    .boolean()
    .default(false)
    .describe(
      "Render again where output already exists. Only in a separate call, when another version is wanted (the user asked, or a review failed it within the brief and budget).",
    ),
  queue_behind: z
    .boolean()
    .default(false)
    .describe(
      "Queue another where the same work is still queued or running. Only in a separate call, when another version is wanted (the user asked, or a review failed it within the brief and budget).",
    ),
};
const aspectRatio = z.enum(ASPECT_RATIOS).optional().describe("This render only; omitted uses valryn.json's.");
const quality = z.enum(["draft", "final"]).optional();
const seed = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional();
const count = z.number().int().min(1).max(4).optional();
const range = (kind: "music" | "sfx") => AUDIO_GENERATION[kind].fixture.supportedParams.durationRangeS!;

export const estimate = defineOp({
  name: "estimate",
  description:
    "Price planned work without queuing anything, on the selected provider or the one named (provider). For one shot's video, pass shot (its id or folder) with provider; videos prices several. A shot not in the project is refused. Local is $0; Modal and RunningHub are bounded from measured jobs of the same model; FAL uses published rates. Unknown prices are null.",
  kind: "read",
  input: {
    quality,
    images: z.array(z.string()).optional().describe("Asset names, ids, or folders."),
    storyboards: z
      .object({ shots: z.array(z.string()), slot: z.enum(["opening", "closing"]), resolution: z.enum(IMAGE_QUALITIES).optional() })
      .optional(),
    speech_shots: z.array(z.string()).optional(),
    speech_engine: z
      .enum(["qwen", "breeze", "drama"])
      .optional()
      .describe(
        "Price the speech as this engine speaks it: breeze is Breeze TTS 2 and drama is Fish Audio Drama 3, on Local, Modal or RunningHub. Omitted: the project's speech_engine in valryn.json, else qwen.",
      ),
    music_duration_s: z.number().min(range("music")[0]).max(range("music")[1]).optional(),
    sfx_duration_s: z.number().min(range("sfx")[0]).max(range("sfx")[1]).optional(),
    shot: z
      .string()
      .min(1)
      .optional()
      .describe("One shot's id or folder (as describe_project lists it): price its video, as videos with that one shot does."),
    videos: z.array(z.string()).optional().describe("Shot ids or folders."),
    video_quality: z
      .enum(VIDEO_QUALITIES)
      .optional()
      .describe("Price the videos at this tier; omitted uses quality's preset or valryn.json's."),
    workflow: z
      .string()
      .optional()
      .describe(
        "A workflow plugin id: a video one prices the videos as it renders them, a still one the images and storyboards. FAL's videos need one.",
      ),
    turbo: z
      .boolean()
      .optional()
      .describe(
        "Price the videos as MiniMax H3 Turbo and the stills as Qwen Image Turbo render them (false: at full steps). Omitted: the project's video_engine and image_engine in valryn.json.",
      ),
    music_engine: z
      .enum(["ace", "yue2"])
      .optional()
      .describe("Price music_duration_s as this engine makes it on Modal. Omitted: the project's music_engine in valryn.json, else ace."),
    count,
    provider: z
      .enum(["local", "modal", "fal", "runninghub"])
      .optional()
      .describe("Price on this provider to compare; the selected provider is not changed."),
  },
  run: async ({ shot, ...input }, { project, db }) =>
    estimateWork(project.root, { ...input, videos: [...(input.videos ?? []), ...(shot ? [shot] : [])] }, db),
});

export const generateImagesOp = defineOp({
  name: "generate_images",
  description:
    'Paid. Reference stills into asset folders (characters get a 16:9 sheet), or "unassigned" with a prompt. Skips assets that already have stills.',
  kind: "paid",
  input: {
    targets: z.array(z.string().min(1)).min(1).describe('Asset names, ids, or folders, or "unassigned".'),
    prompt: z
      .string()
      .optional()
      .describe("Sent byte-for-byte. Omit to use reference_prompt or the drafted sheet prompt, which names references as <image1>..."),
    count,
    seed,
    quality,
    references: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Project-relative images to edit or draw from, such as a real photograph saved into the asset's images/. Qwen Image names them <image1>, <image2>... in this order.",
      ),
    new_view: z
      .boolean()
      .default(false)
      .describe(
        "Add another angle (a reverse, a detail) beside existing stills, from prompt. Not a re-render; at the project aspect ratio.",
      ),
    aspect_ratio: aspectRatio,
    image_quality: z.enum(IMAGE_QUALITIES).optional().describe("This render only; omitted uses quality's preset or valryn.json's."),
    fal_quality: z.enum(["low", "medium", "high"]).optional().describe("GPT Image quality on FAL. Refused with a workflow plugin."),
    fal_resolution: z.enum(IMAGE_QUALITIES).optional().describe("Image tier on FAL."),
    label: z.string().optional().describe("A name for the still in the app's media library."),
    workflow: z
      .string()
      .optional()
      .describe("A still workflow plugin id from get_studio_status, rendered instead of Qwen Image; a request it cannot take is refused."),
    turbo: z
      .boolean()
      .optional()
      .describe(
        "Qwen Image 2.1 Turbo on Local, Modal or RunningHub: its 8-step checkpoint instead of 40 steps, much faster, lower fidelity. Refused on FAL and with a workflow plugin. false: the full 40 steps. Omitted: the project's image_engine in valryn.json (qwen-turbo is Turbo), else full steps; a workflow plugin ignores it.",
      ),
    ...spend,
  },
  run: async (input, { project, db }) => generateImages(project.root, input, db),
});

export const generateStoryboardsOp = defineOp({
  name: "generate_storyboards",
  description:
    "Paid. Opening or closing stills into shots' storyboards/. Opening frames use the cast's favorite stills; closing frames are drawn from conditioning.start. Never edits shot.json.",
  kind: "paid",
  input: {
    shots: z.array(z.string().min(1)).min(1),
    slot: z.enum(["opening", "closing"]),
    references: z
      .array(z.string())
      .optional()
      .describe(
        "Replace the cast stills, as <image1>, <image2>… in order. Each is an asset name (its favorite still), an image id, or a path relative to the project or the shot folder, such as a storyboard of another shot.",
      ),
    extra_reference: z
      .string()
      .optional()
      .describe("One more image after the references: an asset name, an image id, or a path relative to the project or the shot folder."),
    from: z.string().optional().describe("Closing source: start (default), none, or a project image id."),
    seed,
    prompt: z.string().optional().describe("Sent byte-for-byte, for every shot. Omit to draft from storyboard_plan."),
    prompts: z
      .record(z.string(), z.string().min(1))
      .optional()
      .describe(
        "A prompt for each shot, keyed by the shot as shots names it, each sent byte-for-byte, in place of prompt; a shot without one is drafted from storyboard_plan.",
      ),
    count,
    resolution: z
      .enum(IMAGE_QUALITIES)
      .optional()
      .describe(`Default ${STORYBOARD_IMAGE_QUALITY} whatever the project's settings; 2K only for a board to review closely.`),
    workflow: z
      .string()
      .optional()
      .describe("A still workflow plugin id from get_studio_status, rendered instead of Qwen Image; a request it cannot take is refused."),
    turbo: z
      .boolean()
      .optional()
      .describe(
        "Qwen Image 2.1 Turbo on Local, Modal or RunningHub: its 8-step checkpoint instead of 40 steps, much faster, lower fidelity. Refused on FAL and with a workflow plugin. false: the full 40 steps. Omitted: the project's image_engine in valryn.json (qwen-turbo is Turbo), else full steps; a workflow plugin ignores it.",
      ),
    ...spend,
  },
  run: async (input, { project, db }) => generateStoryboards(project.root, input, db),
});

export const generateSpeechOp = defineOp({
  name: "generate_speech",
  description:
    "A single-line shot's dialogue in its speaker's qwen_voice into the shot's audio/, or free text spoken by a character or, without one, the project's narrator. Every provider speaks with Qwen3-TTS, cloning the same voice (paid on FAL, Modal and RunningHub, free on Local), unless engine names Breeze TTS 2 (breeze) or Fish Audio Drama 3 (drama). On FAL the first line in a voice also pays for its clone, which FAL does not price: that line's cost is unknown and needs allow_unknown_cost.",
  kind: "paid",
  input: {
    shots: z.array(z.string().min(1)).optional(),
    text: z.string().optional(),
    character: z
      .string()
      .optional()
      .describe(
        "Free text: the character who speaks it and whose audio/ the clip lands in; without one, the project's narrator speaks it into unassigned/.",
      ),
    cut: z
      .boolean()
      .optional()
      .describe("With text: land the clip in cut/audio/ as narration for the cut, spoken by character or the narrator."),
    shot: z
      .string()
      .optional()
      .describe("With text: land the clip in this shot's audio/ (an id or folder), spoken by character or the narrator."),
    language: z.string().optional().describe("Free text: English or Chinese; detected when omitted."),
    engine: z
      .enum(["qwen", "breeze", "drama"])
      .optional()
      .describe(
        "Omitted: the project's speech_engine in valryn.json, else qwen; the result's engine says which spoke. qwen: Qwen3-TTS on every provider. breeze: Breeze TTS 2 on Local (free; the Breeze TTS 2 pack), Modal or RunningHub; refused on FAL. drama: Fish Audio Drama 3 on Local (free; W4A8, the drama-local pack), Modal (FP8, the drama pack) or RunningHub; refused on FAL. Its text takes Drama 3's directions and cues as written, e.g. [sighs], [pause], <whisper>...</whisper>. Every engine clones the same voice sample, so a character keeps one voice. Breeze TTS 2 is for research and non-commercial use only; Drama 3 is under the Fish Audio Community License.",
      ),
    ...spend,
  },
  run: async (input, { project, db }) => generateSpeech(project.root, input, db),
});

export const generateVoiceOp = defineOp({
  name: "generate_voice",
  description:
    "A new voice designed from a description, sent exactly as written: put sex, age, timbre, accent and manner in it. sex and age only label the voice for the picker's filters and are never added to the prompt. It reads text (or the language's fixed passage) into the project's voices/, so it can be cloned as it stands: listen, then name it in a character.json qwen_voice or valryn.json narrator (list_voices gives the exact value). Prefer a stock voice when one fits.",
  kind: "paid",
  input: {
    name: z.string().optional().describe('Name for the voice (e.g. "Old Ferryman").'),
    language: z.enum(["English", "Chinese"]),
    sex: z.enum(["male", "female"]).optional().describe("Label for the voice filters; say it in the description too."),
    age: z
      .enum(["child", "teen", "20s-30s", "40s-50s", "60+"])
      .optional()
      .describe("Label for the voice filters; say it in the description too."),
    description: z.string().min(1).describe("The full voice prompt, sent byte-for-byte: sex, age, timbre, accent, manner."),
    text: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe(
        "What the voice reads, in its language, e.g. a line in the character's own words. It becomes the voice's transcript. Default: the language's fixed passage.",
      ),
    count: z
      .number()
      .int()
      .min(1)
      .max(4)
      .optional()
      .describe("Candidates to design, differing only by seed, to compare by ear. Default 1."),
    engine: z
      .enum(["qwen", "breeze"])
      .optional()
      .describe(
        "qwen (default): Qwen3-TTS on every provider. breeze: Breeze TTS 2 on Local (free; the Breeze TTS 2 pack), Modal or RunningHub; refused on FAL. It designs the voice; any engine, drama (Fish Audio Drama 3) included, can then speak it. drama designs no voice and is refused here. Breeze TTS 2 is for research and non-commercial use only.",
      ),
    ...spend,
  },
  run: async (input, { project, db }) => generateVoice(project.root, input, db),
});

export const generateMusicOp = defineOp({
  name: "generate_music",
  description: `Authored style/description and optional lyrics; defaults to instrumental. duration_s is a maximum: the model may return a shorter piece, and wait_for_jobs reports its measured output_duration_s. Adds audio without selecting or mixing it. Local (free) and Modal (paid) use ACE Music Flash (the ace-music pack), or YuE2 with engine yue2 (the music pack; non-commercial weights; on Modal with lyrics only, an instrumental refused). FAL uses Lyria 3.5 (${FAL_MUSIC_FIXTURE.pricing.rates.perGeneration!.toFixed(2)} a piece; prompt only: lyrics, structure and length go in the prompt, and lyrics are refused) and refuses a named engine. RunningHub refuses music. The result's engine says which made it. Skips matching output or queued work.`,
  kind: "paid",
  input: {
    prompt: z.string().min(1),
    duration_s: z.number().optional(),
    seed: z.number().int().nonnegative().optional(),
    lyrics: z.string().optional(),
    instrumental: z.boolean().optional(),
    scene_id: z.string().optional(),
    engine: z
      .enum(["ace", "yue2"])
      .optional()
      .describe(
        "Omitted: the project's music_engine in valryn.json, else ace. ace: ACE Music v1 Flash on Local or Modal (sung or instrumental, up to 300 s here; ACE Music v1 Flash Community License). yue2: YuE2 on Local or Modal (CC-BY-NC-4.0, non-commercial). Refused on FAL.",
      ),
    cut: z.boolean().optional().describe("Land in cut/audio/: score that runs across scenes. Otherwise scene_id, or unassigned/."),
    ...spend,
  },
  run: async (input, { project, db }) => generateAudio(project.root, "music", input, db),
});

export const generateSfxOp = defineOp({
  name: "generate_sfx",
  description:
    "Optional source_take_id generates synchronized sound, extracted into a separate audio file. Adds audio without changing the source take or mixing exports. Local and Modal render Hunyuan Video Foley in ComfyUI, from a take or from the prompt alone (free on Local; the Foley pack and the ComfyUI-HunyuanVideo-Foley custom node). FAL uses Hunyuan Video Foley for a take and MMAudio V2 for text (paid). Refused on RunningHub.",
  kind: "paid",
  input: {
    prompt: z.string().min(1),
    duration_s: z.number().optional(),
    seed: z.number().int().nonnegative().optional(),
    shot_id: z.string().optional(),
    scene_id: z.string().optional(),
    source_take_id: z.string().optional(),
    ...spend,
  },
  run: async (input, { project, db }) => generateAudio(project.root, "sfx", input, db),
});

export const generateVideosOp = defineOp({
  name: "generate_videos",
  description:
    "Paid. Takes into shots' takes/, rendered with shot.json conditioning and video_prompt; the current speech of the shot (favorite, else newest) guides Local/Modal renders while it matches the line, or as it is when it is an excerpt (excerpt_audio). Reports shots whose conditioning files are missing as waiting. MiniMax H3 (Local, Modal, RunningHub) renders video_quality 480p or 768p, its native canvases, or 1088p (1920×1088), and refuses 1080p: deliver H3 larger with upscale. On FAL name a workflow; H3 there is minimax-h3, 480p or 768p, 5 to 15 s. 1080p is for a workflow plugin that renders it natively (HappyWan, Kling 4.5).",
  kind: "paid",
  input: {
    shots: z.array(z.string().min(1)).min(1),
    prompt: z.string().optional().describe("Sent byte-for-byte for every listed shot. Usually omit and set video_prompt per shot."),
    count,
    seed,
    quality,
    workflow: z
      .string()
      .optional()
      .describe(
        "A video workflow plugin id from get_studio_status, instead of the built-in MiniMax H3; required on FAL. It must run on the selected provider; a shot it cannot render is refused, never sent to another model.",
      ),
    turbo: z
      .boolean()
      .optional()
      .describe(
        "MiniMax H3 with the official Turbo LoRAs on Local, Modal or RunningHub (Frames 8 steps, References 4, instead of 20): much faster and cheaper, lower fidelity. Refused on FAL and with a workflow plugin. false: the full 20 steps. Omitted: the project's video_engine in valryn.json (h3-turbo is Turbo), else full steps; a workflow plugin ignores it.",
      ),
    aspect_ratio: aspectRatio,
    video_quality: z
      .enum(VIDEO_QUALITIES)
      .optional()
      .describe(
        "This render only, on every provider; omitted uses quality's preset or valryn.json's. MiniMax H3 takes 480p, 768p or 1088p (1920×1088); a workflow plugin sends its own value for each and refuses the rest (HappyWan: 480p, 720p, 1080p; Kling 4.5: 480p, 1080p; FAL's MiniMax H3: 480p, 768p; Muse Video 2: 720p).",
      ),
    references: z
      .array(z.string().min(1))
      .optional()
      .describe("Images or video clips sent beside the conditioning, as project-relative paths."),
    guide_speech: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The speech clip (media id) the take is rendered against. Omitted: the shot's current speech when it matches the line or is an excerpt; null: none. An excerpt guides without the line and voice match.",
      ),
    ...spend,
  },
  run: async (input, { project, db }) => generateVideos(project.root, input, db),
});

export const GENERATION_OPS = [
  estimate,
  generateImagesOp,
  generateStoryboardsOp,
  generateSpeechOp,
  generateVoiceOp,
  generateMusicOp,
  generateSfxOp,
  generateVideosOp,
] as const;
