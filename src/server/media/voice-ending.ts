import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ffmpegPath } from "./ffmpeg";
import { cachedProbe } from "./probe-cache";

const run = promisify(execFile);

/*
  Whether a voice stopped before its file ends stops in a pause, or while it is
  still speaking or dying away. The sound's level decides: transcripts end a
  word up to half a second early (measured on real narration), so a word time
  alone would pass a cut through its last syllable. Word times are used where
  the level cannot tell: a voice over a crowd or music, and a short dip that is
  either the gap before the next word or a stop inside this one.

  The bounds below were set on every shortened voice cue of a real film, five of
  which its user heard as cut off: those five sound on for 0.08 s and more past
  their end, the lines trimmed in a pause for 0.05 s at most.
*/

/** One level per this many seconds, each over LEVEL_WINDOW_S: a voice dying away creaks, and a shorter window falls between its pulses. */
export const LEVEL_STEP_S = 0.01;
const LEVEL_WINDOW_S = 0.04;
const RATE = 16_000;
/** How much sound before the end sets the voice's own level and its background's, and how far past it a pause is looked for. */
const BEFORE_S = 10;
const AFTER_S = 8;
/** Sound this far under the voice's level is no longer heard as voice... */
const QUIET_UNDER_DB = 25;
/** ...nor is sound this close to its background. */
const OVER_FLOOR_DB = 6;
/** Closer than this to its background, a voice's level cannot tell speech from it. */
const CLEAR_DB = 15;
/** A file quieter than this has no voice to cut. */
const SILENT_DBFS = -55;
/** Quiet this long is a pause; the stops inside words are shorter. */
const PAUSE_S = 0.15;
/** A dip this long is a pause too, where the transcript starts the next word within NEXT_WORD_S of its end. */
const DIP_S = 0.05;
const NEXT_WORD_S = 0.1;
/** Louder than quiet for no longer than this inside a pause is a click or a lip, not speech: the level window stretches one to its own length. */
const TICK_S = LEVEL_WINDOW_S;
/** A cue that runs no further than this past a pause still ends in it. */
const NEXT_WORD_IN_S = 0.03;
/** A voice that sounds on for this long past the end is cut off. */
const HEARD_S = 0.07;
/** How early a transcript may end a word: within the first a word may still sound; after the second it is over. */
const WORD_RUNS_ON_S = 0.1;
const WORD_IS_OVER_S = 0.3;
/** Cue lengths are kept to this. */
const LENGTH_STEP_S = 0.1;
/** A decoded file may be this much shorter than its stated length (an MP3's padding). */
const PADDING_S = 0.1;

export interface VoiceEnding {
  cut_off: boolean;
  /** For a voice cut off, the cue length that ends it in the next pause; null when no pause follows within reach. */
  duration_s: number | null;
}

export interface VoiceSpan {
  /** Where the cue starts and stops in its file, and how long the file is. */
  in_s: number;
  end_s: number;
  file_s: number;
  fade_out_s?: number;
  /** A voice recorded alone (narration): sound that never drops is a line without a pause, not a loud background. */
  alone?: boolean;
  /** The file's heard words on its own clock, when its transcript times them. */
  words?: Array<{ start_s: number; end_s: number }>;
}

/** The levels (dBFS) of a stretch of a file, LEVEL_STEP_S apart, from `from_s`. */
export interface Levels {
  from_s: number;
  levels: number[];
}

/** How a voice's end sounds; null when neither its level nor its words can tell. */
export function judgeEnding(span: VoiceSpan, { from_s, levels }: Levels): VoiceEnding | null {
  if (!levels.length) return null;
  const sorted = [...levels].sort((x, y) => x - y);
  const speech = sorted[Math.floor(sorted.length * 0.95)];
  const floor = sorted[Math.floor(sorted.length * 0.1)];
  if (speech < SILENT_DBFS) return { cut_off: false, duration_s: null };
  const clear = speech - floor >= CLEAR_DB;
  if (!clear && !span.alone) return byWords(span);

  const frames = (seconds: number) => Math.round(seconds / LEVEL_STEP_S);
  const at = frames(span.end_s - from_s);
  const quietBelow = Math.max(speech - QUIET_UNDER_DB, clear ? floor + OVER_FLOOR_DB : -Infinity);
  const starts = (span.words ?? []).map((word) => word.start_s);
  const reachesEnd = from_s + levels.length * LEVEL_STEP_S >= span.file_s - PADDING_S;
  const pauses = quietRuns(levels, quietBelow).filter(({ from, to }) => {
    if (to - from >= frames(PAUSE_S) || (reachesEnd && to === levels.length)) return true;
    const ends_s = from_s + to * LEVEL_STEP_S;
    return to - from >= frames(DIP_S) && starts.some((start) => Math.abs(start - ends_s) <= NEXT_WORD_S);
  });
  const ahead = pauses.filter((pause) => pause.to >= at - frames(NEXT_WORD_IN_S));
  if (ahead.length ? ahead[0].from - at < frames(HEARD_S) : at >= levels.length) return { cut_off: false, duration_s: null };
  for (const pause of ahead) {
    const last = pause.to === levels.length && reachesEnd;
    const duration_s = lengthInside(
      span,
      from_s + pause.from * LEVEL_STEP_S,
      last ? Infinity : from_s + pause.to * LEVEL_STEP_S,
      span.fade_out_s ?? 0,
    );
    if (duration_s !== null) return { cut_off: true, duration_s };
  }
  return { cut_off: true, duration_s: reachesEnd ? lengthInside(span, span.file_s, Infinity, 0) : null };
}

/** The stretches at or under a level, a tick inside one left in it. `to` is the first frame after. */
function quietRuns(levels: number[], quietBelow: number): Array<{ from: number; to: number }> {
  const runs: Array<{ from: number; to: number }> = [];
  for (let index = 0; index < levels.length; index++) {
    if (levels[index] > quietBelow) continue;
    const last = runs[runs.length - 1];
    if (last && index - last.to <= Math.round(TICK_S / LEVEL_STEP_S)) last.to = index + 1;
    else runs.push({ from: index, to: index + 1 });
  }
  return runs;
}

/** The ending by the transcript alone, its word ends taken as early. */
function byWords(span: VoiceSpan): VoiceEnding | null {
  const words = [...(span.words ?? [])].sort((x, y) => x.start_s - y.start_s);
  if (!words.length) return null;
  const cut = words.findIndex((word) => word.start_s < span.end_s && span.end_s < word.end_s + WORD_RUNS_ON_S);
  if (cut < 0) return { cut_off: false, duration_s: null };
  for (let index = cut; index < words.length; index++) {
    const over = words[index].end_s;
    const next = words[index + 1]?.start_s ?? Infinity;
    if (next - over < PAUSE_S) continue;
    const duration_s = lengthInside(span, over + WORD_RUNS_ON_S, next, WORD_IS_OVER_S - WORD_RUNS_ON_S);
    if (duration_s !== null) return { cut_off: true, duration_s };
  }
  return { cut_off: true, duration_s: null };
}

/** The shortest cue length that ends inside a pause and leaves its fade after the voice, or the longest that fits; null when none does. */
function lengthInside(span: VoiceSpan, from: number, to: number, fade: number): number | null {
  const steps = (seconds: number) => (seconds - span.in_s) / LENGTH_STEP_S;
  const first = Math.ceil(steps(from) - 1e-6);
  const last = Math.floor(steps(to) + 1e-6);
  if (first > last) return null;
  return Math.round(Math.min(last, Math.ceil(steps(from + fade) - 1e-6))) / Math.round(1 / LENGTH_STEP_S);
}

/** How a voice sounds where a cue stops it, its levels measured once per file version and place. */
export async function voiceEnding(file: string, span: VoiceSpan): Promise<VoiceEnding | null> {
  const from_s = Math.max(0, span.in_s, span.end_s - BEFORE_S);
  const to_s = Math.min(span.file_s, span.end_s + AFTER_S);
  const kind = `voice-levels:${Math.round(from_s * 1000)}:${Math.round(to_s * 1000)}`;
  const levels = await cachedProbe(kind, file, (absolute) => measureLevels(absolute, from_s, to_s - from_s));
  return judgeEnding(span, { from_s, levels });
}

async function measureLevels(file: string, from_s: number, duration_s: number): Promise<number[]> {
  const { stdout } = await run(
    ffmpegPath(),
    [
      ...["-v", "error", "-ss", String(from_s), "-t", String(duration_s), "-i", file],
      ...["-vn", "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-"],
    ],
    { encoding: "buffer", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const samples = Math.floor(stdout.length / 2);
  const step = RATE * LEVEL_STEP_S;
  const beside = (RATE * (LEVEL_WINDOW_S - LEVEL_STEP_S)) / 2;
  const levels: number[] = [];
  for (let start = 0; start + step <= samples; start += step) {
    const from = Math.max(0, start - beside);
    const to = Math.min(samples, start + step + beside);
    let sum = 0;
    for (let index = from; index < to; index++) sum += (stdout.readInt16LE(index * 2) / 32768) ** 2;
    levels.push(Math.round(100 * Math.log10(sum / (to - from) + 1e-10)) / 10);
  }
  return levels;
}
