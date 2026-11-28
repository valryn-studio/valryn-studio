import { mediaRequestUrl } from "@/src/media/media-url";
import { draftReferencePrompt } from "@/src/prompt/reference-draft";
import { t } from "@/src/i18n";
import { formatShotIdentifier, type ShotPosition } from "../../ui/identifiers";
import type { AudioCreateKind } from "./AudioSettingsPopover";
/**
 * Pure types and helpers for the create bar: reference shapes, generator
 * modes and the destination they file under, style labels and the draft text.
 * No React, no state.
 */

/** A stored media path, as the browser fetches it. */
export function mediaUrlFor(filePath: string): string {
  return mediaRequestUrl(String(filePath));
}

/**
 * A frame anchor the bar is holding, from a path alone.
 *
 * An anchor is stored on the shot as a path and nothing else, so reopening a
 * shot that had one re-seeds this slot without an asset id.
 */
export function anchorFromPath(filePath: string): AttachedReference {
  return {
    id: filePath,
    synthetic: true,
    name: t("references.anchorFrame"),
    url: mediaUrlFor(filePath),
    filePath,
    kind: "image",
  };
}

export interface AttachedReference {
  /**
   * The asset image this reference is, when it is one.
   *
   * A caller that only has file paths - a reused prompt replaying the pictures
   * a past job cited - has no image id to name, and sets `synthetic` so the id is
   * understood as a React key and nothing else. It used to be detected by
   * looking for "-ref-" inside the id, which is a private convention of one
   * call site doing type discrimination by substring.
   */
  id: string;
  synthetic?: boolean;
  name: string;
  url: string;
  filePath: string;
  kind?: "image" | "video" | "audio";
  thumbUrl?: string | null;
  duration_s?: number | null;
  role?: string;
  assetId?: string;
}

/**
 * Where a generation is bound. There are two libraries — Media and Assets — and
 * the mode names which one the output belongs to. "media" is the unsorted
 * Media library: chosen deliberately, never a fallback for a lost destination.
 */
/**
 * What the bar is about to make, and where it will be filed.
 *
 * There is no `sheet`. It existed only long enough to be written by the "Full
 * Body" action, which meant the button said one framing and the row recorded
 * another — the slot the user pressed stayed empty while a second card claiming
 * the same label appeared beside it.
 */
export type GeneratorMode = "shot" | "face" | "body" | "full" | "location" | "object" | "media";

/** Whether the mode files its output under an asset: a character's sheet, or a location or object still. */
export function isAssetMode(mode: GeneratorMode): boolean {
  return mode === "face" || mode === "body" || mode === "full" || mode === "location" || mode === "object";
}

/**
 * The destination, named once and used for both the label and the payload.
 *
 * An asset mode binds to an asset; "media" binds to the Media library and to
 * nothing else. Reading `selectedAsset` in media mode is what let the bar
 * announce one destination and file the still under another — a selection left
 * over from the Assets tab silently claiming work the user sent to Media.
 */
export function activeAssetFor<T extends { id: string }>(opts: {
  mode: GeneratorMode;
  externalTargetAssetId: string | null;
  allAssets: T[];
  selectedAsset: T | null;
}): T | null {
  if (!isAssetMode(opts.mode)) return null;
  return (opts.externalTargetAssetId ? opts.allAssets.find((a) => a.id === opts.externalTargetAssetId) : null) ||
    opts.selectedAsset ||
    null;
}

/** The destination pill: where Send files what it makes, or null where there is nothing to name. */
export function destinationLabel(opts: {
  isAudioMode: boolean;
  audioKind: AudioCreateKind;
  /** The shot a track lands in, if any. */
  audioShot: ShotPosition | null;
  speaker: { name: string } | null;
  mode: GeneratorMode;
  activeAsset: { name?: string | null } | null;
  selectedShot: ShotPosition | null;
}): string | null {
  // Speech in a character's voice outside a shot lands in that character's folder.
  if (opts.isAudioMode) {
    return opts.audioKind === "voice" ? t("createBar.voices")
      : opts.audioShot ? formatShotIdentifier(opts.audioShot)
      : opts.audioKind === "speech" && opts.speaker ? opts.speaker.name
      : null;
  }
  switch (opts.mode) {
    case "face":
    case "body":
    case "full":
    case "location":
    case "object":
      return opts.activeAsset?.name ? t("createBar.assetReference", { name: opts.activeAsset.name }) : null;
    case "media":
      return null;
    case "shot":
    default:
      return opts.selectedShot ? formatShotIdentifier(opts.selectedShot) : null;
  }
}

export const STYLE_PRESET_LABELS: Record<string, string> = {
  cinematic: "Cinematic",
  "3d-animation": "3D Animation",
  corporate: "Corporate",
  documentary: "Documentary",
  "16mm-doc": "Documentary",
  anime: "Anime",
  "social-media": "Social Media",
  illustrated: "3D Animation",
};

export function getStyleLabel(presetId?: string | null): string {
  if (!presetId) return "Cinematic";
  return STYLE_PRESET_LABELS[presetId] || "Cinematic";
}

export function formatAutoPrompt(opts: {
  style?: string | null;
  framing?: string | null;
  movement?: string | null;
  description?: string | null;
}): string {
  const parts: string[] = [];
  if (opts.style) parts.push(opts.style);
  if (opts.framing) {
    const f = opts.framing.toLowerCase();
    if (f === "wide") parts.push("wide shot");
    else if (f === "medium" || f.includes("middle")) parts.push("medium shot");
    else if (f === "close-up" || f === "closeup") parts.push("close-up shot");
    else if (f === "over-the-shoulder" || f === "over the shoulder") parts.push("over-the-shoulder shot");
    else if (f === "full body" || f === "full-body" || f === "full") parts.push("full body shot");
    else if (f.includes("shot") || f.includes("portrait") || f.includes("body")) parts.push(f);
    else parts.push(`${f} shot`);
  }
  if (opts.movement) {
    const m = opts.movement.toLowerCase();
    if (m === "static") parts.push("static camera");
    else if (m === "follow" || m === "tracking") parts.push("follow camera");
    else if (m === "push in" || m === "slow push in") parts.push("push in");
    else if (m === "pull out") parts.push("pull out");
    else if (m === "pan") parts.push("pan");
    else parts.push(m);
  }

  const prefix = parts.join(", ");
  const desc = (opts.description || "").trim();

  if (!prefix) return desc;
  if (!desc) return prefix;

  if (desc.toLowerCase().startsWith(prefix.toLowerCase())) return desc;

  return `${prefix}. ${desc}`;
}


/** Labels describe cards; structured action describes the actual shot. */
export function shotDraftDescription(shot: {
  description?: string | null;
  intent?: { action?: string | null } | null;
  prompt_override?: string | null;
}): string {
  return shot.intent?.action?.trim() || shot.description?.trim() || "";
}

/**
 * A shot's draft, drawn from what it is made of: project style, its framing
 * and movement, and what happens in it. Empty when the shot says nothing yet.
 */
export function draftShotPrompt(
  shot: {
    description?: string | null;
    intent?: { action?: string | null; shot_size?: string | null; camera?: { motion?: string | null } | null } | null;
    prompt_override?: string | null;
  },
  stylePreset?: string | null
): string {
  const description = shotDraftDescription(shot);
  if (!description) return "";
  return formatAutoPrompt({
    style: getStyleLabel(stylePreset),
    framing: shot.intent?.shot_size || null,
    movement: shot.intent?.camera?.motion || null,
    description,
  }).trim();
}

/**
 * An open asset's draft, from `src/prompt/reference-draft.ts`; an authored
 * prompt stays the asset's own. Null for an asset with no reference sheet.
 *
 * The framing and the backdrop are scaffolded there rather than assembled
 * here, because a reference that carries a room behind it drags that room into
 * every shot it is referenced in, and the model invents one if the prompt does not
 * say otherwise. One implementation of that wording, and this is the surface
 * that uses it - it had drifted into dead code with nothing but its own test
 * importing it, while the bar drafted a bare style-and-framing line with no
 * background stated at all.
 */
export function draftAssetPrompt(
  asset: {
    kind?: string | null;
    name: string;
    description?: string | null;
    reference_prompt?: string | null;
    reference_prompt_source?: string | null;
  },
  stylePreset?: string | null
): string | null {
  if (asset.kind !== "character" && asset.kind !== "location" && asset.kind !== "object") return null;
  const drafted = draftReferencePrompt({
    asset: {
      kind: asset.kind,
      name: asset.name,
      description: asset.description,
    },
    style: STYLE_PRESET_LABELS[stylePreset || "cinematic"] || "Cinematic",
  });
  return asset.reference_prompt_source === "authored" ? asset.reference_prompt ?? drafted : drafted;
}
