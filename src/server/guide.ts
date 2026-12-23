import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { MAX_DURATION_S, MIN_DURATION_S } from "../media/dims";
import { REF2VA_MAX_AUDIO, REF2VA_MAX_FILES, REF2VA_MAX_IMAGES, REF2VA_MAX_VIDEOS } from "./comfy/graphs/h3_ref2va";
import { CONCURRENCY_DEFAULTS, MACHINE_LANE_SLOTS } from "../providers/concurrency-limits";
import { FAL_H3_REFERENCE_VIDEO_FIXTURE, FAL_MUSIC_FIXTURE } from "../providers/fixtures";
import { WAIT_MAX_SECONDS } from "./ops/lib/jobs";
import { NARRATION_CLEARANCE_S } from "./project-fs/cut";
import { CUT_CROSS_S, CUT_SNAP_S, LATIN_LINE_WIDTH, SHORTEST_SUBTITLE_S } from "./project-fs/subtitle-lines";
import { BEAT_TOLERANCE_S } from "./project-fs/sync";
import { GUIDE_SPEECH_ROOM_S } from "./queue/intake";
import {
  BUS_TARGETS_LUFS,
  DEFAULT_DELIVERY,
  DELIVERY_TARGETS,
  DUCK,
  estimatedDuckDb,
  LEVEL_MAX_BOOST_DB,
  SPEECH_WITHIN_LU,
  TRUE_PEAK_CEILING_DBTP,
} from "./media/loudness";
import { FILM_FPS } from "./project-fs/film-fps";
import { SHARE_PRESETS } from "./project-fs/fit-size";
import { gsapScripts, LIBRARIES, motionFonts } from "./motion/runtime";
import { REVIEW_CAPS, REVIEW_MAX_ATTEMPTS, REVIEW_PASS, REVIEW_WEIGHTS } from "../media/review";
import { FACE_SIZE_AT, LOW_LIKENESS, SMALL_FACE_PX } from "./media/faces";

/*
  The film guide ships with the install in `guide/`, so it always matches the
  ops. `GET /api/guide` serves `instructions.md` with the topic list, and
  `?topic=` each topic. Projects keep only a stub skill pointing here, so a
  guide change reaches every project without copying files into it.
*/
export const GUIDE_TOPICS = {
  workflow: "Working order from script to assembly, and what to read when.",
  format: "Project folder layout and every JSON field.",
  "shot-design": "Look bible, scene treatments, shots, storyboard prompts, review checklists, and scoring.",
  prompting: "Writing storyboard and take prompts for the models Valryn uses.",
  ops: "Every op's options, and the cost rules.",
  editing:
    "Editing the cut: the base rule, picture, sound levels and clean voices, grade, subtitles, cutouts, review and the final upscale.",
  motion: "Motion graphics with HyperFrames: titles, lower thirds and overlays, from the catalog or written by hand.",
  qa: "Reviewing a film read-only before the user watches it: qa_bundle, what to watch and listen for, severity, fix classes and the report.",
  archive:
    "Real media from outside: archive and stock photos, reference images from a web search, web video clips (YouTube, keynotes, interviews) and recordings; what may be used on screen or as a reference, filing it with its source (import_media, import_clip), moving a photo (photo-move), and credits (list_credits).",
} as const;

export type GuideTopic = keyof typeof GUIDE_TOPICS;
export const GUIDE_TOPIC_NAMES = Object.keys(GUIDE_TOPICS) as [GuideTopic, ...GuideTopic[]];

/*
  Limits the guide states are filled from their canonical source, so the text
  never restates a value that can drift. A placeholder with no value is an
  error rather than text an agent would read literally.
*/
const percent = (share: number) => `${Math.round(share * 100)}%`;

function guideValues(): Record<string, string> {
  return {
    MIN_TAKE_S: String(MIN_DURATION_S),
    MAX_TAKE_S: String(MAX_DURATION_S),
    FILM_FPS: String(FILM_FPS),
    REF_MAX_VIDEOS: String(REF2VA_MAX_VIDEOS),
    REF_MAX_IMAGES: String(REF2VA_MAX_IMAGES),
    REF_MAX_AUDIO: String(REF2VA_MAX_AUDIO),
    REF_MAX_FILES: String(REF2VA_MAX_FILES),
    TRANSCRIBE_SLOTS: String(MACHINE_LANE_SLOTS.transcribe),
    MOTION_SLOTS: String(MACHINE_LANE_SLOTS.motion),
    FACES_SLOTS: String(MACHINE_LANE_SLOTS.faces),
    FAL_CONCURRENCY_DEFAULT: String(CONCURRENCY_DEFAULTS.fal),
    MODAL_CONCURRENCY_DEFAULT: String(CONCURRENCY_DEFAULTS.modal),
    RUNNINGHUB_CONCURRENCY_DEFAULT: String(CONCURRENCY_DEFAULTS.runninghub),
    FAL_LYRIA_USD: Number(FAL_MUSIC_FIXTURE.pricing.rates.perGeneration).toFixed(2),
    FAL_MIN_TAKE_S: String(FAL_H3_REFERENCE_VIDEO_FIXTURE.supportedParams.durationRangeS![0]),
    WAIT_MAX_S: String(WAIT_MAX_SECONDS),
    NARRATION_CLEARANCE_S: String(NARRATION_CLEARANCE_S),
    SUBTITLE_SNAP_S: String(CUT_SNAP_S),
    SUBTITLE_CROSS_S: String(CUT_CROSS_S),
    SHORTEST_SUBTITLE_S: SHORTEST_SUBTITLE_S.toFixed(2),
    LATIN_LINE_LETTERS: String(LATIN_LINE_WIDTH * 2),
    BEAT_TOLERANCE_S: String(BEAT_TOLERANCE_S),
    SPEECH_ROOM_S: String(GUIDE_SPEECH_ROOM_S),
    BUS_TARGETS: Object.entries(BUS_TARGETS_LUFS)
      .map(([bus, lufs]) => `${bus} ${lufs} LUFS`)
      .join(", "),
    MUSIC_UNDER_VOICE_LU: String(BUS_TARGETS_LUFS.dialogue - BUS_TARGETS_LUFS.music),
    DUCK_DB: String(estimatedDuckDb()),
    DUCK_TIMES: `${DUCK.attack_ms} ms attack, ${DUCK.release_ms} ms release`,
    SPEECH_MAX_BOOST_DB: String(LEVEL_MAX_BOOST_DB.dialogue),
    SPEECH_WITHIN_LU: String(SPEECH_WITHIN_LU),
    DELIVERY_TARGETS: Object.values(DELIVERY_TARGETS)
      .map((entry) => `${entry.label} ${entry.lufs} LUFS`)
      .join(", "),
    DEFAULT_DELIVERY: `${DELIVERY_TARGETS[DEFAULT_DELIVERY].label} ${DELIVERY_TARGETS[DEFAULT_DELIVERY].lufs} LUFS`,
    SHARE_PRESETS: Object.entries(SHARE_PRESETS)
      .map(([name, mb]) => `${name} ${mb} MB`)
      .join(", "),
    TRUE_PEAK_CEILING_DBTP: String(TRUE_PEAK_CEILING_DBTP),
    REVIEW_PASS: String(REVIEW_PASS),
    REVIEW_MAX_ATTEMPTS: String(REVIEW_MAX_ATTEMPTS),
    REVIEW_WEIGHTS: `a take ${percent(REVIEW_WEIGHTS.video.faithfulness)} faithfulness, ${percent(REVIEW_WEIGHTS.video.look)} look and ${percent(REVIEW_WEIGHTS.video.motion)} motion; a still ${percent(REVIEW_WEIGHTS.image.faithfulness)} faithfulness and ${percent(REVIEW_WEIGHTS.image.look)} look`,
    REVIEW_FIXABLE_CAP: String(REVIEW_CAPS.fixable),
    REVIEW_UNUSABLE_CAP: String(REVIEW_CAPS.unusable),
    SMALL_FACE_PX: String(SMALL_FACE_PX),
    FACE_SIZE_AT: String(FACE_SIZE_AT),
    LOW_LIKENESS: String(Math.round(LOW_LIKENESS * 100)),
    MOTION_FONTS: motionFonts()
      .map((font) => `- \`${font.family}\`: ${font.use} (${font.weights.join(", ")}${font.styles.includes("italic") ? ", italic" : ""})`)
      .join("\n"),
    MOTION_LIBRARIES: LIBRARIES.map(
      (library) => `- ${library.files.map((file) => `\`/_valryn/lib/${library.name}/${file}\``).join(", ")}: ${library.use}`,
    ).join("\n"),
    // Plugins for scrolling, dragging, other renderers or debugging do nothing in a render; they are served but not listed.
    GSAP_PLUGINS: gsapScripts()
      .filter(
        (name) =>
          !/^(gsap|CSSRulePlugin|Draggable|EaselPlugin|GSDevTools|InertiaPlugin|MotionPathHelper|Observer|PixiPlugin|ScrollSmoother|ScrollToPlugin|ScrollTrigger)\.min\.js$/.test(
            name,
          ),
      )
      .map((name) => `\`${name}\``)
      .join(", "),
  };
}

export function fillGuide(text: string): string {
  const values = guideValues();
  return text.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, name: string) => {
    if (!Object.hasOwn(values, name)) throw new Error(`The film guide names an unknown value {{${name}}}.`);
    return values[name];
  });
}

function guideFile(name: string, installRoot = process.cwd()): string {
  return path.join(installRoot, "guide", `${name}.md`);
}

/** The core rules, read before any topic. */
export function guideInstructions(installRoot?: string): string {
  return fillGuide(readFileSync(guideFile("instructions", installRoot), "utf8"));
}

/** One topic's text, or without a topic the instructions followed by the topic index. */
export async function readGuide(topic?: string, installRoot?: string): Promise<string> {
  if (topic === undefined) {
    const index = Object.entries(GUIDE_TOPICS)
      .map(([name, summary]) => `- \`${name}\`: ${summary}`)
      .join("\n");
    return `${guideInstructions(installRoot).trimEnd()}\n\n## Topics\n\n${index}\n`;
  }
  if (!Object.hasOwn(GUIDE_TOPICS, topic)) {
    throw new Error(`Unknown guide topic. Choose one of: ${GUIDE_TOPIC_NAMES.join(", ")}.`);
  }
  return fillGuide(await readFile(guideFile(topic, installRoot), "utf8"));
}
