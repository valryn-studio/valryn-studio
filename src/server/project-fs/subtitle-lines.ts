import { lineUnits } from "../media/transcript";
import type { Cue } from "./media-helpers";

/*
  Subtitle lines as they fit the picture. Valryn burns subtitles with libass,
  which wraps any line wider than the frame wherever it likes; these helpers
  measure how much fits and break a long subtitle into cards of at most two
  lines before the renderer has to, only between words.
*/

/**
 * How many full-width (Chinese) characters fit on one burned-in line. FFmpeg
 * reads an SRT as a 384 x 288 script, so a font size is in 288ths of the
 * frame's height and the side margins (10 each) in 384ths of its width. A
 * Chinese glyph in Microsoft YaHei advances 0.757 of the font size, as
 * measured on burned frames (12 fit at 1080 x 1920 and size 16, 13 wrap);
 * another font can differ.
 */
export function lineFits(frame: { width: number; height: number }, size: number): number {
  const usable = frame.width * (1 - 20 / 384);
  return Math.max(1, Math.floor(usable / (0.757 * size * (frame.height / 288)) + 1e-6));
}

/** The fastest a subtitle reads, in Chinese characters a second (a Latin letter is half of one). */
export const FASTEST_READ = 10;
/** The shortest and longest a subtitle stays up. */
export const SHORTEST_SUBTITLE_S = 5 / 6;
export const LONGEST_SUBTITLE_S = 7;
/** A line that runs this little over a cut reads as a flash on the new picture. */
export const CUT_OVERHANG_S = 0.25;
/** A subtitle edge this close to a picture cut is moved onto it. */
export const CUT_SNAP_S = 0.3;
/** A subtitle that runs further than this on both sides of a picture cut crosses it. */
export const CUT_CROSS_S = 0.1;
/**
 * The widest a line of Latin script reads well, in Chinese characters (a
 * Latin letter or space is half of one): 42 letters, the broadcast norm. A
 * subtitle without Chinese or Japanese is held to it unless max_chars is given.
 */
export const LATIN_LINE_WIDTH = 21;

// East Asian wide and full-width characters, which take a whole Chinese character's width.
const WIDE = /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|[\u{20000}-\u{3FFFD}]/u;

/** Whether a text holds any wide (Chinese, Japanese, Korean) character; without one it is measured in Latin letters. */
export const hasWideText = (text: string) => WIDE.test(text);

/** A line's width in Chinese characters: a Latin letter, digit or space measures about half of one (0.47 in YaHei). */
export function lineWidth(text: string): number {
  let width = 0;
  for (const character of text) width += WIDE.test(character) ? 1 : 0.5;
  return width;
}

const length = (text: string) => [...text].length;

/** How wide a subtitle's lines are made by default: what fits on the picture, and no wider than reads well for Latin script. */
export function readableWidth(text: string, fits: number): number {
  return WIDE.test(text) ? fits : Math.min(fits, LATIN_LINE_WIDTH);
}

/** Words a Latin line or card never ends on: they belong with the words after them (an article, a preposition, a conjunction, a possessive). */
const FUNCTION_WORDS = new Set(
  (
    "a an the and or but nor so yet for of to in on at by with from into onto upon as than that if because while when where whose " +
    "his her its their our my your this these those which who whom"
  ).split(" "),
);

/** The function word a run of text ends on with no mark after it ("For", "the"), or null. */
export function danglingWord(text: string): string | null {
  const last = text.trim().split(/\s+/).at(-1) ?? "";
  if (/\p{P}$/u.test(last)) return null;
  return FUNCTION_WORDS.has(last.toLowerCase()) ? last : null;
}

/** Abbreviations and initials whose full stop does not end a sentence (Mr., e.g., U.S.). */
const ABBREVIATION =
  /(?:^|[\s“‘(])(?:mr|mrs|ms|dr|prof|st|sr|jr|vs|etc|e\.g|i\.e|no|vol|fig|inc|ltd|co|mt|ft|approx|(?:\p{L}\.)*\p{L})\.$/iu;

/** Whether a Latin word, with its marks, ends a sentence: a full stop that is not an abbreviation's, an ellipsis, ! or ?. */
function latinSentenceEnd(word: string): boolean {
  const bare = word.trim().replace(/["'”’)）\]]+$/u, "");
  if (/[!?…]$/.test(bare) || /\.\.\.$/.test(bare)) return true;
  return /[^.\s]\.$/u.test(bare) && !ABBREVIATION.test(bare);
}

/** Marks that end a sentence where they stand: Chinese and Japanese ones, and a semicolon (a line per sentence keeps the old split there). */
const WIDE_SENTENCE = /[。！？；;…]/u;
const CLOSERS = /[”」』"'’)）\]]/u;

/**
 * A text as its sentences, marks kept: a Chinese or Japanese end mark (or a
 * semicolon) ends one where it stands; a Latin full stop, ! or ? only before
 * a space or the end, so 3.5 and an abbreviation (Mr., U.S.) do not.
 */
export function sentences(text: string): string[] {
  const chars = [...text];
  const found: string[] = [];
  let from = 0;
  for (let at = 0; at < chars.length; at++) {
    const mark = chars[at];
    const wide = WIDE_SENTENCE.test(mark);
    if (!wide && !/[.!?]/.test(mark)) continue;
    let end = at + 1;
    while (end < chars.length && (WIDE_SENTENCE.test(chars[end]) || /[.!?]/.test(chars[end]) || CLOSERS.test(chars[end]))) end++;
    if (!wide && end < chars.length && !/\s/.test(chars[end])) continue;
    if (!wide && !latinSentenceEnd(chars.slice(from, end).join("").split(/\s+/).at(-1) ?? "")) continue;
    found.push(chars.slice(from, end).join("").trim());
    from = end;
    at = end - 1;
  }
  found.push(chars.slice(from).join("").trim());
  return found.filter(Boolean);
}

/**
 * A text cut in two after its `count`th spoken unit (`lineUnits`), between
 * words, the marks after that unit kept on the first part; null when no break
 * between words falls there.
 */
export function splitAtUnit(text: string, count: number): [string, string] | null {
  const chars = [...text];
  const total = lineUnits(text).length;
  let found: number | null = null;
  for (let at = 1; at < chars.length; at++) {
    if (!(/\s/.test(chars[at - 1]) || WIDE.test(chars[at]) || WIDE.test(chars[at - 1]))) continue;
    const rest = chars.slice(at).join("");
    const units = lineUnits(chars.slice(0, at).join("")).length;
    if (units > count) break;
    if (units === count && lineUnits(rest).length === total - count && !/^\p{P}/u.test(rest.trim())) found = at;
  }
  if (found === null) return null;
  const before = chars.slice(0, found).join("").trim(),
    after = chars.slice(found).join("").trim();
  return before && after ? [before, after] : null;
}

/** Marks that close what came before them: a line never starts with one. */
const CLOSING = /^[，、,；;：:。！？!?…”」』’)）》〉】\]}.·—–\-~～]+$/u;
/** Marks that open what comes after them: a line never ends with one. */
const OPENING = /^[“「『‘(（《〈【[{]+$/u;
/** Chinese particles that belong to the word before them (跑了, 光着, 极旧的): a line never starts with one. */
const PARTICLE = /^[的了着过地得吗呢吧啊呀么嘛]$/u;
const CLAUSE_END = /[，、,；;：:—]\s*$/u;
const SENTENCE_END = /[。！？!?…][”」』’"')）]*\s*$/u;
/** A word ending in 的 modifies what follows it: a line that ends there splits 极旧的 from 煤油灯. */
const MODIFIER_END = /的[\s，、]*$/u;

interface Atom {
  text: string;
  clause: boolean;
  sentence: boolean;
}

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

/**
 * A text as the pieces a line may break between: words (Chinese ones from the
 * runtime's dictionary segmenter), each holding the marks that close it and
 * the space after it, and opening marks held with the word they open. A word
 * longer than a whole line is broken into its characters.
 */
function atoms(text: string, max: number): Atom[] {
  const words: string[] = [];
  let opening = "";
  let previous = "";
  for (const { segment } of segmenter.segment(text)) {
    const straight = segment === '"' || segment === "'";
    const opens = OPENING.test(segment) || (straight && (!previous || /\s$/.test(previous)));
    if (/^\s+$/.test(segment) || (!opens && (CLOSING.test(segment) || straight || (PARTICLE.test(segment) && !/\s$/.test(previous))))) {
      if (words.length) words[words.length - 1] += segment;
      else opening += segment.trim();
    } else if (opens) opening += segment;
    // A hyphenated compound (graphics-chip) is one word: no line breaks after its hyphen.
    else if (!opening && words.length && /\p{L}[-‐]$/u.test(words[words.length - 1])) words[words.length - 1] += segment;
    else {
      words.push(opening + segment);
      opening = "";
    }
    previous = segment;
  }
  if (opening) words.length ? (words[words.length - 1] += opening) : words.push(opening);
  return words
    .flatMap((word) => (lineWidth(word.trim()) > max ? splitWord(word) : [word]))
    .map((word) => ({
      text: word,
      clause: CLAUSE_END.test(word),
      sentence: SENTENCE_END.test(word) || (!WIDE.test(word) && latinSentenceEnd(word)),
    }));
}

/** A word too long for a line, as its characters, closing marks kept on the one before. */
function splitWord(word: string): string[] {
  const parts: string[] = [];
  for (const character of word) {
    if (parts.length && (CLOSING.test(character) || /\s/.test(character))) parts[parts.length - 1] += character;
    else parts.push(character);
  }
  return parts;
}

const join = (pieces: Atom[]) =>
  pieces
    .map((piece) => piece.text)
    .join("")
    .trim();
/** A run's width on a line, in Chinese characters (lineWidth), so a Latin subtitle fits as many letters as the picture holds. */
const size = (pieces: Atom[]) => lineWidth(join(pieces));

/** The shortest a line or card may be, so a break never strands a word or two. */
const least = (max: number) => Math.max(3, Math.floor(max / 4));

/**
 * Where to break `pieces`, from `candidates` (break points into them): the
 * one `measure` ranks best, preferring one after a sentence's end, then after
 * a clause's, among those that leave both sides at least `floor` long.
 */
function choose(pieces: Atom[], candidates: number[], floor: number, measure: (at: number) => number): number | null {
  if (!candidates.length) return null;
  const best = (from: number[]) => from.reduce((x, y) => (measure(y) < measure(x) ? y : x));
  const after = (test: (piece: Atom) => boolean) =>
    candidates.filter((at) => test(pieces[at - 1]) && size(pieces.slice(0, at)) >= floor && size(pieces.slice(at)) >= floor);
  const sentence = after((piece) => piece.sentence);
  if (sentence.length) return best(sentence);
  const clause = after((piece) => piece.clause);
  return best(clause.length ? clause : candidates);
}

/** Break points into `pieces` that leave both sides at least `floor` long, or every one when none does. */
const unstranded = (pieces: Atom[], candidates: number[], floor: number) => {
  const kept = candidates.filter((at) => size(pieces.slice(0, at)) >= floor && size(pieces.slice(at)) >= floor);
  return kept.length ? kept : candidates;
};

/** A one-character Chinese word, with any particle and marks it holds. */
const LONE_CHARACTER = /^\p{Script=Han}[的了着过地得吗呢吧啊呀么嘛]?[^\p{L}\p{N}]*$/u;

/**
 * How much worse than even a line break between `before` and `after` reads,
 * in characters: after 的 it splits a modifier from its noun, and between two
 * one-character words it most likely splits a word the dictionary does not
 * know (晕开, 才用).
 */
const breakCost = (before: Atom, after: Atom | undefined) => (MODIFIER_END.test(before.text) ? 3 : 0) + (splitsWord(before, after) ? 4 : 0);
/** How much worse a break after a function word reads (a line or card ending on "For" or "the"): `weight` characters. */
const danglingCost = (before: Atom, weight: number) => (!before.clause && !before.sentence && danglingWord(before.text) ? weight : 0);
const splitsWord = (before: Atom, after: Atom | undefined) =>
  !!after && LONE_CHARACTER.test(before.text.trim()) && LONE_CHARACTER.test(after.text.trim()) && !before.clause && !before.sentence;

/**
 * Where a card breaks into its two lines: 0 when it is one line, null when it
 * does not fit in two. `whole` also refuses a break that most likely splits a
 * word, so a subtitle that fits two lines only that way becomes two cards.
 */
function lineBreak(pieces: Atom[], max: number, whole = false): number | null {
  const total = size(pieces);
  if (total <= max) return 0;
  const fits = [...pieces.keys()]
    .slice(1)
    .filter(
      (at) => size(pieces.slice(0, at)) <= max && size(pieces.slice(at)) <= max && !(whole && splitsWord(pieces[at - 1], pieces[at])),
    );
  // Even lines, the top one a little longer when they cannot be equal; a clause mark wins where it leaves each line a quarter of the card.
  return choose(
    pieces,
    unstranded(pieces, fits, least(max)),
    total / 4,
    (at) => Math.abs(2 * size(pieces.slice(0, at)) - total - 0.5) + breakCost(pieces[at - 1], pieces[at]) + danglingCost(pieces[at - 1], 2),
  );
}

/** A card's text as one line, or two lines of at most `max` broken between words; null when it does not fit in two. */
function twoLines(pieces: Atom[], max: number): string | null {
  const at = lineBreak(pieces, max, true) ?? lineBreak(pieces, max);
  return at === null ? null : at === 0 ? join(pieces) : `${join(pieces.slice(0, at))}\n${join(pieces.slice(at))}`;
}

/** How badly a card reads inside, in characters: its two lines broken mid-clause, worse after 的. */
function cardCost(pieces: Atom[], max: number): number {
  const at = lineBreak(pieces, max, true) ?? lineBreak(pieces, max);
  if (!at) return 0;
  const piece = pieces[at - 1];
  return piece.clause || piece.sentence ? 0 : 4 + breakCost(piece, pieces[at]);
}

/**
 * A subtitle as cards of at most two lines, each at most `max` wide in
 * Chinese characters (`lineWidth`: a Latin letter or space is half of one),
 * each line broken between words, never before a closing mark or after an
 * opening one, nor before a particle (了, 着, 的) or after a 的 where another
 * break balances nearly as well. A long subtitle breaks into cards at a
 * sentence's end, else a clause's, else where the cards come out even, and
 * prefers cards whose two lines break at a clause; no card or line is left
 * with only a word or two, nor ends on a function word ("for", "the") where
 * another break reads nearly as well. With `units` (the time each of the
 * line's spoken units, `lineUnits`, is said, as aligned from a transcript)
 * each card lasts from its first word to its last; otherwise its share of the
 * subtitle's time by length.
 */
export function breakCue(line: Cue, max: number, units?: Array<{ from: number; to: number }>): Cue[] {
  let rest = atoms(line.text.trim(), max);
  const cards: string[] = [];
  while (rest.length && lineBreak(rest, max, true) === null) {
    // It does not fit one card, so it takes at least two, even when its length would fill exactly one.
    const count = Math.max(2, Math.ceil(size(rest) / (2 * max)));
    const target = size(rest) / count;
    const fitting = (whole: boolean) => {
      const found: number[] = [];
      for (let at = 1; at < rest.length && lineBreak(rest.slice(0, at), max) !== null; at++) {
        if (!whole || (lineBreak(rest.slice(0, at), max, true) !== null && !splitsWord(rest[at - 1], rest[at]))) found.push(at);
      }
      return found;
    };
    // Cards whose lines and edges keep every word whole, when there are any.
    const whole = fitting(true);
    const fits = whole.length ? whole : fitting(false);
    // A subtitle that fits one card only by splitting a word is still one card when no two cards do better.
    if (!whole.length && lineBreak(rest, max) !== null) break;
    // Cards end at a sentence's or clause's end once they hold half a line, come out even, and read well inside and across the break.
    const at =
      choose(
        rest,
        unstranded(rest, fits, least(max)),
        max / 2,
        (at) =>
          Math.abs(size(rest.slice(0, at)) - target) +
          cardCost(rest.slice(0, at), max) +
          breakCost(rest[at - 1], rest[at]) +
          danglingCost(rest[at - 1], 6),
      ) ?? 1;
    cards.push(twoLines(rest.slice(0, at), max) ?? join(rest.slice(0, at)));
    rest = rest.slice(at);
  }
  if (rest.length) cards.push(twoLines(rest, max) ?? join(rest));
  const counts = cards.map((card) => lineUnits(card).length);
  if (units?.length && counts.every((count) => count > 0) && counts.reduce((sum, count) => sum + count, 0) === units.length) {
    let next = 0;
    return cards.map((text, index) => {
      const said = units.slice(next, (next += counts[index]));
      return { start: said[0].from, end: Math.max(said[0].from, ...said.map((unit) => unit.to)), text };
    });
  }
  const total = cards.reduce((sum, card) => sum + length(card.replace(/\n/g, "")), 0);
  let at = line.start;
  return cards.map((text) => {
    const span = ((line.end - line.start) * length(text.replace(/\n/g, ""))) / total;
    const cue = { start: at, end: at + span, text };
    at += span;
    return cue;
  });
}
