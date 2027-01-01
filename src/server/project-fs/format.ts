import { z } from "zod";
import { ASPECT_RATIOS, IMAGE_QUALITIES, MAX_DURATION_S, MIN_DURATION_S, VIDEO_QUALITIES } from "../../media/dims";
import { LUFS_RANGE } from "../media/loudness";
import { IMAGE_ENGINES, MUSIC_ENGINES, SPEECH_ENGINES, VIDEO_ENGINES } from "../../providers/fixtures";

/** Project folder format v1. JSON Schemas are generated from these definitions. */
const id = z.uuid();
const relativePath = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.includes("\\") &&
      !value.startsWith("/") &&
      !/^[a-zA-Z]:/.test(value) &&
      value.split("/").every((part) => part !== ".." && part !== "." && part !== ""),
    "Use a forward-slash path inside the project folder.",
  );
const optionalPath = relativePath.nullable().optional();
const entity = { id, name: z.string().min(1) };

/**
 * The media a project folder holds, by extension: what the scan lists, what an
 * upload may be, and what the project-media route serves. A file of any other
 * type is not media to Valryn.
 */
export const MEDIA_EXTENSIONS: Record<string, "image" | "video" | "audio"> = {
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
  ".mp4": "video",
  ".mov": "video",
  ".webm": "video",
  ".mp3": "audio",
  ".wav": "audio",
  ".m4a": "audio",
  ".flac": "audio",
};

/** Whether each sound is rendered in the take (native) or added in post, when valryn.json omits it. */
export const AUDIO_POLICY_DEFAULTS = { audio_dialogue: "post", audio_music: "post", audio_sfx: "native" } as const;

/**
 * Where a picture cut under speech may fall: at a pause or a punctuation mark
 * (pause, the default), or only after a punctuation mark (punctuation).
 */
export const CUT_BREAKS = ["pause", "punctuation"] as const;
export type CutBreaks = (typeof CUT_BREAKS)[number];

export const projectSchema = z
  .object({
    format: z.literal(1),
    ...entity,
    aspect_ratio: z.enum(ASPECT_RATIOS),
    video_quality: z.enum(VIDEO_QUALITIES),
    image_quality: z.enum(IMAGE_QUALITIES),
    style_preset: z.string().min(1),
    /** Rendered in the take (native) or added in post; AUDIO_POLICY_DEFAULTS when omitted. */
    audio_dialogue: z.enum(["native", "post"]).optional(),
    audio_music: z.enum(["native", "post"]).optional(),
    audio_sfx: z.enum(["native", "post"]).optional(),
    /** The voice for lines no character speaks, such as narration. */
    narrator: z
      .lazy(() => qwenVoiceSchema)
      .nullable()
      .optional(),
    /** The engine generate_speech speaks with when a call names none; qwen when omitted. */
    speech_engine: z.enum(SPEECH_ENGINES).optional(),
    /** The engine generate_music makes music with on Local or Modal when a call names none; ace when omitted. */
    music_engine: z.enum(MUSIC_ENGINES).optional(),
    /** The built-in stills model on Local, Modal or RunningHub when a call sends no turbo: qwen (Qwen Image 2.1) when omitted, or qwen-turbo. */
    image_engine: z.enum(IMAGE_ENGINES).optional(),
    /** The built-in video model on Local, Modal or RunningHub when a call sends no turbo: h3 (MiniMax H3) when omitted, or h3-turbo. */
    video_engine: z.enum(VIDEO_ENGINES).optional(),
    /** Where the sync lint lets a cut under speech fall; pause when omitted. */
    cuts_at: z.enum(CUT_BREAKS).optional(),
  })
  .passthrough();

const assetBase = {
  ...entity,
  description: z.string().nullable().optional(),
  reference_prompt: z.string().nullable().optional(),
  favorite: optionalPath,
};

/**
 * A Qwen3-TTS voice, which every line clones on every provider: either one of
 * Valryn's stock voices by id, or a sample in the project and its exact
 * transcript. `description` records the design a sample was made from, when
 * it was; it is shown, never sent.
 */
export const qwenVoiceSchema = z.union([
  z.object({ stock: z.string().min(1) }).strict(),
  z
    .object({
      reference_audio: relativePath,
      reference_text: z.string().trim().min(1),
      description: z.string().trim().min(1).nullable().optional(),
    })
    .strict(),
]);
export type QwenVoice = z.infer<typeof qwenVoiceSchema>;

export const characterSchema = z
  .object({
    ...assetBase,
    appearance_notes: z.string().nullable().optional(),
    performance_notes: z.string().nullable().optional(),
    /** The voice this character speaks in. */
    qwen_voice: qwenVoiceSchema.nullable().optional(),
    is_voice_only: z.boolean().optional(),
    /**
     * The image face_fix swaps this character's face from when a call names
     * source face_source: a still in the project (a photo imported for them, or
     * one of their stills). Without it, and by default, the sheet face is used.
     * Every one of their fixes uses the same source, so they stay alike.
     */
    face_source: optionalPath,
  })
  .passthrough();

export const locationSchema = z.object(assetBase).passthrough();
export const objectSchema = z.object(assetBase).passthrough();

export const sceneSchema = z
  .object({
    ...entity,
    description: z.string().nullable().optional(),
    location: z.string().nullable().optional(),
    time_context: z.string().nullable().optional(),
  })
  .passthrough();

export const conditioningSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("start"), start: relativePath }),
  z.object({ mode: z.literal("start_end"), start: relativePath, end: relativePath }),
  z.object({ mode: z.literal("references"), references: z.array(z.string().min(1)).min(1) }),
]);

export const shotSchema = z
  .object({
    id,
    description: z.string().nullable().optional(),
    action: z.string().nullable().optional(),
    shot_size: z.enum(["wide", "medium-wide", "medium", "close-up", "over-the-shoulder", "full body"]).optional(),
    duration_s: z.number().int().min(MIN_DURATION_S).max(MAX_DURATION_S),
    camera: z
      .object({ motion: z.string().min(1) })
      .passthrough()
      .optional(),
    dialogue: z.array(z.object({ speaker: z.string(), language: z.string(), text: z.string() }).passthrough()).optional(),
    soundscape: z.string().nullable().optional(),
    music: z.string().nullable().optional(),
    avoid: z.string().nullable().optional(),
    cast: z
      .object({
        characters: z.array(z.string()),
        locations: z.array(z.string()),
        objects: z.array(z.string()),
      })
      .optional(),
    storyboard_plan: z
      .object({
        first: z.string().nullable(),
        last: z.string().nullable(),
        continues_previous: z.boolean(),
      })
      .nullable()
      .optional(),
    conditioning: conditioningSchema.nullable().optional(),
    /** Frames or References when `conditioning` is null; without it, a shot with cast uses References. */
    generator: z.enum(["frames", "references"]).optional(),
    video_prompt: z.string().nullable().optional(),
    pinned_take: optionalPath,
  })
  .passthrough();

/**
 * What a recognizer heard in a media file (`transcribe`): kept in the file's
 * own sidecar, so it is made once and goes wherever the file goes.
 */
const transcriptSchema = z
  .object({
    text: z.string(),
    language: z.string().nullable(),
    has_speech: z.boolean(),
    segments: z.array(
      z.object({
        start_s: z.number().nonnegative(),
        end_s: z.number().nonnegative(),
        text: z.string(),
        confidence: z.number().min(0).max(1).optional(),
        words: z.array(z.object({ word: z.string(), start_s: z.number().nonnegative(), end_s: z.number().nonnegative() })).optional(),
      }),
    ),
    non_speech_notes: z.array(z.string()).optional(),
    words_on_file_clock: z.boolean().optional(),
    provider: z.string(),
    model: z.string(),
    created_at: z.iso.datetime({ offset: true }),
  })
  .passthrough();

/**
 * The film agent's review of a still or take (`review_media`): its parts as
 * the agent judged them, the score Valryn weighed from them
 * (`src/media/review.ts`), and the agent's note. A new review replaces it.
 */
export const reviewSchema = z
  .object({
    faithfulness: z.number().min(0).max(100),
    look: z.number().min(0).max(100),
    motion: z.number().min(0).max(100).optional(),
    blocker: z.enum(["fixable", "unusable"]).nullable(),
    score: z.number().min(0).max(100),
    note: z.string().min(1),
    reviewed_at: z.iso.datetime({ offset: true }),
  })
  .strict();

/**
 * Where an imported file came from (import_media): the page it was taken
 * from, what it is and who made it, its licence and the credit line it asks
 * for, as the agent read them there. Only the URL is required; a licence or
 * credit not recorded is unknown, not free.
 */
export const mediaSourceSchema = z
  .object({
    url: z.url({ protocol: /^https?$/ }),
    title: z.string().min(1).optional(),
    author: z.string().min(1).optional(),
    license: z.string().min(1).optional(),
    credit: z.string().min(1).optional(),
    /** The day the page says it was published, yyyy-mm-dd. */
    published: z.iso.date().optional(),
    /** The stretch of the page's video a clip is, in its seconds (`import_clip`). */
    in_s: z.number().min(0).optional(),
    out_s: z.number().min(0).optional(),
    retrieved_at: z.iso.datetime({ offset: true }),
  })
  .strict();

export const sidecarSchema = z
  .object({
    id,
    kind: z.enum(["image", "video", "audio"]),
    role: z.enum([
      "sheet",
      "view",
      "opening",
      "closing",
      "speech",
      "voice",
      "music",
      "sfx",
      "take",
      "turnaround",
      "extract",
      "export",
      "clean",
      "effects",
      "motion",
      "archive",
    ]),
    created_at: z.iso.datetime({ offset: true }),
    origin: z.enum(["valryn", "imported"]),
    job_id: id.optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
    prompt: z.string().optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    seed: z.number().int().nullable().optional(),
    references: z.array(z.object({ path: relativePath, sha256: z.string().regex(/^[a-f0-9]{64}$/i) })).optional(),
    parent: relativePath.nullable().optional(),
    cost: z
      .object({ usd: z.number().nonnegative(), basis: z.enum(["measured", "estimated"]) })
      .nullable()
      .optional(),
    request_id: z.string().nullable().optional(),
    /** An asset still's framing, as the app's reference picker shows it. */
    image_role: z.enum(["face", "body", "full", "view", "opening", "closing"]).optional(),
    transcript: transcriptSchema.optional(),
    review: reviewSchema.optional(),
    source: mediaSourceSchema.optional(),
  })
  .passthrough();

/**
 * Which recording of a clip's sound the cut plays: the file itself, its
 * `clean` version (the voice alone: AuK, made by `enhance_voice`, a `clean`
 * file whose sidecar `parent` is the source), or its `effects` version
 * (everything but the voice: the source less DeepFilterNet's voice, an
 * `effects` file made by the same job). The source file never changes.
 */
const voiceSchema = z.enum(["original", "clean", "effects"]);

const channels = z.tuple([z.number().min(-0.5).max(0.5), z.number().min(-0.5).max(0.5), z.number().min(-0.5).max(0.5)]);
/**
 * A colour grade (media/grade.ts compiles it to one LUT): an optional
 * built-in look (media/looks.ts) at a strength, then an optional .cube in the
 * project, then exposure in stops, contrast,
 * saturation, temperature, tint, highlights and shadows (-1 to 1), and lift, gamma and gain per
 * channel (-0.5 to 0.5). The film's grade applies to every picture item, and
 * an item's own grade on top of it. Title cards are never graded.
 */
export const gradeSchema = z
  .object({
    look: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .nullable()
      .optional(),
    look_strength: z.number().min(0).max(1).optional(),
    /** Set by match_clips; any other edit of the grade drops it, and match_clips then leaves the grade alone. */
    match: z.literal(true).optional(),
    /** The take match_clips measured, beside `match`: when the item now plays another take, get_cut reports the grade as measured on the old one. */
    matched_on: relativePath.optional(),
    lut: relativePath
      .regex(/\.cube$/i, "must be a .cube file")
      .nullable()
      .optional(),
    exposure: z.number().min(-4).max(4).optional(),
    contrast: z.number().min(-1).max(1).optional(),
    saturation: z.number().min(-1).max(1).optional(),
    temperature: z.number().min(-1).max(1).optional(),
    tint: z.number().min(-1).max(1).optional(),
    highlights: z.number().min(-1).max(1).optional(),
    shadows: z.number().min(-1).max(1).optional(),
    lift: channels.optional(),
    gamma: channels.optional(),
    gain: channels.optional(),
  })
  .strict();

/**
 * A camera finish (media/cameras.ts draws it): a preset by id at a strength
 * (0 to 1, default 1). The film's applies to every picture item; an item's own
 * replaces it, and an item's null preset turns it off for that item. Title
 * cards never get one.
 */
export const cameraSchema = z
  .object({
    preset: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .nullable(),
    strength: z.number().min(0).max(1).optional(),
  })
  .strict();

/**
 * What a shot item shows in place of its take's picture, while its sound
 * plays on: a colour or a still in the project. Use cutout sets it when the
 * take's cutout goes on a layer above, so the cutout stands on a new background.
 */
const backdropSchema = z.union([
  z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be #RRGGBB") }).strict(),
  z.object({ image: relativePath }).strict(),
]);

/** How fast a shot item may play its take: a quarter speed to four times. */
export const SPEED_RANGE = { min: 0.25, max: 4 } as const;

/** How a picture item (take or still) fits a frame of another aspect: cover fills and centre-crops (default); letterbox fits inside with black bars. */
export const ITEM_FITS = ["cover", "letterbox"] as const;
export type ItemFit = (typeof ITEM_FITS)[number];

/**
 * One picture item of the cut. `dissolve_s` cross-fades from the item before it.
 * `id` names the item for edits (trim, split, move); the cut's ops give every
 * item one when they first write the file, and a hand-written item may omit it.
 */
const takeItemShape = {
  id: id.optional(),
  shot: id.optional(),
  take: z.string().min(1).optional(),
  in_s: z.number().min(0).optional(),
  out_s: z.number().positive().optional(),
  dissolve_s: z.number().min(0).optional(),
  speed: z.number().min(SPEED_RANGE.min).max(SPEED_RANGE.max).optional(),
  freeze_s: z.number().positive().max(10).optional(),
  gain_db: z.number().min(-60).max(12).optional(),
  mute: z.boolean().optional(),
  // The take that was playing when mute was set: when the item now plays another take, get_cut reports the mute as set on the old one.
  muted_on: relativePath.optional(),
  voice: voiceSchema.optional(),
  grade: gradeSchema.optional(),
  camera: cameraSchema.optional(),
  backdrop: backdropSchema.optional(),
  fit: z.enum(ITEM_FITS).optional(),
};
const imageItemSchema = z
  .object({
    id: id.optional(),
    image: relativePath,
    duration_s: z.number().positive().max(60),
    dissolve_s: z.number().min(0).optional(),
    grade: gradeSchema.optional(),
    camera: cameraSchema.optional(),
    fit: z.enum(ITEM_FITS).optional(),
  })
  .strict();
const titleItemSchema = z
  .object({
    id: id.optional(),
    title: z.string().min(1),
    subtitle: z.string().optional(),
    duration_s: z.number().positive().max(60),
    dissolve_s: z.number().min(0).optional(),
  })
  .strict();

export const cutItemSchema = z.union([
  // A take by its shot (the current take), or by its media id or path, in the project or in the shot.
  // gain_db raises or lowers the take's own sound in the cut; mute silences it. The take file is unchanged.
  // speed plays in_s..out_s faster or slower (picture and sound); freeze_s then holds its last frame, over silence.
  z
    .object(takeItemShape)
    .strict()
    .refine((item) => item.shot || item.take, "names neither a shot nor a take"),
  imageItemSchema,
  titleItemSchema,
]);

/** A cut item as an op takes it: its shot by id or by folder (as generate calls name shots), written to cut.json as the shot's id. */
export const cutItemInputSchema = z.union([
  z
    .object({ ...takeItemShape, shot: z.string().min(1).optional() })
    .strict()
    .refine((item) => item.shot || item.take, "names neither a shot nor a take"),
  imageItemSchema,
  titleItemSchema,
]);

/**
 * A picture laid over the cut on a track (LAYER_TRACKS): a video (an alpha WebM or MOV keeps
 * its transparency) or an image, from `start_s` on the film's clock. A video
 * plays from `in_s` for `duration_s` (else to its end); an image needs
 * `duration_s`. It is fitted inside the frame (`fit` contain, the default) or
 * fills it, cropped at its edges (`fit` cover), then scaled by `scale`, centred at
 * `x`, `y` (fractions of the frame, 0.5 the middle), at `opacity`, with its own
 * fades. A track carries picture only; its sound is not mixed.
 */
/** How a layer clip meets the frame: inside it (contain), or filling it with its edges cropped (cover). */
export const LAYER_FITS = ["contain", "cover"] as const;

const layerClipSchema = z
  .object({
    id,
    path: relativePath,
    start_s: z.number().min(0),
    in_s: z.number().min(0).optional(),
    duration_s: z.number().positive().optional(),
    x: z.number().min(0).max(1).optional(),
    y: z.number().min(0).max(1).optional(),
    scale: z.number().positive().max(4).optional(),
    fit: z.enum(LAYER_FITS).optional(),
    opacity: z.number().min(0).max(1).optional(),
    fade_in_s: z.number().min(0).max(10).optional(),
    fade_out_s: z.number().min(0).max(10).optional(),
    note: z.string().optional(),
  })
  .strict();

/**
 * The two tracks over the picture, drawn in this order: Overlay (pictures
 * over the film: cutouts, picture-in-picture, a still) and Graphics on top
 * (titles, lower thirds, logos), so text is never hidden behind a picture.
 * Clips on one track never overlap.
 */
export const LAYER_TRACKS = ["overlay", "graphics"] as const;
export type LayerTrack = (typeof LAYER_TRACKS)[number];
const layersSchema = z
  .object({
    overlay: z.array(layerClipSchema).default([]),
    graphics: z.array(layerClipSchema).default([]),
  })
  .strict();

/** A spoken language of the film, as a short tag: en, zh, zh-Hans, pt-BR. */
export const languageTag = z
  .string()
  .regex(/^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$/, "must be a language tag such as en, zh or zh-Hans");

/**
 * A sound laid over the cut: music, narration (any speech in the project,
 * usually lines in the project's narrator), or a take's own sound
 * separated from its picture as dialogue or effects (separate_audio), starting
 * at `start_s` on the film's clock. Level, fades and ducking follow its kind
 * (CUE_RULES in cut.ts); a music cue ends where the next one starts. Cues of
 * one kind may overlap. `in_s` starts the file that far in, `duration_s` stops
 * it after that long (else it plays to its file's end), `gain_db` moves the
 * level from its kind's, and `fade_in_s`/`fade_out_s` replace its kind's fades.
 */
export const cueSchema = z
  .object({
    id,
    kind: z.enum(["music", "narration", "dialogue", "effects"]),
    path: relativePath,
    start_s: z.number().min(0),
    in_s: z.number().min(0).optional(),
    duration_s: z.number().positive().optional(),
    gain_db: z.number().min(-40).max(12).optional(),
    fade_in_s: z.number().min(0).max(10).optional(),
    fade_out_s: z.number().min(0).max(10).optional(),
    note: z.string().optional(),
    voice: voiceSchema.optional(),
    /** A narration cue's spoken words over what it plays, for subtitles; before the speech sidecar's prompt. */
    text: z.string().min(1).optional(),
    /** The one language whose version plays it; without it, it plays in every version. */
    language: languageTag.optional(),
  })
  .strict();

/**
 * How the cut's subtitles look and ship. Sizes are as libass reads an SRT (a
 * script 288 lines tall, so 16 is about a seventeenth of the frame), colours
 * #RRGGBB. Without `font`, Microsoft YaHei on Windows and the fontconfig CJK
 * font elsewhere, which cover Chinese and Latin. `max_chars` is only checked:
 * longer lines are reported, never rewrapped.
 */
export const SUBTITLE_STYLE_DEFAULTS = { size: 16, color: "#FFFFFF", outline: 1, position: "bottom", margin_v: 24 } as const;
const subtitleStyleSchema = z
  .object({
    font: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[^,:'"\\]+$/, "must be a font name")
      .optional(),
    size: z.number().min(6).max(72).optional(),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, "must be #RRGGBB")
      .optional(),
    outline: z.number().min(0).max(6).optional(),
    position: z.enum(["bottom", "top"]).optional(),
    margin_v: z.number().int().min(0).max(300).optional(),
    max_chars: z.number().int().min(4).max(120).optional(),
  })
  .strict();
const srtPath = relativePath.regex(/\.srt$/i, "must be an .srt file");
/**
 * The cut's subtitles: an .srt in the project on the film's clock, as a path,
 * or with how it looks and ships: `burn` into the picture (default true),
 * `soft` as a subtitle stream in the MP4 (default false). Either way the .srt
 * is written beside the export. `timed_on` names, per picture item id, the
 * take its lines were timed on (export_srt use_in_cut records it), so a retake
 * is reported.
 */
const subtitlesSchema = z.union([
  srtPath,
  z
    .object({
      path: srtPath,
      style: subtitleStyleSchema.optional(),
      burn: z.boolean().optional(),
      soft: z.boolean().optional(),
      timed_on: z.record(z.string().min(1), relativePath).optional(),
    })
    .strict(),
]);

const busTrim = z.number().min(-24).max(12).optional();
/**
 * How the cut's sound is mixed: the integrated loudness in LUFS it is brought
 * to (a DELIVERY_TARGETS profile's or any value in LUFS_RANGE, media/loudness.ts), and a trim in dB per bus on top of
 * the levels each clip is measured to.
 */
const mixSchema = z
  .object({
    lufs: z.number().min(LUFS_RANGE.min).max(LUFS_RANGE.max).optional(),
    buses: z.object({ dialogue: busTrim, narration: busTrim, effects: busTrim, music: busTrim }).strict().optional(),
  })
  .strict();

/**
 * cut.json: the film's assembly. `edit` lists the picture in order; without it
 * the cut is every current take in story order. `skip_scenes` leaves whole
 * scenes out of either, by scene id. `layers` lay pictures over it. `cues` lay
 * sound over it. `subtitles` names an .srt in the project, timed on the film's
 * clock from 0:00. A film in more than one language is one picture: `language`
 * is its main one, whose subtitles are `subtitles`, and `versions` lists the
 * others, each with its own. A version plays its language's cues and those
 * that name no language.
 */
export const cutSchema = z
  .object({
    edit: z.array(cutItemSchema).min(1).nullable().optional(),
    skip_scenes: z.array(id).default([]),
    layers: layersSchema.default({ overlay: [], graphics: [] }),
    cues: z.array(cueSchema).default([]),
    subtitles: subtitlesSchema.nullable().optional(),
    language: languageTag.optional(),
    versions: z
      .array(z.object({ language: languageTag, subtitles: subtitlesSchema.nullable().optional() }).strict())
      .min(1)
      .max(7)
      .optional(),
    mix: mixSchema.optional(),
    grade: gradeSchema.optional(),
    camera: cameraSchema.optional(),
  })
  .strict()
  .superRefine((cut, ctx) => {
    if (!cut.versions) return;
    if (!cut.language)
      ctx.addIssue({ code: "custom", path: ["language"], message: "is required beside versions: the main version's language" });
    const tags = [cut.language, ...cut.versions.map((version) => version.language)];
    if (new Set(tags).size !== tags.length) ctx.addIssue({ code: "custom", path: ["versions"], message: "names a language twice" });
  });

export const schemas = {
  project: projectSchema,
  character: characterSchema,
  location: locationSchema,
  object: objectSchema,
  scene: sceneSchema,
  shot: shotSchema,
  sidecar: sidecarSchema,
  cut: cutSchema,
} as const;

export type ProjectFile = z.infer<typeof projectSchema>;
export type CutFile = z.infer<typeof cutSchema>;

/**
 * review-notes.json: notes on the films in exports/, each pinned to a time in
 * one film. `item` is the cut item playing there as that film was rendered and
 * the second of its file, so the note still finds its shot in a changed cut.
 * `done` says the change was made, `accepted` that the user agreed it is right;
 * `accepted_on` names the other films that showed it then, where it stays;
 * each time a note is sent back, the reply it had moves into `follow_ups`.
 */
export const reviewNotesSchema = z.object({
  notes: z
    .array(
      z
        .object({
          id: z.string().min(1),
          export: z.string().min(1),
          at_s: z.number().min(0),
          text: z.string().min(1),
          created_at: z.string(),
          done: z.boolean().default(false),
          done_at: z.string().optional(),
          accepted: z.boolean().default(false),
          accepted_on: z.array(z.string().min(1)).optional(),
          reply: z.string().optional(),
          follow_ups: z.array(z.object({ text: z.string().min(1), at: z.string(), reply: z.string().optional() })).optional(),
          item: z
            .object({ item_id: z.string().min(1), path: z.string().nullable(), source_s: z.number(), approximate: z.boolean().optional() })
            .optional(),
        })
        .passthrough(),
    )
    .default([]),
});
export type ReviewNote = z.infer<typeof reviewNotesSchema>["notes"][number];
export type CutCue = z.infer<typeof cueSchema>;
export type CutItem = z.infer<typeof cutItemSchema>;
export type CutLayerClip = z.infer<typeof layerClipSchema>;
export type CutMix = z.infer<typeof mixSchema>;
export type CutGrade = z.infer<typeof gradeSchema>;
export type CutCamera = z.infer<typeof cameraSchema>;
export type SubtitleStyle = z.infer<typeof subtitleStyleSchema>;
export type CutSubtitles = z.infer<typeof subtitlesSchema>;
export { subtitleStyleSchema };
export type CharacterFile = z.infer<typeof characterSchema>;
export type LocationFile = z.infer<typeof locationSchema>;
export type ObjectFile = z.infer<typeof objectSchema>;
export type SceneFile = z.infer<typeof sceneSchema>;
export type ShotFile = z.infer<typeof shotSchema>;
export type SidecarFile = z.infer<typeof sidecarSchema>;

export function projectJsonSchemas(): Record<keyof typeof schemas, z.core.JSONSchema.JSONSchema> {
  return Object.fromEntries(
    Object.entries(schemas).map(([name, schema]) => [name, z.toJSONSchema(schema, { target: "draft-2020-12" })]),
  ) as unknown as Record<keyof typeof schemas, z.core.JSONSchema.JSONSchema>;
}

export async function regenerateProjectSchemas(projectRoot: string): Promise<void> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const path = (await import("node:path")).default;
  const schemaDir = path.join(projectRoot, ".valryn", "schema");
  await mkdir(schemaDir, { recursive: true });
  const all = projectJsonSchemas();
  for (const [name, jsonSchema] of Object.entries(all)) {
    const filePath = path.join(schemaDir, `${name}.json`);
    await writeFile(filePath, JSON.stringify(jsonSchema, null, 2) + "\n", "utf8");
  }
}

/** The tracks over the picture with their clips, in drawing order. */
export function layerTracks(cut: Pick<CutFile, "layers">): Array<[LayerTrack, CutLayerClip[]]> {
  return LAYER_TRACKS.map((track) => [track, cut.layers[track]]);
}
