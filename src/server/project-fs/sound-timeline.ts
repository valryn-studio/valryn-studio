import type { TranscriptSegment } from "../media/transcript";
import { heardIn, type Timeline } from "./cut";
import { allMedia } from "./model";
import type { ScannedProject } from "./scan";

/*
  Facts about the cut's sound read from the timeline alone, for check_sound and
  qa_bundle: where two voices play at once, where no music plays (and where
  narration runs without it), and music heard twice. They are times, not
  verdicts: a voice over a voice can be meant, and so can silence.
*/

const round = (seconds: number) => Math.round(seconds * 1000) / 1000;
/** Two voices that share less than this are a breath at a join, not an overlap. */
export const VOICE_OVERLAP_MIN_S = 0.1;
/** Overlaps of the same two voices this close together are one. */
const SAME_OVERLAP_S = 0.3;
/** The shortest stretch without music listed, by default. */
export const MUSIC_GAP_DEFAULT_S = 5;

export interface Voice {
  kind: "narration" | "dialogue" | "take";
  cue_id?: string;
  item_id?: string;
  path: string;
  label?: string;
}
interface Spans {
  voice: Voice;
  spans: Array<[number, number]>;
}

/** Where each voice speaks on the film's clock: its heard segments where its file was transcribed, else all it plays. */
export function voiceSpans(timeline: Pick<Timeline, "items" | "cues">, heard: (path: string) => TranscriptSegment[] | null): Spans[] {
  const out: Spans[] = [];
  for (const cue of timeline.cues) {
    if (cue.kind !== "narration" && cue.kind !== "dialogue") continue;
    const end = cue.start_s + cue.play_s;
    const head = cue.start_s - (cue.in_s ?? 0);
    const segments = heard(cue.path);
    const spans: Array<[number, number]> = segments
      ? segments
          .map((segment): [number, number] => [Math.max(cue.start_s, head + segment.start_s), Math.min(end, head + segment.end_s)])
          .filter(([from, to]) => to > from)
      : [[cue.start_s, end]];
    out.push({ voice: { kind: cue.kind, cue_id: cue.id, path: cue.path }, spans });
  }
  for (const item of timeline.items) {
    const edit = item.edit as { mute?: boolean; in_s?: number; speed?: number; freeze_s?: number };
    if (item.kind !== "shot" || !item.path || edit.mute) continue;
    const segments = heard(item.path);
    // A take speaks where it was heard to; untranscribed, a take whose shot has dialogue speaks throughout.
    if (!segments?.length && item.sound?.bus !== "dialogue") continue;
    const end = item.start_s + item.duration_s - (edit.freeze_s ?? 0);
    const film = (file: number) => item.start_s + (file - (edit.in_s ?? 0)) / (edit.speed ?? 1);
    const spans: Array<[number, number]> = segments?.length
      ? segments
          .map((segment): [number, number] => [Math.max(item.start_s, film(segment.start_s)), Math.min(end, film(segment.end_s))])
          .filter(([from, to]) => to > from)
      : [[item.start_s, end]];
    out.push({ voice: { kind: "take", item_id: item.item_id, path: item.path, label: item.label }, spans });
  }
  return out;
}

/** Every stretch where two voices speak at once, longer than VOICE_OVERLAP_MIN_S, in film order. */
export function voiceOverlaps(timeline: Pick<Timeline, "items" | "cues">, heard: (path: string) => TranscriptSegment[] | null) {
  const voices = voiceSpans(timeline, heard).filter((entry) => entry.spans.length);
  const found: Array<{ from_s: number; to_s: number; overlap_s: number; voices: [Voice, Voice] }> = [];
  for (let i = 0; i < voices.length; i++) {
    for (let j = i + 1; j < voices.length; j++) {
      const shared: Array<[number, number]> = [];
      for (const [a0, a1] of voices[i].spans)
        for (const [b0, b1] of voices[j].spans) {
          const from = Math.max(a0, b0);
          const to = Math.min(a1, b1);
          if (to > from) shared.push([from, to]);
        }
      shared.sort((x, y) => x[0] - y[0]);
      const merged: Array<[number, number]> = [];
      for (const span of shared) {
        const last = merged[merged.length - 1];
        if (last && span[0] - last[1] < SAME_OVERLAP_S) last[1] = Math.max(last[1], span[1]);
        else merged.push([...span]);
      }
      for (const [from, to] of merged)
        if (to - from >= VOICE_OVERLAP_MIN_S)
          found.push({ from_s: round(from), to_s: round(to), overlap_s: round(to - from), voices: [voices[i].voice, voices[j].voice] });
    }
  }
  return found.sort((x, y) => x.from_s - y.from_s);
}

/** Every stretch of the film at least `least_s` long where no music cue plays. */
export function withoutMusic(timeline: Pick<Timeline, "cues" | "total_s">, least_s = MUSIC_GAP_DEFAULT_S) {
  const music = timeline.cues
    .filter((cue) => cue.kind === "music" && cue.play_s > 0)
    .map((cue): [number, number] => [cue.start_s, cue.start_s + cue.play_s])
    .sort((x, y) => x[0] - y[0]);
  const gaps: Array<{ from_s: number; to_s: number; length_s: number }> = [];
  let at = 0;
  const add = (to: number) => {
    if (to - at >= least_s) gaps.push({ from_s: round(at), to_s: round(to), length_s: round(to - at) });
  };
  for (const [from, to] of music) {
    if (from > at) add(Math.min(from, timeline.total_s));
    at = Math.max(at, to);
  }
  if (timeline.total_s > at) add(timeline.total_s);
  return gaps;
}

/** Narration this long with no music under it is listed: a narrated film's gaps in the score show most under the voice. */
export const NARRATION_WITHOUT_MUSIC_S = 10;

/**
 * Each stretch with no music cue in which narration plays for at least
 * `least_s`, from the first narration cue in it to the last one's end, with
 * the narration cues it holds.
 */
export function narrationWithoutMusic(timeline: Pick<Timeline, "cues" | "total_s">, least_s = NARRATION_WITHOUT_MUSIC_S) {
  const narration = timeline.cues.filter((cue) => cue.kind === "narration" && cue.play_s > 0);
  return withoutMusic(timeline, 0).flatMap((gap) => {
    const inside = narration.filter((cue) => cue.start_s < gap.to_s - 1e-3 && cue.start_s + cue.play_s > gap.from_s + 1e-3);
    if (!inside.length) return [];
    const from = Math.max(gap.from_s, Math.min(...inside.map((cue) => cue.start_s)));
    const to = Math.min(gap.to_s, Math.max(...inside.map((cue) => cue.start_s + cue.play_s)));
    return to - from >= least_s
      ? [{ from_s: round(from), to_s: round(to), length_s: round(to - from), cue_ids: inside.map((cue) => cue.id) }]
      : [];
  });
}

/** Two music cues that share less of their file than this are a cross-fade's handles, not the same music twice. */
export const MUSIC_REUSE_MIN_S = 1;

/** Music cues that play the same stretch of one file: the same bars heard twice in the film. */
export function musicReused(timeline: Pick<Timeline, "cues">) {
  const music = timeline.cues.filter((cue) => cue.kind === "music" && cue.play_s > 0).sort((x, y) => x.start_s - y.start_s);
  const found: Array<{
    path: string;
    cue_ids: [string, string];
    film_s: [number, number];
    file_from_s: number;
    file_to_s: number;
    shared_s: number;
  }> = [];
  for (const [index, first] of music.entries()) {
    for (const second of music.slice(index + 1)) {
      if (second.path !== first.path) continue;
      const from = Math.max(first.in_s ?? 0, second.in_s ?? 0);
      const to = Math.min((first.in_s ?? 0) + first.play_s, (second.in_s ?? 0) + second.play_s);
      if (to - from >= MUSIC_REUSE_MIN_S)
        found.push({
          path: first.path,
          cue_ids: [first.id, second.id],
          film_s: [round(first.start_s), round(second.start_s)],
          file_from_s: round(from),
          file_to_s: round(to),
          shared_s: round(to - from),
        });
    }
  }
  return found;
}

/** What transcribe heard in each file of the project, by path; null where a file was never transcribed. */
export function heardInProject(scan: ScannedProject): (path: string) => TranscriptSegment[] | null {
  const media = new Map(allMedia(scan).map((entry) => [entry.path, entry]));
  return (path) => {
    const entry = media.get(path);
    return (entry?.sidecar as { transcript?: unknown } | null | undefined)?.transcript ? heardIn(entry) : null;
  };
}
