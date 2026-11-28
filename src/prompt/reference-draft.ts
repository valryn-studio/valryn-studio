/**
 * Provider-independent first-draft reference image prompt generator.
 *
 * Used in:
 * 1. Script import (asset creation in create.ts)
 * 2. CreateBar asset-context default draft
 * 3. Assistant propose_reference_batch
 */

import { renderingFor } from "./rendering";

export type ReferenceAssetKind = "character" | "location" | "object";

export interface DraftReferencePromptAsset {
  kind: ReferenceAssetKind | string;
  name: string;
  description?: string | null;
  appearance?: string | null;
  appearance_notes?: string | null;
  camera_framing?: string | null;
  wardrobe?: string | null;
  materials?: string | null;
  period?: string | null;
  story_facts?: string | null;
  /**
   * What the camera sees, written for the image model: English, visual facts
   * only. When present it replaces the script-language notes, which carry plot
   * context an image model can only misread.
   */
  visual?: string | null;
  /** An infant cannot stand for a turnaround; it gets a lying-down sheet. */
  is_infant?: boolean | null;
}

export interface DraftReferencePromptOptions {
  asset: DraftReferencePromptAsset;
  look?: {
    name?: string;
    description?: string;
    appearance?: string;
    wardrobe?: string;
  } | null;
  framing?: string | null;
  style?: string | null;
  photographicDetail?: boolean;
  /**
   * How many reference images go with the draft, such as a likeness photo.
   * The draft names them as `<image1>`... so the agent keeps the drafted layout
   * instead of writing a sheet of its own to say what the photo is for.
   */
  referenceCount?: number;
  /**
   * Retained for caller compatibility. Reference-template instructions are
   * always English; only asset-specific visual facts may use another language.
   */
  language?: "Chinese" | "English";
}

const NEUTRAL_BACKDROP =
  "Isolated against a plain seamless neutral studio backdrop. No environment, room, furniture, scenery, text, or additional subjects.";

const EVEN_LIGHT = "Even soft frontal studio lighting with a gentle fill, no coloured gels, no hard shadows.";

/*
  Half face, half body. MiniMax H3 shrinks each reference to the take's pixel
  area (`ref_image_size: match`, about 1,000 tokens at 768p), so the sheet's
  area is fixed and only its split matters. Three equal columns with a face
  close-up and a profile stacked in the first left the face about 50 tokens;
  one tight front head across the left half gives it several times that.
  Wardrobe and build read in narrow columns, so the front and back bodies
  share the right half. A three-quarter, profile or expression is drawn for
  the shot that needs it, as an edit of the sheet, not on every sheet.
*/
/*
  The drafts never name the asset. A name is a label for people - 母亲, or a
  character called Elaine - and tells the image model nothing it can draw; in a
  Chinese project it also dropped Chinese words into an otherwise English
  prompt. The visual description that follows is what the model uses.
*/
const CHARACTER_LAYOUT = `Widescreen 16:9 character reference sheet divided by thin straight vertical dividers into a left half and a right half, with the right half split into two equal columns. Left half: one tight front-view head close-up framed from the top of the head to just below the chin, the head filling most of the panel height, looking straight into the lens, neutral relaxed expression, mouth closed. Right half, left column: one full-body front view in a neutral standing pose, visible head to toe and filling the column height. Right half, right column: one full-body back view in the same pose and at the same scale, visible head to toe and filling the column height, the hair seen from behind.`;

const INFANT_LAYOUT = `Widescreen 16:9 infant character reference sheet divided by thin straight vertical dividers into a left half and a right half, with the right half split into two equal columns. Left half: one tight front-facing close-up of the baby's face and head, the head filling most of the panel height. Right half, left column: one full-body front view of the whole baby lying safely on its back, seen from directly above and filling the column height. Right half, right column: one full-body back view of the whole baby lying safely face-down with the head turned to the side, seen from directly above and filling the column height.`;

const INFANT_LAYOUT_RULES =
  "Show exactly one depiction in each panel and exactly three depictions total, all the same baby at the same age. The two full-body views match in scale. No standing or sitting poses, adults, hands, props, labels, overlapping figures, or merged views.";

const CHARACTER_LAYOUT_RULES =
  "Show exactly three depictions total: the head close-up in the left half and one full-body depiction in each right-half column. Each panel contains only one depiction. Full-body views share the same scale and neutral standing pose with arms slightly away from the body. No profile or three-quarter views, extra poses, duplicated angles, insets, overlapping figures, bodies crossing dividers, or merged panels. Keep identity, facial features, hair, wardrobe, proportions, and colours identical in every view; no labels.";

/** How each camera framing is described per kind of subject. */
export function framingClause(framing: string, kind: string): string {
  const f = (framing || "").trim().toLowerCase();

  if (kind === "location") {
    if (f.startsWith("close")) return "Tight on one corner of the space, the detail filling the frame.";
    if (f.startsWith("medium")) return "A single part of the space, framed at eye level.";
    return "The whole space in one establishing frame, level horizon, deep focus.";
  }

  if (kind === "object") {
    if (f.startsWith("close")) return "Tight on the object, filling the frame, surface detail legible.";
    return "The whole object in frame, centred, no hands and no people.";
  }

  if (f.startsWith("close") || f.startsWith("portrait")) {
    return "Head and shoulders only, face clearly visible, natural expression and posture.";
  }
  if (f.startsWith("full")) {
    return "Head to toe in frame, whole body visible from hair to footwear with a little headroom.";
  }
  if (f.startsWith("over")) {
    return "Over-the-shoulder framing, with the subject's near-side head and shoulder partially visible.";
  }
  if (f.startsWith("wide")) {
    return "The whole figure visible at a small scale in a wide frame.";
  }
  return "Framed from the waist up, with wardrobe and build legible.";
}

/** `<image1>`, `<image1> and <image2>`, `<image1>, <image2> and <image3>`. */
function imageTags(count: number): string {
  const tags = Array.from({ length: count }, (_, i) => `<image${i + 1}>`);
  return tags.length > 1 ? `${tags.slice(0, -1).join(", ")} and ${tags[tags.length - 1]}` : tags[0];
}

/**
 * What the references are for. A character's photo gives the likeness only:
 * the wardrobe comes from the notes, so a second look can share the photo.
 */
function referenceClause(count: number, kind: string, infant: boolean): string | null {
  if (count < 1) return null;
  const tags = imageTags(count);
  if (kind === "location") return `The place is the one in ${tags}: keep its layout, architecture and materials.`;
  if (kind === "object") return `The object is exactly the one in ${tags}: keep its shape, colours, materials and markings.`;
  const subject = infant ? "baby" : "person";
  return `The ${subject} is exactly the ${subject} in ${tags}: keep their face, facial structure, skin tone, eyes, hairline and hair recognisable in every view. Take only the likeness from ${count > 1 ? "them" : "it"}; wardrobe follows the description.`;
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function joinClauses(parts: Array<string | null | undefined>): string {
  return parts
    .map((p) => (p || "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ");
}

/**
 * Provider-independent reference prompt generator.
 *
 * Rules:
 * - Characters: a fixed three-view sheet of one consistent subject, half of it the front head.
 * - Objects: a single-view reference sheet with one isolated object; material and texture legible; no hands, people or set dressing.
 * - Locations: environment is the subject, coherent framing and lighting, no backdrop instruction.
 * - Explicit user intent wins.
 */
export function draftReferencePrompt(options: DraftReferencePromptOptions): string {
  const { asset, look, style } = options;
  const rendering = renderingFor(style);
  const photographicDetail = options.photographicDetail && rendering.photographic;
  const kind = (asset.kind || "character").toLowerCase() as ReferenceAssetKind;
  const framing = options.framing || asset.camera_framing || (kind === "location" ? "wide" : "medium");
  const framingText = framingClause(framing, kind);

  // Combine identity notes from asset and look
  const identityParts: string[] = [];
  if (asset.visual?.trim()) {
    identityParts.push(asset.visual.trim());
  } else {
    const appearance = asset.appearance || asset.appearance_notes;
    // A character's description is for people and may carry back story; its appearance notes are what is drawn.
    if (asset.description && !(kind === "character" && appearance)) identityParts.push(asset.description);
    if (appearance) identityParts.push(appearance);
    if (asset.wardrobe) identityParts.push(`Wardrobe: ${asset.wardrobe}`);
    if (asset.materials) identityParts.push(`Materials: ${asset.materials}`);
    if (asset.period) identityParts.push(`Period: ${asset.period}`);
    if (asset.story_facts) identityParts.push(`Context: ${asset.story_facts}`);
  }

  if (look) {
    if (look.description) identityParts.push(look.description);
    if (look.appearance) identityParts.push(look.appearance);
    if (look.wardrobe) identityParts.push(`Wardrobe: ${look.wardrobe}`);
  }

  // Clauses are joined with spaces, so each note is ended as a sentence, once,
  // and does not run into the next note or the boilerplate that follows.
  const notes = identityParts
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (/[.!?。！？]$/.test(part) ? part : `${part}.`))
    .join(" ");

  const infant = !!asset.is_infant;
  const references = referenceClause(options.referenceCount ?? 0, kind, infant);

  if (kind === "location") {
    return joinClauses([
      style ? `${capitalise(style)} establishing shot.` : "Establishing shot.",
      references,
      notes,
      framingText,
      "No people in frame.",
      "Motivated practical lighting, consistent colour temperature.",
      `${rendering.finish}, ${photographicDetail ? "deep focus" : "sharp detail"}.`,
    ]);
  }

  if (kind === "object") {
    return joinClauses([
      "Single-view object reference sheet.",
      references,
      notes,
      framingText,
      NEUTRAL_BACKDROP,
      "No hands, people, supporting props, or set dressing.",
      EVEN_LIGHT,
      `${style ? `${capitalise(style)} visual design. ` : ""}${rendering.finish}, sharp throughout, material and surface texture legible.`,
    ]);
  }

  // Character default
  return joinClauses([
    infant ? INFANT_LAYOUT : CHARACTER_LAYOUT,
    references,
    notes,
    NEUTRAL_BACKDROP,
    infant ? INFANT_LAYOUT_RULES : CHARACTER_LAYOUT_RULES,
    EVEN_LIGHT,
    `${style ? `${capitalise(style)} visual design. ` : ""}${rendering.finish}, ${photographicDetail ? "natural skin texture" : "legible face and wardrobe"}, sharp focus.`,
  ]);
}

/**
 * Resolve a stored prompt without ever rewriting authored text. Drafted
 * character prompts are upgraded in place so rich imported identity details
 * remain byte-for-byte while the shared sheet layout evolves.
 */
export function resolveReferencePrompt(
  options: DraftReferencePromptOptions,
  savedPrompt?: string | null,
  source?: string | null,
): string {
  const drafted = draftReferencePrompt(options);
  if (savedPrompt == null) return drafted;
  if (source !== "drafted") return savedPrompt;
  if ((options.asset.kind || "character").toLowerCase() !== "character") return savedPrompt;

  return savedPrompt.includes(CHARACTER_LAYOUT) || savedPrompt.includes(INFANT_LAYOUT) ? savedPrompt : drafted;
}

