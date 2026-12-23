import stylesData from "@/config/styles.json";
import { renderingFor } from "./rendering";

/**
 * The prompt for a shot's opening or closing still.
 *
 * A storyboard is a film frame, not a reference sheet: one moment, at the
 * video's frame, with the cast, place, and props taken from their chosen
 * reference stills. The prompt says which reference is which, because the
 * model receives them as an unlabelled list.
 *
 * The closing frame is drawn FROM the opening frame. Its only reference is
 * the shot's Start frame, and the prompt asks for the same shot moments
 * later, so the two stay one continuous camera setup — the pair a
 * frame-to-video model interpolates between. Generating both from text
 * produced two different rooms; adding the cast's sheets as well drew a
 * person twice.
 *
 * This text is what runs. It is shown in review and stored on the storyboard
 * byte-for-byte; an authored override replaces it whole.
 */

/** `reference` is an extra still the agent chose; the draft does not describe it. */
export type StoryboardReferenceRole = "start_frame" | "character" | "location" | "object" | "reference";

export interface StoryboardReference {
  role: StoryboardReferenceRole;
  /** Asset name, verbatim. Unused for the start frame. */
  name?: string;
}

/**
 * How a model is told which input is which.
 *
 * Qwen Image reads `<image1>`..`<image10>` tags in the prompt; the FAL edit
 * endpoint receives references positionally and is told by ordinal.
 */
export type StoryboardReferenceStyle = "tagged" | "ordinal";

export interface PanelPromptInput {
  slot: "start" | "end";
  /** What the frame shows, from the shot's storyboard plan. */
  description: string;
  references: StoryboardReference[];
  referenceStyle: StoryboardReferenceStyle;
  aspectRatio: string;
  shotSize?: string | null;
  /** The shot's camera movement; a closing frame shows where it ends. */
  cameraMotion?: string | null;
  styleId?: string | null;
}

/*
  What each framing means, stated as what is in frame. A bare "Close-up
  framing." at the end of the prompt lost to a location sheet that shows the
  whole room: close shots came back as wide ones. The camera line now leads
  the prompt and says what fills the frame.
*/
const FRAMING_DIRECTIONS: Record<string, string> = {
  wide: "Wide shot: the whole setting is in frame and the people are small within it.",
  "medium-wide": "Medium-wide shot: the people are framed from the knees up, with the setting around them.",
  medium: "Medium shot: the people are framed from the waist up.",
  "close-up":
    "Close-up: the subject fills the frame. A face is framed from the shoulders up, hands or an object fill most of the frame, and little of the setting is visible.",
  "over-the-shoulder":
    "Over-the-shoulder shot: the camera is behind one person's shoulder, which is soft in the foreground, looking at the other person.",
  "full body": "Full-body shot: each person is framed head to toe with a little room around them.",
};

function framingDirection(shotSize: string | null | undefined): string | null {
  if (!shotSize?.trim()) return null;
  const key = shotSize.trim().toLowerCase().replace(/_/g, "-");
  return FRAMING_DIRECTIONS[key] ?? `${capitalise(shotSize.trim())} framing.`;
}

/** How the closing frame's camera differs from the opening frame's. */
function closingCamera(motion: string | null | undefined, label: string): string {
  switch (motion?.trim().toLowerCase()) {
    case "push in":
      return `The camera has pushed in from ${label}: the same camera angle, lens, lighting, and wardrobe, framed noticeably tighter on the subject.`;
    case "pull out":
      return `The camera has pulled back from ${label}: the same camera angle, lens, lighting, and wardrobe, framed noticeably wider, showing more of the setting.`;
    case "pan":
      return `The camera has panned from ${label}: the same position, lens, lighting, and wardrobe, turned to follow the action.`;
    case "follow":
      return `The camera has moved with the subject from ${label}: the same framing, lens, lighting, and wardrobe, keeping the subject in the same place in frame.`;
    default:
      return `Keep the same location, camera position, lens, framing, lighting, and wardrobe as ${label}.`;
  }
}

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

function refName(style: StoryboardReferenceStyle, index: number): string {
  if (style === "tagged") return `<image${index + 1}>`;
  return `the ${ORDINALS[index] ?? `#${index + 1}`} reference image`;
}

function capitalise(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

function stylePrefix(styleId: string | null | undefined): string | null {
  const presets = (stylesData as { presets: Array<{ id: string; prompt_prefix?: string }> }).presets;
  const preset = presets.find((p) => p.id === styleId);
  return preset?.prompt_prefix?.trim() || null;
}

function roleClause(ref: StoryboardReference, label: string): string {
  switch (ref.role) {
    case "character":
      return `${capitalise(label)} is the character ${ref.name}: match the face, age, hair, build, and wardrobe exactly, but draw one person in the scene, not the reference sheet.`;
    case "location":
      return `${capitalise(label)} is the location ${ref.name}: match its architecture, materials, and light sources.`;
    case "object":
      return `${capitalise(label)} is the object ${ref.name}: match its shape, material, and wear.`;
    default:
      return "";
  }
}

export function draftPanelPrompt(input: PanelPromptInput): string {
  const lines: string[] = [];
  const style = stylePrefix(input.styleId);
  const rendering = renderingFor(input.styleId);
  const frame = `${rendering.still}, ${input.aspectRatio} frame.`;

  const startIndex = input.references.findIndex((ref) => ref.role === "start_frame");
  if (input.slot === "end" && startIndex >= 0) {
    const label = refName(input.referenceStyle, startIndex);
    lines.push(
      `${frame} The same shot as ${label}, moments later, in the same location. ${closingCamera(input.cameraMotion, label)} The people are exactly the people in ${label}, each appearing once. Change only what the action below changes.`,
    );
  } else {
    lines.push(style ? `${frame} ${style}` : frame);
    const camera = framingDirection(input.shotSize);
    if (camera) lines.push(camera);
  }

  const legend = input.references
    .map((ref, index) => (ref.role === "start_frame" ? "" : roleClause(ref, refName(input.referenceStyle, index))))
    .filter(Boolean);
  if (legend.length > 0) lines.push(legend.join(" "));

  lines.push(input.description.trim());

  // A closing frame takes its framing from its opening frame and the camera
  // movement; restating a shot size could only contradict it.
  lines.push(
    `${rendering.finish}${rendering.photographic ? ", natural skin texture" : ""}, sharp focus on the subject. No text, captions, watermarks, split panels, borders, or reference-sheet layout.`,
  );
  return lines.join("\n\n");
}
