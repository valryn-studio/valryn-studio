/*
  What a recognizer heard in a file, and how it compares with a shot's
  written line. Everything here is text handling: the recognizer (whisper.cpp
  on this machine) hands over timed segments, and
  the comparison is letters and counts. Nothing scores a take, and nothing
  here reads or changes a prompt.
*/

import { pinyin } from "pinyin-pro";

/** One word as the recognizer timed it, on the file's own clock, with the punctuation written after it. */
export interface TranscriptWord {
  word: string;
  start_s: number;
  end_s: number;
}

export interface TranscriptSegment {
  start_s: number;
  end_s: number;
  text: string;
  /** Its words with their own times, where the recognizer timed them (transcripts made before word times have none; a segment is then timed as a whole). */
  words?: TranscriptWord[];
  /** The recognizer's mean probability for the segment's words (0 to 1), where it reports one; low on noise mistaken for speech. */
  confidence?: number;
}

/** A file's transcript, as its sidecar keeps it (`transcript`, format.ts). */
export interface Transcript {
  /** The spoken words, segments joined. Empty when no speech was heard. */
  text: string;
  /** The recognizer's language code (en, zh, ...); null when no speech was heard. */
  language: string | null;
  has_speech: boolean;
  segments: TranscriptSegment[];
  /** What the recognizer noted that is not speech, such as "music". A hint only: it is not a music detector, and silence here does not mean the file has no music. */
  non_speech_notes: string[];
  /**
   * Its word times are on the file's own clock. Transcripts made before
   * they were mapped back from whisper.cpp's voice-only clock lack it: their
   * word and segment times run early, up to seconds, so their words are not
   * used (transcribe with word_times: true makes it again).
   */
  words_on_file_clock?: boolean;
  provider: string;
  model: string;
  created_at: string;
}

// A recognizer writes sounds it does not transcribe as *music*, [Music], (applause) or between ♪ signs.
const NOTE = /\*([^*]+)\*|\[([^\]]+)\]|\(([^)]+)\)|（([^）]+)）|【([^】]+)】|♪+([^♪]*)♪*/gu;

const letters = (text: string) => /[\p{L}\p{N}]/u.test(text);

/** Timed segments made into a transcript: annotations set apart, empty segments dropped. */
export function buildTranscript(
  heard: { segments: TranscriptSegment[]; language: string | null },
  made: { provider: string; model: string },
): Transcript {
  const notes = new Set<string>();
  const segments: TranscriptSegment[] = [];
  for (const segment of heard.segments) {
    const spoken = segment.text
      .replace(NOTE, (...match) => {
        const note = (match.slice(1, 7).find((group) => typeof group === "string" && group.trim()) as string | undefined)
          ?.trim()
          .toLowerCase();
        if (note) notes.add(note);
        return " ";
      })
      .replace(/\s+/g, " ")
      .trim();
    if (!letters(spoken)) continue;
    // A note's own words ([Music]) are not speech either.
    const words = (segment.words ?? [])
      .filter((word) => letters(word.word.replace(NOTE, " ")) && !/^[[(（【*♪]/u.test(word.word))
      .map((word) => ({ word: word.word, start_s: round(word.start_s), end_s: round(word.end_s) }));
    segments.push({
      start_s: round(segment.start_s),
      end_s: round(segment.end_s),
      text: spoken,
      ...(segment.confidence !== undefined ? { confidence: round(segment.confidence) } : {}),
      ...(words.length ? { words } : {}),
    });
  }
  const text = joinSegments(segments.map((segment) => segment.text));
  return {
    text,
    language: segments.length ? heard.language : null,
    has_speech: segments.length > 0,
    segments,
    non_speech_notes: [...notes],
    words_on_file_clock: true,
    provider: made.provider,
    model: made.model,
    created_at: new Date().toISOString(),
  };
}

const round = (seconds: number) => Math.round(seconds * 100) / 100;

const HAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Segments as one line: a space between them, except where both sides are written without spaces (Chinese, Japanese). */
function joinSegments(parts: string[]): string {
  return parts.reduce((line, part) => (!line ? part : HAN.test(line.at(-1)!) && HAN.test(part[0]) ? line + part : `${line} ${part}`), "");
}

/**
 * A line as the units compared: case, punctuation and spacing dropped, width
 * folded (NFKC), then each Chinese or Japanese character on its own and every
 * other run of letters and digits as one word.
 */
export function lineUnits(text: string): string[] {
  const folded = text.normalize("NFKC").toLowerCase().replace(/['’]/g, "");
  return folded.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}]+/gu) ?? [];
}

/*
  What Whisper is known to write over silence, music or applause: the closing
  lines of the subtitled videos it learned from. A segment that holds one is
  set apart from the speech, so it neither counts as a stray voice nor stands
  in for a spoken line. Each is compared as lineUnits.
*/
const STOCK_PHRASES = [
  "谢谢观看",
  "感谢观看",
  "谢谢大家观看",
  "谢谢收看",
  "字幕志愿者",
  "中文字幕",
  "字幕由",
  "请不吝点赞",
  "订阅转发",
  "打赏支持",
  "明镜与点点",
  "优优独播剧场",
  "thank you for watching",
  "thanks for watching",
  "amara org",
  "please subscribe",
  "like and subscribe",
  "ご視聴ありがとうございました",
].map((phrase) => lineUnits(phrase).join(" "));

/** A heard segment that holds one of Whisper's stock phrases rather than speech. */
export function isStockPhrase(text: string): boolean {
  const units = ` ${lineUnits(text).join(" ")} `;
  return STOCK_PHRASES.some((phrase) => units.includes(` ${phrase} `));
}

/** A transcript's segments less Whisper's stock phrases: what was spoken, as far as text can tell. Words whose times are not on the file's clock are left out. */
export function heardSegments(
  transcript: Pick<Transcript, "segments" | "has_speech" | "words_on_file_clock"> | null | undefined,
): TranscriptSegment[] {
  if (!transcript?.has_speech) return [];
  const spoken = transcript.segments.filter((segment) => !isStockPhrase(segment.text));
  return transcript.words_on_file_clock ? spoken : spoken.map(({ words: _words, ...segment }) => segment);
}

/** Units as they sound: each Chinese character as its pinyin without tones (read in the context of its run), anything else as it is. */
function soundUnits(units: string[]): string[] {
  const out: string[] = [];
  let run = "";
  const flush = () => {
    if (run) out.push(...pinyin(run, { toneType: "none", type: "array", v: true }));
    run = "";
  };
  for (const unit of units) {
    if (/^\p{Script=Han}$/u.test(unit)) run += unit;
    else {
      flush();
      out.push(unit);
    }
  }
  flush();
  return out;
}

/** How many times `line` occurs in `heard`, unit for unit, without overlap. */
function occurrences(heard: string[], line: string[]): number {
  if (!line.length) return 0;
  let count = 0;
  for (let at = 0; at + line.length <= heard.length;) {
    if (line.every((unit, index) => heard[at + index] === unit)) {
      count++;
      at += line.length;
    } else at++;
  }
  return count;
}

/** Which of `expected` and `heard` are not in their longest common run of units, in order. */
function difference(expected: string[], heard: string[]): { missing: string[]; extra: string[] } {
  const rows = expected.length + 1,
    columns = heard.length + 1;
  const table = new Uint16Array(rows * columns);
  for (let row = expected.length - 1; row >= 0; row--) {
    for (let column = heard.length - 1; column >= 0; column--) {
      table[row * columns + column] =
        expected[row] === heard[column]
          ? table[(row + 1) * columns + column + 1] + 1
          : Math.max(table[(row + 1) * columns + column], table[row * columns + column + 1]);
    }
  }
  const missing: string[] = [],
    extra: string[] = [];
  let row = 0,
    column = 0;
  while (row < expected.length && column < heard.length) {
    if (expected[row] === heard[column]) {
      row++;
      column++;
    } else if (table[(row + 1) * columns + column] >= table[row * columns + column + 1]) missing.push(expected[row++]);
    else extra.push(heard[column++]);
  }
  return { missing: [...missing, ...expected.slice(row)], extra: [...extra, ...heard.slice(column)] };
}

export interface LineCheck {
  /** The shot's written dialogue, lines joined; null when the shot has none. */
  expected: string | null;
  heard: string;
  /** Heard and written are the same once case, punctuation and spacing are dropped. */
  matches: boolean;
  /**
   * For a line with Chinese: heard and written sound the same, each character
   * read as its pinyin without tones, so a recognizer's homophone (笑谷 for
   * 啸谷) still matches; null for a line without Chinese.
   */
  matches_by_sound: boolean | null;
  /** Heard segments set apart as Whisper's stock phrases over silence (谢谢观看, "Thanks for watching"), not counted as speech. */
  stock_phrases: string[];
  /** Speech was heard in a shot whose shot.json has no dialogue. */
  speech_without_dialogue: boolean;
  /** The shot has dialogue and no speech was heard. */
  dialogue_not_heard: boolean;
  /** A written line was heard more than once. */
  line_repeated: boolean;
  lines: Array<{ speaker: string; text: string; times_heard: number }>;
  /** Written words (Chinese: characters) that were not heard, and heard ones that are not written, in order. */
  words_missing: string[];
  words_extra: string[];
  /**
   * Where the written dialogue has all been heard, in order: the end of the
   * segment that holds its last word (a segment's end, so words heard after it
   * in that same segment are included). A take's out_s to cut after the line;
   * null until every written word is heard.
   */
  line_end_s: number | null;
  /** A heard segment starts after line_end_s: speech beyond the written line. */
  speech_after_line: boolean;
}

/** The end of the first heard segment by which every written unit has been heard in order; null when some never is. */
function lineEndS(expected: string[], spoken: TranscriptSegment[]): number | null {
  if (!expected.length) return null;
  let next = 0;
  for (const segment of spoken) {
    for (const unit of lineUnits(segment.text)) {
      if (unit === expected[next]) next++;
      if (next === expected.length) return segment.end_s;
    }
  }
  return null;
}

/**
 * A shot's written dialogue beside what was heard in one of its files. The
 * comparison is exact per unit (lineUnits), so a recognizer's own slip (a
 * homophone, a number written out) shows as a missing and an extra word, and
 * `matches_by_sound` compares Chinese by pinyin: read `heard` beside
 * `expected` before deciding anything. Whisper's stock phrases over silence
 * are set apart before anything is compared.
 */
export function checkLine(
  dialogue: Array<{ speaker: string; text: string }>,
  transcript: Pick<Transcript, "text" | "has_speech" | "segments">,
): LineCheck {
  const written = dialogue.filter((line) => lineUnits(line.text).length);
  const spoken = heardSegments(transcript);
  const stock = transcript.has_speech
    ? transcript.segments.filter((segment) => isStockPhrase(segment.text)).map((segment) => segment.text)
    : [];
  const heard = lineUnits(stock.length ? joinSegments(spoken.map((segment) => segment.text)) : transcript.text);
  const lines = written.map((line) => ({ speaker: line.speaker, text: line.text, times_heard: occurrences(heard, lineUnits(line.text)) }));
  const expected = written.flatMap((line) => lineUnits(line.text));
  const { missing, extra } = difference(expected, heard);
  const chinese = expected.some((unit) => /^\p{Script=Han}$/u.test(unit));
  const sounds = (units: string[]) => soundUnits(units).join(" ");
  const lineEnd = lineEndS(expected, spoken);
  return {
    expected: written.length ? joinSegments(written.map((line) => line.text.trim())) : null,
    heard: transcript.text,
    matches: written.length > 0 && missing.length === 0 && extra.length === 0,
    matches_by_sound: chinese ? sounds(expected) === sounds(heard) : null,
    stock_phrases: stock,
    speech_without_dialogue: !written.length && spoken.length > 0,
    dialogue_not_heard: written.length > 0 && !spoken.length,
    line_repeated: lines.some((line) => line.times_heard > 1),
    lines,
    words_missing: missing,
    words_extra: extra,
    line_end_s: lineEnd,
    speech_after_line: lineEnd !== null && spoken.some((segment) => segment.start_s >= lineEnd),
  };
}
