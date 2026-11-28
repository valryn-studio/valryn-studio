/**
 * Which H3 checkpoint and node a shot's inputs imply.
 *
 * The user picks between two generators — Frames and References — and the five
 * modes in the schema are checkpoint routing underneath that, never a menu.
 * Under Frames, which anchors are filled is the whole decision:
 *
 *   neither          -> T2VA
 *   first only       -> I2VA
 *   first and last   -> FL2VA
 *   last only        -> L2VA
 *
 * All four run the fl2va checkpoint through `MiniMaxH3ImageToVideo`, whose
 * `first_frame` / `last_frame` inputs are optional. References run the separate
 * ref2va checkpoint through `MiniMaxH3ReferenceToVideo`, which has no storyboard
 * inputs at all — which is why this is a switch and not two fillable panels.
 *
 * Shared by the create bar and the server so the mode the UI shows and the mode
 * the queue dispatches cannot disagree.
 */

export type ShotModeName = "T2VA" | "I2VA" | "FL2VA" | "L2VA" | "Ref2VA";

/**
 * What the user chose, in the words the UI uses.
 *
 * "frames", not "images": this app already has an Images library and an image
 * generator, and a third meaning of the word on the one surface that offers all
 * three read as "generate an image". Google Flow calls the same control Frames,
 * and the two slots under it really are the first and last frame.
 */
export type GeneratorKind = "frames" | "references";

export interface FrameAnchors {
  /** A stored project media path. */
  start?: string | null;
  end?: string | null;
}

export function resolveBaseMode(anchors: FrameAnchors | null | undefined): ShotModeName {
  const start = anchors?.start || null;
  const end = anchors?.end || null;
  if (start && end) return "FL2VA";
  if (start) return "I2VA";
  if (end) return "L2VA";
  return "T2VA";
}

export function resolveShotMode(kind: GeneratorKind, anchors: FrameAnchors | null | undefined): ShotModeName {
  return kind === "references" ? "Ref2VA" : resolveBaseMode(anchors);
}

/** Which generator a stored mode belongs to, for reopening a shot in the bar. */
export function generatorKindForMode(mode: ShotModeName | string | null | undefined): GeneratorKind {
  return mode === "Ref2VA" ? "references" : "frames";
}

/**
 * How many reference files the create bar offers at once.
 *
 * Not H3's budget — that is 9 images, 3 videos, 12 files, enforced by graph slots. This is the number of slots the picker shows, which is a deliberate
 * ceiling on how much a single request is asked to be about.
 */
export const REFERENCE_SLOTS = 4;
