import { heardIn, pictureCuts, type PictureCut, type Timeline, type TimelineCue } from './cut';
import { allMedia } from './model';
import type { ScannedProject } from './scan';
import { isSpoken } from './subtitle-follow';
import { CUT_CROSS_S, danglingWord } from './subtitle-lines';
import type { Cue } from './media-helpers';
import type { Transcript } from '../media/transcript';

/*
  Picture against what is said. A beat sheet lays each narration and dialogue
  cue's heard speech on the film's clock (its transcript's segments, and their
  words where Whisper timed them) beside the picture items; the sync lint
  reads the two together and names picture cuts that land inside a clause and
  subtitles that run over a cut or break where they should not. It reports,
  never edits: snap_cuts moves a cut onto a beat, export_srt writes subtitles
  that keep to the cuts.
*/

/** A gap between words at least this long is a pause a cut can sit in. */
export const PAUSE_S = 0.2;
/** A cut this close to the edge of a pause is on it. */
export const ON_BEAT_S = 0.15;
/** A cut further than this inside speech from the nearest pause is off the beat. */
export const BEAT_TOLERANCE_S = 0.5;
/** A subtitle that ends mid-clause is named when a pause lies within this of its end. */
const PAUSE_REACH_S = 1;

const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

export interface BeatWord { index: number; word: string; start_s: number; end_s: number }
export interface BeatSegment {
  /** The segment's place among its file's heard segments (Whisper's stock phrases left out), as snap_cuts names it. */
  index: number;
  start_s: number; end_s: number; text: string;
  words?: BeatWord[];
}

/** A narration or dialogue cue as it is heard on the film's clock. */
export interface Beat {
  cue_id: string;
  kind: TimelineCue['kind'];
  path: string;
  note: string | null;
  language: string | null;
  start_s: number;
  end_s: number;
  /** The words it was spoken from (the cue's text, else its speech's prompt); null when unknown. */
  text: string | null;
  /** Its file has a transcript; without one its beats are unknown. */
  transcribed: boolean;
  /** Its transcript times each word; without word times a segment is timed as a whole. */
  word_times: boolean;
  /** Its heard segments that play, on the film's clock. */
  segments: BeatSegment[];
}

/** Every spoken cue of the timeline's version, as it is heard on the film. */
export function cueBeats(timeline: Pick<Timeline, 'cues'>, scan: ScannedProject): Beat[] {
  const media = new Map(allMedia(scan).map((entry) => [entry.path, entry]));
  return timeline.cues.filter(isSpoken).sort((x, y) => x.start_s - y.start_s).map((cue) => {
    const entry = media.get(cue.path);
    const sidecar = entry?.sidecar as ({ transcript?: Transcript; role?: string; prompt?: string } | null | undefined);
    const head = cue.start_s - (cue.in_s ?? 0);
    const end = cue.start_s + cue.play_s;
    const segments = heardIn(entry).map((segment, index): BeatSegment => ({
      index, start_s: round(head + segment.start_s), end_s: round(head + segment.end_s), text: segment.text,
      ...(segment.words?.length ? { words: segment.words.map((word, at) => ({ index: at, word: word.word, start_s: round(head + word.start_s), end_s: round(head + word.end_s) })) } : {}),
    })).filter((segment) => segment.end_s > cue.start_s + 1e-3 && segment.start_s < end - 1e-3);
    return {
      cue_id: cue.id, kind: cue.kind, path: cue.path, note: cue.note ?? null, language: cue.language ?? null,
      start_s: round(cue.start_s), end_s: round(end),
      text: cue.text ?? (sidecar?.role === 'speech' && sidecar.prompt?.trim() ? sidecar.prompt.trim() : null),
      transcribed: !!sidecar?.transcript,
      word_times: segments.some((segment) => segment.words?.length),
      segments,
    };
  });
}

/** Where in a beat a snap lands: a segment's start or end, or one of its words'. */
export interface BeatPoint { cue_id: string; segment: number; edge: 'start' | 'end'; word?: number }

/** A stretch of speech with no pause or mark inside it: a clause as it is heard. */
interface Run { start: number; end: number; first: BeatPoint; last: BeatPoint; text: string }

const BREAK_MARK = /[\p{P}]["'”’)）\]]*$/u;

/**
 * A beat's speech as runs, split at every gap between segments, every pause
 * of PAUSE_S between words, and after every word that ends with a mark (a
 * comma, a full stop). A segment without word times is one run.
 */
function runsOf(beat: Beat): Run[] {
  const runs: Run[] = [];
  let open: Run | null = null;
  let closes = true;
  for (const segment of beat.segments) {
    const pieces = segment.words?.length
      ? segment.words.map((word) => ({ start: word.start_s, end: word.end_s, text: word.word, point: { cue_id: beat.cue_id, segment: segment.index, word: word.index } }))
      : [{ start: segment.start_s, end: segment.end_s, text: segment.text, point: { cue_id: beat.cue_id, segment: segment.index } }];
    for (const [index, piece] of pieces.entries()) {
      if (!open || closes || index === 0 || piece.start - open.end >= PAUSE_S) {
        if (open) runs.push(open);
        open = { start: piece.start, end: piece.end, first: { ...piece.point, edge: 'start' }, last: { ...piece.point, edge: 'end' }, text: piece.text };
      } else {
        open.end = Math.max(open.end, piece.end);
        open.last = { ...piece.point, edge: 'end' };
        open.text += ` ${piece.text}`;
      }
      closes = BREAK_MARK.test(piece.text.trim());
    }
    closes = true;
  }
  if (open) runs.push(open);
  return runs;
}

export interface CutSyncFlag {
  /** The picture cut, on the film's clock. */
  at_s: number;
  /** The item that ends at the cut (snap_cuts moves its end) and the one that starts there. */
  item_id: string;
  label: string;
  next_item_id: string;
  next_label: string;
  cue_id: string;
  /** mid_sentence: inside a clause, between words with no pause or mark; off_beat: also more than BEAT_TOLERANCE_S from the nearest pause. */
  kinds: Array<'mid_sentence' | 'off_beat'>;
  /** The clause the cut lands in, as heard. */
  said: string;
  /** The nearest edge of that clause, and how far the cut would move to it (negative: earlier). */
  nearest_s: number;
  offset_s: number;
  /** The snap_cuts entry that puts the cut on that edge. */
  fix: { item_id: string } & BeatPoint;
  message: string;
}

export interface SubtitleSyncFlag {
  index: number;
  kind: 'crosses_cut' | 'dangling_word' | 'mid_clause';
  /** The cut it runs over (crosses_cut), or the pause near its end (mid_clause). */
  at_s?: number;
  word?: string;
  message: string;
}

export interface SyncReport {
  /** Nothing to act on: every cut under narration sits on a pause, and no subtitle crosses a cut or breaks badly. */
  clean: boolean;
  cuts: CutSyncFlag[];
  subtitles: SubtitleSyncFlag[];
  /** Spoken cues whose files have no transcript: their beats are unknown, so cuts under them are not checked. transcribe them. */
  untranscribed: Array<{ cue_id: string; path: string }>;
  /** Spoken cues timed only by segment (transcribed before word times were kept): transcribe({word_times: true}) times them word by word. */
  without_word_times: Array<{ cue_id: string; path: string }>;
}

const at = (seconds: number) => `${seconds.toFixed(2)} s`;

/** The picture cuts that land inside heard speech. */
export function cutFlags(cuts: PictureCut[], beats: Beat[]): CutSyncFlag[] {
  const runs = beats.flatMap(runsOf);
  return cuts.flatMap((cut): CutSyncFlag[] => {
    const run = runs.find((entry) => cut.at_s > entry.start + 1e-3 && cut.at_s < entry.end - 1e-3);
    if (!run) return [];
    const toStart = cut.at_s - run.start, toEnd = run.end - cut.at_s;
    const distance = Math.min(toStart, toEnd);
    if (distance <= ON_BEAT_S + 1e-6) return [];
    const point = toStart <= toEnd ? run.first : run.last;
    const nearest = toStart <= toEnd ? run.start : run.end;
    const kinds: CutSyncFlag['kinds'] = distance > BEAT_TOLERANCE_S ? ['mid_sentence', 'off_beat'] : ['mid_sentence'];
    return [{
      at_s: round(cut.at_s), item_id: cut.before.item_id, label: cut.before.label, next_item_id: cut.after.item_id, next_label: cut.after.label,
      cue_id: run.first.cue_id, kinds, said: run.text, nearest_s: round(nearest), offset_s: round(nearest - cut.at_s),
      fix: { item_id: cut.before.item_id, ...point },
      message: `The cut from ${cut.before.label} to ${cut.after.label} at ${at(cut.at_s)} lands inside "${run.text}" (${at(run.start)} to ${at(run.end)}), ${distance.toFixed(2)} s from its nearest edge at ${at(nearest)}. snap_cuts with fix moves it there.`,
    }];
  });
}

/** Subtitle lines that run over a cut, end on a function word, or end mid-clause with a pause close by. */
export function subtitleFlags(lines: Array<Cue & { index: number }>, cuts: PictureCut[], beats: Beat[]): SubtitleSyncFlag[] {
  const flags: SubtitleSyncFlag[] = [];
  const edges = beats.flatMap(runsOf).flatMap((run) => [run.start, run.end]);
  for (const [position, line] of lines.entries()) {
    const name = `Line ${line.index + 1}`;
    for (const cut of cuts) {
      if (line.start < cut.at_s - CUT_CROSS_S && line.end > cut.at_s + CUT_CROSS_S) {
        flags.push({ index: line.index, kind: 'crosses_cut', at_s: round(cut.at_s),
          message: `${name} (${at(line.start)} to ${at(line.end)}) runs over the cut at ${at(cut.at_s)}. export_srt({cut: true}) writes lines that keep to the cuts; or split_subtitle at the cut.` });
      }
    }
    const text = line.text.replace(/\s+/g, ' ').trim();
    const dangling = danglingWord(text);
    if (dangling) flags.push({ index: line.index, kind: 'dangling_word', word: dangling, message: `${name} ends on "${dangling}", which belongs with the words after it. Move it to the next line (update_subtitle_line), or write the subtitles from the cut again.` });
    const next = lines[position + 1];
    if (!/[\p{P}]["'”’)）\]]*$/u.test(text) && next && next.start - line.end < PAUSE_REACH_S) {
      const pause = edges.filter((edge) => Math.abs(edge - line.end) > ON_BEAT_S && Math.abs(edge - line.end) <= PAUSE_REACH_S)
        .sort((x, y) => Math.abs(x - line.end) - Math.abs(y - line.end))[0];
      const onEdge = edges.some((edge) => Math.abs(edge - line.end) <= ON_BEAT_S);
      if (pause !== undefined && !onEdge) {
        const cut = cuts.find((entry) => Math.abs(entry.at_s - line.end) < 1e-3);
        flags.push({ index: line.index, kind: 'mid_clause', at_s: round(pause),
          message: `${name} ends mid-clause at ${at(line.end)}; the speech pauses at ${at(pause)}.${cut ? ` The picture cut there forces the break: snap the cut to the pause (snap_cuts), then write the subtitles again.` : ' Break it there (update_subtitle_line), or write the subtitles from the cut again.'}` });
      }
    }
  }
  return flags;
}

/** The whole sync lint of one version of the cut, from its timeline and the project's transcripts. */
export function syncReport(timeline: Pick<Timeline, 'items' | 'cues' | 'subtitles'>, scan: ScannedProject): SyncReport {
  const beats = cueBeats(timeline, scan);
  const cuts = pictureCuts(timeline.items);
  const cutsFlagged = cutFlags(cuts, beats);
  const subtitles = timeline.subtitles ? subtitleFlags(timeline.subtitles.lines, cuts, beats) : [];
  return {
    clean: !cutsFlagged.length && !subtitles.length,
    cuts: cutsFlagged, subtitles,
    untranscribed: beats.filter((beat) => !beat.transcribed).map((beat) => ({ cue_id: beat.cue_id, path: beat.path })),
    without_word_times: beats.filter((beat) => beat.transcribed && beat.segments.length && !beat.word_times).map((beat) => ({ cue_id: beat.cue_id, path: beat.path })),
  };
}

/**
 * The beat sheet: each spoken cue with its heard segments (and words, with
 * `words`) on the film's clock, each picture item with where it starts and
 * ends and the cut after it, and the sync lint.
 */
export function beatSheet(timeline: Timeline, scan: ScannedProject, options: { words?: boolean } = {}) {
  const beats = cueBeats(timeline, scan);
  const cuts = pictureCuts(timeline.items);
  return {
    language: timeline.language,
    beats: options.words ? beats : beats.map((beat) => ({ ...beat, segments: beat.segments.map(({ words: _words, ...segment }) => segment) })),
    items: timeline.items.map((item) => {
      const end = item.start_s + item.duration_s;
      const cut = cuts.find((entry) => entry.before.item_id === item.item_id);
      const heard = beats.flatMap((beat) => beat.segments.filter((segment) => segment.end_s > item.start_s && segment.start_s < end)
        .map((segment) => ({ cue_id: beat.cue_id, segment: segment.index, start_s: segment.start_s, end_s: segment.end_s, text: segment.text })));
      return { item_id: item.item_id, label: item.label, kind: item.kind, start_s: round(item.start_s), end_s: round(end), cut_s: cut ? round(cut.at_s) : null, heard };
    }),
    sync: syncReport(timeline, scan),
  };
}
