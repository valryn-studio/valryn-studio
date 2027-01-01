import { FILM_FPS } from "../film-fps";

/* The film's clock, in whole frames. */

export const FPS = FILM_FPS;

/**
 * The first film frame at or after a time: a picture laid from `start_s` to
 * `end_s` shows on frames [filmFrame(start_s), filmFrame(end_s)). A time a hair
 * past a frame (3.16667 for frame 76) counts as that frame, so two clips that
 * meet at a rounded time share no frame and leave none between them.
 */
export function filmFrame(seconds: number): number {
  return Math.ceil(seconds * FPS - 1e-3);
}

/**
 * The film frame an item's edge falls on, from its place on the film's clock:
 * the nearest one. The render cuts items here, and the timeline reports items
 * on these frames (resolveCut), so an item's start_s and end are whole frames
 * and filmFrame of them is this frame too.
 */
export function itemFrame(seconds: number): number {
  return Math.round(seconds * FPS);
}

/**
 * Whether a layer clip shows on any film frame. One cut at the film's end to a
 * hair past its start (3 microseconds) has none, and FFmpeg cannot open a
 * video with no frames.
 */
export function showsAFrame(clip: { start_s: number; play_s: number }): boolean {
  return filmFrame(clip.start_s + clip.play_s) > filmFrame(clip.start_s);
}
