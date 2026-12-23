import stylesData from "@/config/styles.json";
import type { ShotWithMeta, ShotMode, ShotIntent } from "../project/shots";
import type { Project } from "../db/accessors/projects";
import type { AssetImage } from "../project/assets";
import { normalizeDialogueLanguage } from "./dialogue-language";

/**
 * H3 prompt composer.
 *
 * Two official formats (MiniMax's h3-prompt-writing guides, base-en and ref-en):
 *   base      — T2VA / I2VA / FL2VA / L2VA
 *               a picture-alignment instruction (every mode but T2VA), then
 *               integrated_multimodal_description · overall_soundscape · non_diegetic_music,
 *               each written `name: text` on one line
 *   reference — Ref2VA
 *               subject_definitions · summary · retention_analysis ·
 *               detailed_description · overall_soundscape · non_diegetic_music,
 *               each written as a `name:` line above its text
 *
 * Section names and the wording around the user's own text are English
 * whatever the project's language; only dialogue inside <d> and the notes the
 * user wrote keep theirs. A take is one continuous shot, so every draft has
 * one `[Shot 1]` and no cut.
 *
 * The single rule that shapes this whole file: **the UI inherits, the emitter
 * expands.** H3 carries nothing between clips, so every prompt restates the
 * full subject definition, the full soundscape and the full music direction.
 * That mechanical restatement is the composer's entire job.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PromptFormat = "base" | "reference";
export type LabelKind = "subject" | "picture" | "video" | "audio";

/** The task types a drafted `summary` opens with, from ref-en's closed set. */
export const TASK_TYPES = ["reference generation", "audio reference"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export interface ResolvedAsset {
  id: string;
  name: string;
  kind: "character" | "location" | "object";
  appearance_notes: string | null;
  performance_notes: string | null;
  is_voice_only: boolean;
  /** The asset's stills that this shot uses. */
  images: AssetImage[];
}

/** A label as it will appear in the prompt, resolved to its backing row. */
export interface ResolvedLabel {
  label_kind: LabelKind;
  label_index: number;
  /** "<Subject 1>", "<Picture 2>" — exactly as written in the prompt. */
  label: string;
  ref_kind: "image" | "video" | "audio";
  /** asset_images.id | generations.id | assets.id (voice) */
  ref_id: string;
  asset_id: string | null;
  asset_name: string;
  role: string;
  /** Filename handed to the graph builder, in label order. */
  file_path?: string;
}

export interface SpeakerAssignment {
  /** "S1", "S2" — stable within this prompt. */
  id: string;
  asset_id: string | null;
  name: string;
  subject_label: string | null;
}

export interface PromptDraft {
  format: PromptFormat;
  mode: ShotMode;
  /** The task types of a reference draft's summary, joined with " + "; empty in the base format. */
  task_prefix: string;
  sections: Record<string, string>;
  /** Initial draft text; explicit user text takes precedence. */
  text: string;
  ref_labels: ResolvedLabel[];
  speakers: SpeakerAssignment[];
}

export interface AttachedMediaRef {
  id?: string;
  kind: "image" | "video" | "audio";
  file_path: string;
  label?: string | null;
}

export interface PromptDraftInput {
  shot: ShotWithMeta;
  project: Project;
  /** Attached assets resolved with notes and images, in slot order. */
  assets: ResolvedAsset[];
  /** Arbitrary media attachments (images, videos, audios) */
  mediaReferences?: AttachedMediaRef[];
  /** Scene-level ambience the shot inherits in the UI (expanded here). */
  sceneAmbience?: string | null;
  /** Frame anchors for I2VA/FL2VA/L2VA. */
  frameAnchors?: { start?: AssetImage | null; end?: AssetImage | null };
  /** The take's real length in seconds, which the alignment instruction states for a closing frame. Defaults to the shot's. */
  duration_s?: number;
  stylePresetId?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** "00:03.500" — the only timestamp form H3 accepts. */
export function formatTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const mm = Math.floor(clamped / 60);
  const rest = clamped - mm * 60;
  return `${String(mm).padStart(2, "0")}:${rest.toFixed(3).padStart(6, "0")}`;
}

function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?。！？]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function joinSentences(parts: Array<string | null | undefined>): string {
  return parts
    .map((p) => (p ? sentence(p) : ""))
    .filter(Boolean)
    .join(" ");
}

/** "A, B and C" */
function listPhrase(items: string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function getStylePreset(id: string | undefined | null) {
  const presets = (stylesData as any).presets as Array<any>;
  if (id === "16mm-doc") id = "documentary";
  if (id === "illustrated") id = "3d-animation";
  return presets.find((p) => p.id === id) || presets[0];
}

/**
 * Exclusions are prose, not a negative field. "No X" statements are effective
 * and recommended; they are folded into the description, never sent separately.
 */
function exclusionProse(styleAvoid: string | undefined, shotAvoid: string | undefined): string {
  const parts = [styleAvoid, shotAvoid].map((p) => (p || "").trim()).filter(Boolean);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Label allocation
// ---------------------------------------------------------------------------

class LabelAllocator {
  /** Independent counters per category — H3 numbers each kind separately. */
  private counters: Record<LabelKind, number> = { subject: 0, picture: 0, video: 0, audio: 0 };
  public labels: ResolvedLabel[] = [];

  next(kind: LabelKind): { index: number; label: string } {
    const index = ++this.counters[kind];
    const name = kind.charAt(0).toUpperCase() + kind.slice(1);
    return { index, label: `<${name} ${index}>` };
  }

  record(entry: ResolvedLabel) {
    this.labels.push(entry);
  }

  get images(): ResolvedLabel[] {
    return this.labels.filter((l) => l.label_kind === "picture");
  }
}

// ---------------------------------------------------------------------------
// Speakers
// ---------------------------------------------------------------------------

/**
 * Speaker IDs are assigned sequentially over actual vocal events. A character
 * who does not vocalise in this shot never receives one.
 */
function assignSpeakers(intent: ShotIntent, subjectLabelByAsset: Map<string, string>, assets: ResolvedAsset[]): SpeakerAssignment[] {
  const speakers: SpeakerAssignment[] = [];
  const seen = new Map<string, SpeakerAssignment>();

  for (const line of intent.dialogue || []) {
    const key = (line.speaker || "").trim().toLowerCase();
    if (!key || seen.has(key)) continue;

    const asset = assets.find((a) => a.name.trim().toLowerCase() === key);
    const assignment: SpeakerAssignment = {
      id: `S${speakers.length + 1}`,
      asset_id: asset?.id || null,
      name: asset?.name || (line.speaker || "").trim(),
      subject_label: asset ? subjectLabelByAsset.get(asset.id) || null : null,
    };
    seen.set(key, assignment);
    speakers.push(assignment);
  }

  return speakers;
}

function speakerTag(speaker: SpeakerAssignment, format: PromptFormat): string {
  // In ref mode a speaker is addressed through their subject label.
  if (format === "reference" && speaker.subject_label) {
    return `${speaker.subject_label} (${speaker.id})`;
  }
  return `${speaker.name} (${speaker.id})`;
}

function dialogueBlock(
  intent: ShotIntent,
  speakers: SpeakerAssignment[],
  format: PromptFormat,
  assets: ResolvedAsset[] = [],
): { prose: string } {
  const lines: string[] = [];

  for (const line of intent.dialogue || []) {
    const key = (line.speaker || "").trim().toLowerCase();
    const speaker = speakers.find((s) => s.name.trim().toLowerCase() === key);
    if (!speaker) continue;

    const language = normalizeDialogueLanguage(line.language, line.text);
    // Dialogue is verbatim and never translated.
    const spoken = `<d>[${language}] ${line.text.trim()}</d>`;

    // A voice-only asset (a narrator) is never on screen, so its lines are
    // voiceover whether or not the line was flagged. Written as "says", the
    // video model animates whoever is in frame mouthing the narration. The
    // guides' exact phrase, with the closed-lips statement after each line.
    const voiceOnly = assets.some((a) => a.id === speaker.asset_id && a.is_voice_only);
    if ((line as any).voiceover || voiceOnly) {
      lines.push(
        `${speakerTag(speaker, format)} says in an off-screen voiceover: ${spoken} while everyone on screen keeps their lips completely closed.`,
      );
    } else {
      lines.push(`${speakerTag(speaker, format)} says: ${spoken}`);
    }
  }

  return { prose: lines.join(" ") };
}

// ---------------------------------------------------------------------------
// Audio sections — restated in full on every clip, never inherited
// ---------------------------------------------------------------------------

function buildSoundscape(input: PromptDraftInput): string {
  const { shot, sceneAmbience } = input;
  const intent = shot.intent;

  const parts: string[] = [];
  // Inherited in the UI, expanded here — H3 has no memory of the previous clip.
  const ambience = (intent.soundscape || "").trim() || (sceneAmbience || "").trim();
  if (ambience) parts.push(ambience);

  for (const ev of intent.audio_events || []) {
    parts.push(`At ${formatTimestamp(ev.at_s)}, ${ev.event.trim()}`);
  }

  return joinSentences(parts.slice(0, 3));
}

/*
  H3's writing guides make non_diegetic_music a required section and use the
  literal `N/A` when there is no audience-only score; the section stays in
  English whatever the dialogue language. Leaving the section out is outside
  what the model was trained on, and it tends to fill the gap with a score.
  A film needs one continuous bed, so a per-clip score is scored in post.
*/
export const NO_SCORE = "N/A";

function buildMusic(input: PromptDraftInput): string {
  const { project, shot } = input;
  if (project.audio_music !== "native") return NO_SCORE;
  const music = (shot.intent.music || "").trim();
  return music ? joinSentences([music].slice(0, 3)) : NO_SCORE;
}

// ---------------------------------------------------------------------------
// Shot blocks
// ---------------------------------------------------------------------------

interface Beat {
  at_s?: number;
  description: string;
}

function getBeats(intent: ShotIntent): Beat[] {
  const beats = (intent as any).beats as Beat[] | undefined;
  if (Array.isArray(beats) && beats.length > 0) return beats;
  return [{ description: intent.action || "" }];
}

/**
 * Camera motion is prose inside the shot, in the guides' order: the motion,
 * then `with small/large amplitude`, then `at slow/fast speed`, then where it
 * goes. Each entry is the motion and its direction, so the qualifiers sit
 * between them.
 */
const CAMERA_MOVES: Record<string, [string, string]> = {
  static: ["The camera holds a static shot", ""],
  follow: ["The camera follows the moving subject in a tracking shot", ""],
  "push in": ["The camera pushes in", "toward the subject"],
  "slow push in": ["The camera pushes in", "toward the subject"],
  "pull out": ["The camera pulls out", "away from the subject"],
  pan: ["The camera pans", "across the scene"],
  "pan left": ["The camera pans left", ""],
  "pan right": ["The camera pans right", ""],
  "tilt up": ["The camera tilts up", ""],
  "tilt down": ["The camera tilts down", ""],
  "tracking shot": ["The camera holds a tracking shot", "alongside the subject"],
  handheld: ["The camera shakes slightly", "as if handheld"],
};

function cameraProse(intent: ShotIntent): string {
  const cam = intent.camera;
  if (!cam || !cam.motion) return "";

  const [move, toward] = CAMERA_MOVES[cam.motion] || [cam.motion, ""];
  if (cam.motion === "static") return move;

  const speed = cam.speed && cam.speed !== "Auto" ? cam.speed : cam.motion === "slow push in" ? "slow" : "";
  return [
    move,
    cam.amplitude && cam.amplitude !== "Auto" ? `with ${cam.amplitude} amplitude` : "",
    speed ? `at ${speed} speed` : "",
    toward,
  ]
    .filter(Boolean)
    .join(" ");
}

function shotSizeProse(intent: ShotIntent): string {
  if (!intent.shot_size) return "";
  const map: Record<string, string> = {
    "close-up": "A close-up",
    medium: "A medium shot",
    "medium-wide": "A medium-wide shot",
    wide: "A wide shot",
    "over-the-shoulder": "An over-the-shoulder shot",
    "full-body": "A full-body shot",
    "full body": "A full-body shot",
  };
  return map[intent.shot_size] || "";
}

/**
 * The one shot of the take: `[Shot 1]`, what opens it, then each later beat at
 * its time inside the same shot, and where the shot ends. A beat is a moment,
 * not a cut, so it never opens a `[Shot 2]`.
 */
function buildShotBlock(input: PromptDraftInput, parts: { style: string; opening: string; ending: string }): string {
  const { shot } = input;
  const beats = getBeats(shot.intent);

  const body = joinSentences([
    parts.style,
    parts.opening,
    shotSizeProse(shot.intent),
    ...beats.map((beat, idx) => (idx === 0 ? beat.description : `At ${formatTimestamp(beat.at_s ?? 0)}, ${beat.description}`)),
    cameraProse(shot.intent),
    parts.ending,
  ]);

  return `[Shot 1] ${body}`.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Reference format
// ---------------------------------------------------------------------------

function performanceForShot(notes: string | null, hasDialogue: boolean): string | null {
  if (!notes || hasDialogue) return notes;
  // Drop only clauses that invite invented speech in a silent shot.
  const speechCue =
    /\b(speak|speaks|speaking|say|says|saying|talk|talks|talking|shout|shouts|shouting|mutter|mutters|muttering|whisper|whispers|whispering|curse|curses|cursing)\b|说话|说着|骂|低语|耳语|嘟囔|喊|吼/iu;
  const kept = notes
    .split(/[;；。.!]/u)
    .map((part) => part.trim())
    .filter((part) => part && !speechCue.test(part));
  return kept.join("; ") || null;
}

function buildSubjectDefinitions(
  assets: ResolvedAsset[],
  alloc: LabelAllocator,
  subjectLabelByAsset: Map<string, string>,
  chinese: boolean,
  hasDialogue: boolean,
): { definitions: string[]; retention: string[] } {
  const definitions: string[] = [];
  const retention: string[] = [];

  for (const asset of assets) {
    if (asset.is_voice_only) continue;
    if (asset.images.length === 0) {
      continue;
    }

    const subject = alloc.next("subject");
    subjectLabelByAsset.set(asset.id, subject.label);

    // Every image this subject owns gets a picture label, cited *inside* the
    // definition. A character-defining image is never a standalone <Picture N>.
    const cited = asset.images.map((img) => {
      const picture = alloc.next("picture");
      alloc.record({
        label_kind: "picture",
        label_index: picture.index,
        label: picture.label,
        ref_kind: "image",
        ref_id: img.id,
        asset_id: asset.id,
        asset_name: asset.name,
        role: img.role,
        file_path: img.file_path,
      });
      return { picture, img };
    });

    alloc.record({
      label_kind: "subject",
      label_index: subject.index,
      label: subject.label,
      ref_kind: "image",
      ref_id: asset.id,
      asset_id: asset.id,
      asset_name: asset.name,
      role: asset.kind,
    });

    const details = [asset.appearance_notes, performanceForShot(asset.performance_notes, hasDialogue)]
      .filter(Boolean)
      .filter((value) => chinese === /[\u3400-\u9fff]/.test(String(value)))
      .join("; ");
    // A neutral role, never the asset's name: the video model reads a cast label such as 老虎-七岁 aloud, even in a silent take.
    const role = SUBJECT_ROLES[asset.kind];
    definitions.push(
      `${subject.label} is ${role} in ${listPhrase(cited.map((entry) => entry.picture.label))}${details ? `: ${details}` : ""}.`,
    );
    retention.push(`${subject.label} (appears in [Shot 1]): fully_preserved - ${SUBJECT_RETENTION[asset.kind]}`);
  }

  return { definitions, retention };
}

/** What a subject definition calls each kind of asset in place of its name. */
const SUBJECT_ROLES: Record<ResolvedAsset["kind"], string> = {
  character: "the character",
  location: "the location",
  object: "the object",
};

/** What a take keeps of each kind of subject, as its retention line says it. */
const SUBJECT_RETENTION: Record<ResolvedAsset["kind"], string> = {
  character: "the character's identity, face, hair and wardrobe are retained.",
  location: "the location's layout, materials and light are retained.",
  object: "the object's shape, material and markings are retained.",
};

/** How each style preset is named at the head of a shot, in the guides' style words. */
const STYLE_WORDS: Record<string, string> = {
  cinematic: "live-action, cinematic",
  "3d-animation": "3D CG animation",
  corporate: "live-action, commercial",
  documentary: "live-action, documentary",
  anime: "2D-animated, anime",
  "social-media": "live-action, social-media short",
};

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function emitPromptDraft(input: PromptDraftInput): PromptDraft {
  const { shot, project } = input;
  const intent: ShotIntent = shot.intent || { action: "" };
  const style = getStylePreset(input.stylePresetId || project.style_preset);
  const primaryLanguageSample = [
    intent.action,
    intent.soundscape,
    intent.music,
    ...(intent.dialogue || []).flatMap((line) => [line.speaker, line.text]),
  ]
    .filter(Boolean)
    .join(" ");
  const fallbackLanguageSample = [...input.assets.flatMap((asset) => [asset.name, asset.appearance_notes, asset.performance_notes])]
    .filter(Boolean)
    .join(" ");
  const languageSample = primaryLanguageSample || fallbackLanguageSample;
  const chinese = (languageSample.match(/[\u3400-\u9fff]/g)?.length || 0) > (languageSample.match(/[A-Za-z]/g)?.length || 0);
  const format: PromptFormat = shot.mode === "Ref2VA" ? "reference" : "base";

  const alloc = new LabelAllocator();
  const subjectLabelByAsset = new Map<string, string>();

  // Ref mode and frame anchors are mutually exclusive — the reference
  // checkpoint has no storyboard inputs.
  const anchors = format === "reference" ? {} : input.frameAnchors || {};
  const framePicture = (anchor: AssetImage, role: "frame_start" | "frame_end") => {
    const picture = alloc.next("picture");
    alloc.record({
      label_kind: "picture",
      label_index: picture.index,
      label: picture.label,
      ref_kind: "image",
      ref_id: anchor.id,
      asset_id: anchor.asset_id,
      asset_name: role === "frame_start" ? "Opening frame" : "Closing frame",
      role,
      file_path: anchor.file_path,
    });
    return picture;
  };
  const startPicture = anchors.start ? framePicture(anchors.start, "frame_start") : null;
  const endPicture = anchors.end ? framePicture(anchors.end, "frame_end") : null;

  /*
    The guides' picture-alignment instruction, word for word, and the sentences
    that open and close the shot on those pictures. Which one is written
    follows the frames actually supplied, never the mode's name. The guides
    write a first-and-last pair without angle brackets and a single frame with
    them; the end time is the take's length to two decimals.
  */
  const endMark = (input.duration_s ?? shot.duration_s).toFixed(2);
  let alignment = "";
  let opening = "";
  let ending = "";
  if (startPicture && endPicture) {
    alignment = `How the reference pictures align with the target video — Picture ${startPicture.index} (from Shot 1) aligns with the 0.00-second mark of the target video; Picture ${endPicture.index} (from Shot 1) aligns with the ${endMark}-second mark of the target video.`;
    opening = `The shot begins in the position and framing established by Picture ${startPicture.index}`;
    ending = `The shot settles into the pose, spacing and composition established by Picture ${endPicture.index} at its end`;
  } else if (startPicture) {
    alignment = `For the target video, at 0.00 seconds into the target video, ${startPicture.label} (from [Shot 1]) is fully referenced.`;
    opening = `The shot opens on ${startPicture.label}, keeping its subjects, wardrobe, composition and set`;
  } else if (endPicture) {
    alignment = `How the reference pictures align with the target video — ${endPicture.label} (from [Shot 1]) aligns with the ${endMark}-second mark of the target video.`;
    ending = `The shot converges on the exact composition, light and positions established by ${endPicture.label} at its end`;
  }

  // Subject definitions (ref format only) allocate the picture labels.
  const definitions: string[] = [];
  const retention: string[] = [];
  if (format === "reference") {
    const built = buildSubjectDefinitions(input.assets, alloc, subjectLabelByAsset, chinese, Boolean(intent.dialogue?.length));
    definitions.push(...built.definitions);
    retention.push(...built.retention);
  }
  const subjectLabels = alloc.labels.filter((l) => l.label_kind === "subject").map((l) => l.label);

  /*
    Standalone media references, and only under Ref2VA.

    `MiniMaxH3ImageToVideo` has exactly two image inputs and no reference slots
    at all, so under the Images generator there is nowhere for an attached
    picture, clip or voice to be wired. Allocating a label for one anyway put
    `<Picture 3>` into a prompt whose graph loads two anchors and nothing else —
    the mirror image of the uncited-reference bug, and worse, because the label
    reads as a promise the graph cannot keep. Only allocate references the
    selected graph can actually consume.

    Each gets its own definition and retention line: the draft knows a file's
    kind, not what the user means it for, so the lines say only that much.
  */
  for (const med of format === "reference" ? input.mediaReferences || [] : []) {
    const alreadyAllocated = alloc.labels.some((l) => l.file_path === med.file_path);
    if (alreadyAllocated) continue;

    if (med.kind === "image") {
      const picture = alloc.next("picture");
      alloc.record({
        label_kind: "picture",
        label_index: picture.index,
        label: picture.label,
        ref_kind: "image",
        ref_id: med.id || med.file_path,
        asset_id: null,
        asset_name: med.label || "Reference Image",
        role: "view",
        file_path: med.file_path,
      });
      definitions.push(`${picture.label} is a reference image for the setting of [Shot 1].`);
      retention.push(`${picture.label} ([Shot 1] setting): partially_preserved - its setting and light guide the shot.`);
    } else if (med.kind === "video") {
      const video = alloc.next("video");
      alloc.record({
        label_kind: "video",
        label_index: video.index,
        label: video.label,
        ref_kind: "video",
        ref_id: med.id || med.file_path,
        asset_id: null,
        asset_name: med.label || "Motion Reference",
        role: "motion",
        file_path: med.file_path,
      });
      definitions.push(`${video.label} is a reference video for motion and camera movement.`);
      retention.push(`${video.label} (motion and camera movement): weak_reference - only its motion and pacing are followed.`);
    } else if (med.kind === "audio") {
      const audio = alloc.next("audio");
      alloc.record({
        label_kind: "audio",
        label_index: audio.index,
        label: audio.label,
        ref_kind: "audio",
        ref_id: med.id || med.file_path,
        asset_id: null,
        asset_name: med.label || "Audio Reference",
        role: "voice",
        file_path: med.file_path,
      });
      definitions.push(`${audio.label} is an audio reference.`);
      retention.push(`${audio.label}: reference - its sound is referenced without copying the original signal.`);
    }
  }

  const speakers = assignSpeakers(intent, subjectLabelByAsset, input.assets);
  const dialogue = dialogueBlock(intent, speakers, format, input.assets);
  const speech = dialogue.prose || "No one speaks; mouths stay closed.";

  const styleWords = STYLE_WORDS[style.id] || String(style.name).toLowerCase();
  const exclusions = exclusionProse(undefined, intent.avoid);

  const standalonePics = alloc.labels.filter((l) => l.label_kind === "picture" && l.asset_id === null);
  const videoRefs = alloc.labels.filter((l) => l.label_kind === "video");
  const standaloneAudio = alloc.labels.filter((l) => l.label_kind === "audio" && l.asset_id === null);
  const imageProse = standalonePics.length > 0 ? `Environment reference: ${listPhrase(standalonePics.map((p) => p.label))}.` : "";
  const motionProse = videoRefs.length > 0 ? `Motion reference: ${listPhrase(videoRefs.map((v) => v.label))}.` : "";
  const audioProse = standaloneAudio.length > 0 ? `Audio reference: ${listPhrase(standaloneAudio.map((a) => a.label))}.` : "";

  const soundscape = buildSoundscape(input);
  const music = buildMusic(input);

  let sections: Record<string, string>;
  let taskPrefix = "";
  let text: string;

  if (format === "reference") {
    const tasks: TaskType[] = ["reference generation"];
    if (standaloneAudio.length > 0) tasks.push("audio reference");
    taskPrefix = tasks.join(" + ");

    const uses = [
      standalonePics.length > 0 ? `${listPhrase(standalonePics.map((p) => p.label))} for its setting` : "",
      videoRefs.length > 0 ? `${listPhrase(videoRefs.map((v) => v.label))} for its motion` : "",
      standaloneAudio.length > 0 ? `${listPhrase(standaloneAudio.map((a) => a.label))} for its sound` : "",
    ].filter(Boolean);
    const summary = joinSentences([
      `[${taskPrefix}] The target video is one continuous shot${subjectLabels.length > 0 ? ` of ${listPhrase(subjectLabels)}` : ""}`,
      uses.length > 0 ? `It references ${listPhrase(uses)}` : "",
    ]);

    // The style opens the description on its own line, before [Shot 1].
    const shotBlock = buildShotBlock(input, { style: "", opening: "", ending: "" });
    sections = {
      subject_definitions: definitions.join("\n"),
      summary,
      retention_analysis: retention.join("\n"),
      detailed_description: `The target video is in a ${styleWords} style.\n${joinSentences([shotBlock, imageProse, motionProse, speech, exclusions])}`,
      ...(soundscape || audioProse ? { overall_soundscape: joinSentences([soundscape, audioProse]) } : {}),
      non_diegetic_music: music,
    };

    text = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"]
      .filter((key) => sections[key])
      .map((key) => `${key}:\n${sections[key]}`)
      .join("\n\n");
  } else {
    // In base mode, characters have no labels, so their identity must be
    // spelled out in prose or it is lost entirely.
    const inlineIdentity = input.assets
      .filter((a) => !a.is_voice_only)
      .map((a) => joinSentences([a.name, a.appearance_notes, performanceForShot(a.performance_notes, Boolean(intent.dialogue?.length))]))
      .join(" ");

    // The style opens [Shot 1] itself.
    const shotBlock = buildShotBlock(input, { style: styleWords.charAt(0).toUpperCase() + styleWords.slice(1), opening, ending });
    sections = {
      ...(alignment ? { image_alignment: alignment } : {}),
      integrated_multimodal_description: joinSentences([shotBlock, inlineIdentity, speech, exclusions]),
      ...(soundscape ? { overall_soundscape: soundscape } : {}),
      non_diegetic_music: music,
    };

    // The instruction is the first line, bare; each field follows as `name: text`.
    text = [
      alignment,
      ...["integrated_multimodal_description", "overall_soundscape", "non_diegetic_music"]
        .filter((key) => sections[key])
        .map((key) => `${key}: ${sections[key]}`),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return {
    format,
    mode: shot.mode,
    task_prefix: taskPrefix,
    sections,
    text,
    ref_labels: alloc.labels,
    speakers,
  };
}
