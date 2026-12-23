import { heardIn, pictureCuts, type PictureCut, type Timeline, type TimelineCue } from "./cut";
import { allMedia } from "./model";
import type { ScannedProject } from "./scan";
import { isSpoken } from "./subtitle-follow";
import { CUT_CROSS_S, danglingWord } from "./subtitle-lines";
import { writtenWords, type Cue } from "./media-helpers";
import type { Transcript } from "../media/transcript";
import type { CutBreaks } from "./format";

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

export interface BeatWord {
  index: number;
  word: string;
  start_s: number;
  end_s: number;
}
export interface BeatSegment {
  /** The segment's place among its file's heard segments (Whisper's stock phrases left out), as snap_cuts names it. */
  index: number;
  start_s: number;
  end_s: number;
  text: string;
  words?: BeatWord[];
}

/** A narration or dialogue cue as it is heard on the film's clock. */
export interface Beat {
  cue_id: string;
  kind: TimelineCue["kind"];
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
export function cueBeats(timeline: Pick<Timeline, "cues">, scan: ScannedProject): Beat[] {
  const media = new Map(allMedia(scan).map((entry) => [entry.path, entry]));
  return timeline.cues
    .filter(isSpoken)
    .sort((x, y) => x.start_s - y.start_s)
    .map((cue) => {
      const entry = media.get(cue.path);
      const sidecar = entry?.sidecar as { transcript?: Transcript; role?: string; prompt?: string } | null | undefined;
      const head = cue.start_s - (cue.in_s ?? 0);
      const end = cue.start_s + cue.play_s;
      const segments = heardIn(entry)
        .map((segment, index): BeatSegment => ({
          index,
          start_s: round(head + segment.start_s),
          end_s: round(head + segment.end_s),
          text: segment.text,
          ...(segment.words?.length
            ? {
                words: segment.words.map((word, at) => ({
                  index: at,
                  word: word.word,
                  start_s: round(head + word.start_s),
                  end_s: round(head + word.end_s),
                })),
              }
            : {}),
        }))
        .filter((segment) => segment.end_s > cue.start_s + 1e-3 && segment.start_s < end - 1e-3);
      return {
        cue_id: cue.id,
        kind: cue.kind,
        path: cue.path,
        note: cue.note ?? null,
        language: cue.language ?? null,
        start_s: round(cue.start_s),
        end_s: round(end),
        text: cue.text ?? writtenWords(sidecar),
        transcribed: !!sidecar?.transcript,
        word_times: segments.some((segment) => segment.words?.length),
        segments,
      };
    });
}

/** Where in a beat a snap lands: a segment's start or end, or one of its words'. */
export interface BeatPoint {
  cue_id: string;
  segment: number;
  edge: "start" | "end";
  word?: number;
}

/** A stretch of speech with no pause or mark inside it: a clause as it is heard. */
interface Run {
  start: number;
  end: number;
  first: BeatPoint;
  last: BeatPoint;
  text: string;
}

const BREAK_MARK = /[\p{P}]["'”’)）\]]*$/u;

/** A word as it is matched against the script: lower case, letters and digits only. */
const bare = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** How far ahead in the script a heard word is looked for once the two are lined up. */
const SCRIPT_REACH = 6;

/**
 * The heard words the cue's script ends with a mark, as `segment:word` keys.
 * Whisper drops most commas from its words ("wrong" for the script's
 * "wrong,"), so the words are lined up with the written text and a word the
 * script follows with a mark breaks there too. A word that does not line up
 * (a number Whisper wrote as digits, a word the voice left out) takes nothing.
 * Until the first match, two heard words in a row must match, so a cue that
 * starts into its file finds its place in the text.
 */
function scriptMarks(beat: Beat): Set<string> {
  const marked = new Set<string>();
  if (!beat.text) return marked;
  const written: Array<{ word: string; mark: boolean }> = [];
  for (const token of beat.text.split(/\s+/)) {
    const word = bare(token);
    // A mark standing alone (a dash between spaces) ends the word before it.
    if (!word) {
      if (written.length && BREAK_MARK.test(token)) written[written.length - 1].mark = true;
      continue;
    }
    written.push({ word, mark: BREAK_MARK.test(token) });
  }
  const heard = beat.segments
    .flatMap((segment) => (segment.words ?? []).map((word) => ({ key: `${segment.index}:${word.index}`, word: bare(word.word) })))
    .filter((word) => word.word);
  let at = -1;
  for (const [index, word] of heard.entries()) {
    let found = -1;
    if (at < 0) {
      const next = heard[index + 1];
      found = written.findIndex((token, place) => token.word === word.word && (!next || written[place + 1]?.word === next.word));
    } else {
      const ahead = written.slice(at + 1, at + 1 + SCRIPT_REACH).findIndex((token) => token.word === word.word);
      if (ahead >= 0) found = at + 1 + ahead;
    }
    if (found < 0) continue;
    at = found;
    if (written[found].mark) marked.add(word.key);
  }
  return marked;
}

/**
 * A beat's speech as runs, split at every gap between segments, every pause
 * of PAUSE_S between words, and after every word that ends with a mark (a
 * comma, a full stop), in what was heard or in the cue's script. A segment
 * without word times is one run. With breaks 'punctuation' only a mark
 * splits: a pause, or a gap between segments, after a word with no mark
 * stays inside the run.
 */
function runsOf(beat: Beat, breaks: CutBreaks = "pause"): Run[] {
  const runs: Run[] = [];
  const marks = scriptMarks(beat);
  let open: Run | null = null;
  let closes = true;
  for (const segment of beat.segments) {
    const pieces = segment.words?.length
      ? segment.words.map((word) => ({
          start: word.start_s,
          end: word.end_s,
          text: word.word,
          marked: marks.has(`${segment.index}:${word.index}`),
          point: { cue_id: beat.cue_id, segment: segment.index, word: word.index },
        }))
      : [
          {
            start: segment.start_s,
            end: segment.end_s,
            text: segment.text,
            marked: false,
            point: { cue_id: beat.cue_id, segment: segment.index },
          },
        ];
    for (const [index, piece] of pieces.entries()) {
      if (!open || closes || (breaks === "pause" && (index === 0 || piece.start - open.end >= PAUSE_S))) {
        if (open) runs.push(open);
        open = {
          start: piece.start,
          end: piece.end,
          first: { ...piece.point, edge: "start" },
          last: { ...piece.point, edge: "end" },
          text: piece.text,
        };
      } else {
        open.end = Math.max(open.end, piece.end);
        open.last = { ...piece.point, edge: "end" };
        open.text += ` ${piece.text}`;
      }
      closes = piece.marked || BREAK_MARK.test(piece.text.trim());
    }
    if (breaks === "pause") closes = true;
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
  /**
   * mid_sentence: inside a clause, between words with no pause or mark;
   * off_beat: also more than BEAT_TOLERANCE_S from the nearest edge;
   * not_at_punctuation (a project with cuts_at punctuation): not after a
   * punctuation mark, though it may sit on a pause.
   */
  kinds: Array<"mid_sentence" | "off_beat" | "not_at_punctuation">;
  /** The clause the cut lands in, as heard. */
  said: string;
  /** The nearest edge of that clause, and how far the cut would move to it (negative: earlier). */
  nearest_s: number;
  offset_s: number;
  /** The snap_cuts entry that puts the cut on that edge. */
  fix: { item_id: string } & BeatPoint;
  /** Whether the cue's speech is timed word by word. Without word times a sentence is one clause, so a cut at its comma is flagged too. */
  word_times: boolean;
  message: string;
}

export interface SubtitleSyncFlag {
  index: number;
  kind: "crosses_cut" | "dangling_word" | "mid_clause";
  /** The cut it runs over (crosses_cut), or the pause near its end (mid_clause). */
  at_s?: number;
  word?: string;
  /** mid_clause: the words heard just before and just after the pause (up to three each), to break the line between. */
  before?: string;
  after?: string;
  message: string;
}

export interface SyncReport {
  /** Nothing to act on: every cut under narration sits on a pause (after punctuation, with cuts_at punctuation), and no subtitle crosses a cut or breaks badly. */
  clean: boolean;
  /** Where this project lets a cut under speech fall (valryn.json cuts_at). */
  cuts_at: CutBreaks;
  cuts: CutSyncFlag[];
  subtitles: SubtitleSyncFlag[];
  /** Spoken cues whose files have no transcript: their beats are unknown, so cuts under them are not checked. transcribe them. */
  untranscribed: Array<{ cue_id: string; path: string }>;
  /** Spoken cues timed only by segment (transcribed before word times were kept): transcribe({word_times: true}) times them word by word. */
  without_word_times: Array<{ cue_id: string; path: string }>;
}

const at = (seconds: number) => `${seconds.toFixed(2)} s`;

/** The picture cuts that land inside heard speech: inside a clause, or with breaks 'punctuation' anywhere but after a mark. */
export function cutFlags(cuts: PictureCut[], beats: Beat[], breaks: CutBreaks = "pause"): CutSyncFlag[] {
  const runs = beats.flatMap((beat) => runsOf(beat, breaks));
  const pauseRuns = breaks === "pause" ? runs : beats.flatMap((beat) => runsOf(beat));
  const inside = (list: Run[], seconds: number) => list.find((entry) => seconds > entry.start + 1e-3 && seconds < entry.end - 1e-3);
  return cuts.flatMap((cut): CutSyncFlag[] => {
    const run = inside(runs, cut.at_s);
    if (!run) return [];
    const toStart = cut.at_s - run.start,
      toEnd = run.end - cut.at_s;
    const distance = Math.min(toStart, toEnd);
    if (distance <= ON_BEAT_S + 1e-6) return [];
    const point = toStart <= toEnd ? run.first : run.last;
    const nearest = toStart <= toEnd ? run.start : run.end;
    const clause = inside(pauseRuns, cut.at_s);
    const midSentence = !!clause && Math.min(cut.at_s - clause.start, clause.end - cut.at_s) > ON_BEAT_S + 1e-6;
    const kinds: CutSyncFlag["kinds"] = [
      ...(midSentence ? ["mid_sentence" as const] : []),
      ...(distance > BEAT_TOLERANCE_S ? ["off_beat" as const] : []),
      ...(breaks === "punctuation" ? ["not_at_punctuation" as const] : []),
    ];
    const rule = breaks === "punctuation" ? " This project cuts only after punctuation (cuts_at in valryn.json)." : "";
    const beat = beats.find((entry) => entry.cue_id === run.first.cue_id);
    const wordTimes = !!beat?.word_times;
    const hint =
      beat && !wordTimes
        ? ` Its cue is timed by sentence only, so a cut at a comma inside the sentence is flagged too: transcribe({media: "${beat.path}", word_times: true}) times it word by word, and this flag goes if the cut is on a comma.`
        : "";
    return [
      {
        at_s: round(cut.at_s),
        item_id: cut.before.item_id,
        label: cut.before.label,
        next_item_id: cut.after.item_id,
        next_label: cut.after.label,
        cue_id: run.first.cue_id,
        kinds,
        said: run.text,
        nearest_s: round(nearest),
        offset_s: round(nearest - cut.at_s),
        fix: { item_id: cut.before.item_id, ...point },
        word_times: wordTimes,
        message: `The cut from ${cut.before.label} to ${cut.after.label} at ${at(cut.at_s)} lands inside "${run.text}" (${at(run.start)} to ${at(run.end)}), ${distance.toFixed(2)} s from its nearest edge at ${at(nearest)}.${rule} snap_cuts with fix moves it there.${hint}`,
      },
    ];
  });
}

/** Subtitle lines that run over a cut, end on a function word, or end mid-clause with a pause close by. */
export function subtitleFlags(lines: Array<Cue & { index: number }>, cuts: PictureCut[], beats: Beat[]): SubtitleSyncFlag[] {
  const flags: SubtitleSyncFlag[] = [];
  const edges = beats.flatMap((beat) => runsOf(beat)).flatMap((run) => [run.start, run.end]);
  const heard = beats
    .flatMap((beat) =>
      beat.segments.flatMap((segment) =>
        segment.words?.length
          ? segment.words.map((word) => ({ start: word.start_s, end: word.end_s, text: word.word }))
          : [{ start: segment.start_s, end: segment.end_s, text: segment.text }],
      ),
    )
    .sort((x, y) => x.start - y.start);
  const around = (pause: number) => ({
    before: heard
      .filter((word) => word.end <= pause + ON_BEAT_S)
      .slice(-3)
      .map((word) => word.text)
      .join(" "),
    after: heard
      .filter((word) => word.start >= pause - ON_BEAT_S)
      .slice(0, 3)
      .map((word) => word.text)
      .join(" "),
  });
  for (const [position, line] of lines.entries()) {
    const name = `Line ${line.index + 1}`;
    for (const cut of cuts) {
      if (line.start < cut.at_s - CUT_CROSS_S && line.end > cut.at_s + CUT_CROSS_S) {
        flags.push({
          index: line.index,
          kind: "crosses_cut",
          at_s: round(cut.at_s),
          message: `${name} (${at(line.start)} to ${at(line.end)}) runs over the cut at ${at(cut.at_s)}. export_srt({cut: true}) writes lines that keep to the cuts; or split_subtitle at the cut.`,
        });
      }
    }
    const text = line.text.replace(/\s+/g, " ").trim();
    const dangling = danglingWord(text);
    if (dangling)
      flags.push({
        index: line.index,
        kind: "dangling_word",
        word: dangling,
        message: `${name} ends on "${dangling}", which belongs with the words after it. Move it to the next line (update_subtitle_line), or write the subtitles from the cut again.`,
      });
    const next = lines[position + 1];
    if (!/[\p{P}]["'”’)）\]]*$/u.test(text) && next && next.start - line.end < PAUSE_REACH_S) {
      const pause = edges
        .filter((edge) => Math.abs(edge - line.end) > ON_BEAT_S && Math.abs(edge - line.end) <= PAUSE_REACH_S)
        .sort((x, y) => Math.abs(x - line.end) - Math.abs(y - line.end))[0];
      const onEdge = edges.some((edge) => Math.abs(edge - line.end) <= ON_BEAT_S);
      if (pause !== undefined && !onEdge) {
        const cut = cuts.find((entry) => Math.abs(entry.at_s - line.end) < 1e-3);
        const words = around(pause);
        const between = words.before && words.after ? `, between "${words.before}" and "${words.after}"` : "";
        flags.push({
          index: line.index,
          kind: "mid_clause",
          at_s: round(pause),
          ...(words.before ? { before: words.before } : {}),
          ...(words.after ? { after: words.after } : {}),
          message: `${name} ends mid-clause at ${at(line.end)}; the speech pauses at ${at(pause)}${between}.${cut ? ` The picture cut there forces the break: snap the cut to the pause (snap_cuts), then write the subtitles again.` : " Break it there (update_subtitle_line), or write the subtitles from the cut again."}`,
        });
      }
    }
  }
  return flags;
}

/** The whole sync lint of one version of the cut, from its timeline and the project's transcripts. */
export function syncReport(timeline: Pick<Timeline, "items" | "cues" | "subtitles">, scan: ScannedProject): SyncReport {
  const beats = cueBeats(timeline, scan);
  const cuts = pictureCuts(timeline.items);
  const cutsFlagged = cutFlags(cuts, beats, scan.project?.cuts_at ?? "pause");
  const subtitles = timeline.subtitles ? subtitleFlags(timeline.subtitles.lines, cuts, beats) : [];
  return {
    clean: !cutsFlagged.length && !subtitles.length,
    cuts_at: scan.project?.cuts_at ?? "pause",
    cuts: cutsFlagged,
    subtitles,
    untranscribed: beats.filter((beat) => !beat.transcribed).map((beat) => ({ cue_id: beat.cue_id, path: beat.path })),
    without_word_times: beats
      .filter((beat) => beat.transcribed && beat.segments.length && !beat.word_times)
      .map((beat) => ({ cue_id: beat.cue_id, path: beat.path })),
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
    beats: options.words
      ? beats
      : beats.map((beat) => ({ ...beat, segments: beat.segments.map(({ words: _words, ...segment }) => segment) })),
    items: timeline.items.map((item) => {
      const end = item.start_s + item.duration_s;
      const cut = cuts.find((entry) => entry.before.item_id === item.item_id);
      const heard = beats.flatMap((beat) =>
        beat.segments
          .filter((segment) => segment.end_s > item.start_s && segment.start_s < end)
          .map((segment) => ({
            cue_id: beat.cue_id,
            segment: segment.index,
            start_s: segment.start_s,
            end_s: segment.end_s,
            text: segment.text,
          })),
      );
      return {
        item_id: item.item_id,
        label: item.label,
        kind: item.kind,
        start_s: round(item.start_s),
        end_s: round(end),
        cut_s: cut ? round(cut.at_s) : null,
        heard,
      };
    }),
    sync: syncReport(timeline, scan),
  };
}
