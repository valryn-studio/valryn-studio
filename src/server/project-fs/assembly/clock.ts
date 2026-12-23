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

/** The stretch of a span `start`..`start + play` inside `from`..`to`, or null when none of it is. */
export function within(start: number, play: number, from: number, to: number) {
  const a = Math.max(start, from),
    b = Math.min(start + play, to);
  return b - a > 1e-6 ? { a, b, head: a - start, tail: start + play - b } : null;
}

/**
 * Whether a layer clip shows on any film frame. One that ends a rounding past
 * a cut (4.54167 s from 185.708333 s ends 3 microseconds after 190.25 s) has no
 * frame in the stretch after it: cut out of the clip it is a video with no
 * frames, which FFmpeg cannot open.
 */
export function showsAFrame(clip: { start_s: number; play_s: number }): boolean {
  return filmFrame(clip.start_s + clip.play_s) > filmFrame(clip.start_s);
}
