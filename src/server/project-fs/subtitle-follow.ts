import { lineUnits } from "../media/transcript";
import { FILM_FPS } from "./film-fps";
import type { Cue } from "./media-helpers";
import type { Timeline, TimelineCue, TimelineItem } from "./cut";

/*
  Subtitle lines follow what they belong to. Nothing is stored for it: a line
  belongs to the narration or dialogue cue playing under it, else to the
  picture item it is over, read from the cut as it was before an edit. After
  the edit each line goes where its owner went, on the owner's own clock, so a
  moved cue, a trim, a speed or a reorder carries its lines.
*/

const FRAME = 1 / FILM_FPS;
const snap = (seconds: number) => Math.round(seconds * FILM_FPS) / FILM_FPS;
/** A line may start this far before the cut it belongs after. */
const LEAD = 2 * FRAME + 1e-6;

export type SpokenCue = Pick<TimelineCue, "id" | "kind" | "path" | "start_s" | "play_s" | "in_s" | "language" | "text">;

export const isSpoken = (cue: Pick<TimelineCue, "kind">) => cue.kind === "narration" || cue.kind === "dialogue";

/** What is said in the cut, for telling whose a line is. */
export interface Speech {
  /** What each shot item with a spoken line says, by item id. */
  items: Map<string, string>;
  /** A cue's words, when they are known. */
  cue: (cue: SpokenCue) => string | undefined;
}

type Placement = Pick<Timeline, "items" | "cues" | "total_s">;

const says = (words: string[], text: string | undefined) =>
  !!text && words.length > 0 && ` ${lineUnits(text).join(" ")} `.includes(` ${words.join(" ")} `);

/** When a line starts, for finding what plays under it: a little into it, so one a frame early is not the shot before's. */
const under = (line: Cue) => line.start + Math.min(LEAD, (line.end - line.start) / 2);

function itemUnder(line: Cue, items: TimelineItem[]): TimelineItem | null {
  const at = under(line);
  return items.filter((item) => item.start_s <= at && at < item.start_s + item.duration_s).at(-1) ?? null;
}

/**
 * The owner of a line in the subtitles of `languages`. Where a cue and a
 * spoken shot both play under it, the shot owns it when only the shot says its
 * words; otherwise the cue does.
 */
export function ownerOf(
  line: Cue,
  timeline: Placement,
  languages: Array<string | null>,
  speech: Speech,
): { cue: SpokenCue } | { item: TimelineItem } | null {
  const at = under(line);
  const item = itemUnder(line, timeline.items);
  const cues = timeline.cues.filter(
    (cue) =>
      isSpoken(cue) &&
      (!cue.language || languages.includes(null) || languages.includes(cue.language)) &&
      cue.start_s <= at &&
      at < cue.start_s + cue.play_s,
  );
  const words = lineUnits(line.text);
  const cue = cues.find((entry) => says(words, speech.cue(entry))) ?? cues[0];
  if (cue && item?.item_id && !says(words, speech.cue(cue)) && says(words, speech.items.get(item.item_id))) return { item };
  return cue ? { cue } : item ? { item } : null;
}

/** A stretch of a file on the film: where it starts and how long it plays, where in the file it starts, and its speed. */
interface Span {
  start: number;
  play: number;
  from: number;
  speed: number;
}

function itemSpan(item: TimelineItem): Span {
  const edit = item.edit as { in_s?: number; speed?: number; freeze_s?: number };
  return { start: item.start_s, play: item.duration_s - (edit.freeze_s ?? 0), from: edit.in_s ?? 0, speed: edit.speed ?? 1 };
}
const cueSpan = (cue: SpokenCue): Span => ({ start: cue.start_s, play: cue.play_s, from: cue.in_s ?? 0, speed: 1 });

const shifted = (line: Cue, delta: number): Cue => {
  if (Math.abs(delta) < 1e-6) return line;
  const start = Math.max(0, snap(line.start + delta));
  return { ...line, start, end: snap(start + (line.end - line.start)) };
};

/** Whether the file's part that played still plays whole, at the same speed. */
const whole = (was: Span, now: Span) => Math.abs(was.from - now.from) < 1e-6 && was.speed === now.speed && now.play >= was.play - FRAME / 2;

/** A line at the same place in the file on another stretch of it, cut to what plays; null when nearly none of it does. */
function carried(line: Cue, was: Span, now: Span): Cue | null {
  const film = (at: number) => now.start + (was.from + (at - was.start) * was.speed - now.from) / now.speed;
  const start = film(line.start),
    end = film(line.end);
  const ends = now.start + now.play;
  if (end <= now.start + FRAME || start >= ends - FRAME) return null;
  // Only an end that lost film is cut there; a line that ran past its owner before still may.
  const losesHead = now.from > was.from + 1e-6;
  const losesTail = now.from + now.play * now.speed < was.from + was.play * was.speed - 1e-6;
  return {
    ...line,
    start: snap(losesHead ? Math.max(now.start, start) : Math.max(0, start)),
    end: snap(losesTail ? Math.min(ends, end) : end),
  };
}

/** A line whose owner was at `was` and is now at `now` (the halves of a split, the first first); null when its words no longer play. */
function follow(line: Cue, was: Span, now: Span[]): Cue | null {
  if (now.length === 1 && whole(was, now[0])) return shifted(line, now[0].start - was.start);
  for (const span of now) {
    const moved = carried(line, was, span);
    if (moved) return moved;
  }
  return null;
}

/**
 * One version's lines after an edit, and the lines that went with what was
 * removed: those of a deleted item, and of speech trimmed away. A line whose
 * cue was deleted stays over its picture: the cue is as often being replaced.
 */
export function followEdit(
  lines: Cue[],
  edit: { before: Placement; after: Placement; languages: Array<string | null>; speech: Speech },
): { lines: Cue[]; removed: Cue[] } {
  const { before, after, languages, speech } = edit;
  const kept: Cue[] = [],
    removed: Cue[] = [];
  const oldItems = new Set(before.items.map((item) => item.item_id));
  const oldCues = new Set(before.cues.map((cue) => cue.id));
  for (const line of lines) {
    const owner = ownerOf(line, before, languages, speech);
    let item = owner && "item" in owner ? owner.item : null;
    let orphan = false;
    if (owner && "cue" in owner) {
      const { cue } = owner;
      const own = after.cues.find((entry) => entry.id === cue.id);
      if (own) {
        const halves = after.cues.filter(
          (entry) => !oldCues.has(entry.id) && entry.path === cue.path && entry.kind === cue.kind && entry.language === cue.language,
        );
        const moved = follow(line, cueSpan(cue), [own, ...halves].map(cueSpan));
        if (moved) kept.push(moved);
        else removed.push(line);
        continue;
      }
      item = itemUnder(line, before.items);
      orphan = true;
    }
    // After the film, or before anything: it keeps its distance from the film's end.
    if (!item) {
      kept.push(line.start >= before.total_s - 1e-6 ? shifted(line, after.total_s - before.total_s) : line);
      continue;
    }
    const own = after.items.find((entry) => entry.item_id === item!.item_id);
    const pieces = item.path === null ? [] : after.items.filter((entry) => !oldItems.has(entry.item_id) && entry.path === item!.path);
    const now = [...(own ? [own] : []), ...pieces];
    if (!now.length) {
      if (orphan) kept.push(line);
      else removed.push(line);
      continue;
    }
    const speaks = !!item.item_id && speech.items.has(item.item_id) && !orphan;
    // A line over a shot that says nothing is on the picture, not in the file: a trim leaves it where it was on the shot.
    const onPicture =
      !!own &&
      !pieces.length &&
      (item.kind !== "shot" || own.path !== item.path || (!speaks && itemSpan(own).speed === itemSpan(item).speed));
    const moved = onPicture ? shifted(line, own.start_s - item.start_s) : follow(line, itemSpan(item), now.map(itemSpan));
    if (moved) kept.push(moved);
    else if (speaks || (!own && !orphan)) removed.push(line);
    else kept.push(own ? shifted(line, own.start_s - item.start_s) : line);
  }
  return { lines: kept, removed };
}

/*
  Lines against what is said: the film's speech as units (a Chinese character
  or a word) with the time each is said, and the lines' units, aligned in order.
*/

export interface SpokenUnit {
  unit: string;
  from: number;
  to: number;
  measured: boolean;
  source: string;
}

/** A heard segment on the film's clock, with its words' own times where the transcript has them. */
export interface Heard {
  start: number;
  end: number;
  text: string;
  words?: Array<{ start: number; end: number; text: string }>;
}

const CJK_UNIT = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u;
/** A unit's share of the time it is said in: a Chinese character about two letters. */
const weight = (unit: string) => (CJK_UNIT.test(unit) ? 2 : unit.length + 1);

function spread(units: string[], from: number, to: number) {
  const total = units.reduce((sum, unit) => sum + weight(unit), 0);
  let at = from;
  return units.map((unit) => {
    const placed = { unit, from: at, to: at + ((to - from) * weight(unit)) / total };
    at = placed.to;
    return placed;
  });
}

/**
 * A written text's units over the film time it is said in. `heard` segments
 * place them where the recognizer heard each, word by word where it timed its
 * words and else spread over the segment by length; the written text and the
 * heard one are aligned unit by unit (Myers' diff), so the script's spelling
 * (fifteen) keeps its own words, timed between the heard words around it (15).
 * Without any, or when they are not this text, the units share the time by
 * length.
 */
export function spokenUnits(text: string, span: { start: number; end: number }, heard: Heard[], source: string): SpokenUnit[] {
  const written = lineUnits(text);
  if (!written.length) return [];
  const said = heard.flatMap((segment) =>
    segment.words?.length
      ? segment.words.flatMap((word) => spread(lineUnits(word.text), word.start, word.end))
      : spread(lineUnits(segment.text), segment.start, segment.end),
  );
  const pairs = said.length
    ? alignUnits(
        written,
        said.map((unit) => unit.unit),
      )
    : null;
  if (!pairs || pairs.length < written.length / 2)
    return spread(written, span.start, span.end).map((unit) => ({ ...unit, measured: false, source }));
  const out: SpokenUnit[] = [];
  // Words the recognizer wrote another way share the time between those it wrote the same.
  const between = (from: number, to: number, start: number, end: number) => {
    for (const unit of spread(written.slice(from, to), start, Math.max(start, end))) out.push({ ...unit, measured: true, source });
  };
  let row = 0;
  let time = said[0].from;
  for (const [a, b] of pairs) {
    if (a > row) between(row, a, time, said[b].from);
    out.push({ unit: written[a], from: said[b].from, to: said[b].to, measured: true, source });
    row = a + 1;
    time = said[b].to;
  }
  if (row < written.length) between(row, written.length, time, said[said.length - 1].to);
  return out;
}

/** Past this many differences two texts are not the same words; the search's cost grows with their square. */
const MOST_DIFFERENCES = 3000;

/** The units two texts share in order, as index pairs (Myers' diff); null when they differ too much. */
export function alignUnits(a: string[], b: string[]): Array<[number, number]> | null {
  const most = Math.min(a.length + b.length, MOST_DIFFERENCES);
  const mid = most + 1;
  const reach = new Int32Array(2 * most + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= most; d++) {
    trace.push(reach.slice(mid - d - 1, mid + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && reach[mid + k - 1] < reach[mid + k + 1]);
      let x = down ? reach[mid + k + 1] : reach[mid + k - 1] + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x++;
        y++;
      }
      reach[mid + k] = x;
      if (x < a.length || y < b.length) continue;
      const pairs: Array<[number, number]> = [];
      for (let depth = d; depth > 0; depth--) {
        // `trace[depth]` is the state before this depth, centred on diagonal 0 at index depth + 1.
        const at = (diagonal: number) => trace[depth][diagonal + depth + 1];
        const diagonal = x - y;
        const previous = diagonal === -depth || (diagonal !== depth && at(diagonal - 1) < at(diagonal + 1)) ? diagonal + 1 : diagonal - 1;
        const fromX = at(previous),
          fromY = fromX - previous;
        while (x > fromX && y > fromY) {
          x--;
          y--;
          pairs.push([x, y]);
        }
        x = fromX;
        y = fromY;
      }
      while (x > 0 && y > 0) {
        x--;
        y--;
        pairs.push([x, y]);
      }
      return pairs.reverse();
    }
  }
  return null;
}

export interface SaidLine {
  index: number;
  from: number;
  to: number;
  measured: boolean;
  sources: string[];
}

/**
 * When each line's words are said, for the lines at least half of whose words
 * are found in order. Null when the lines are not the words spoken, as a
 * translation is not.
 */
export function whenSaid(lines: Cue[], speech: SpokenUnit[]): SaidLine[] | null {
  const said = [...speech].sort((x, y) => x.from - y.from);
  const written = lines.map((line) => lineUnits(line.text));
  const units = written.flatMap((line, index) => line.map((unit) => ({ unit, index })));
  if (!units.length || !said.length) return null;
  const left = new Map<string, number>();
  for (const { unit } of said) left.set(unit, (left.get(unit) ?? 0) + 1);
  let shared = 0;
  for (const { unit } of units)
    if (left.get(unit)) {
      shared++;
      left.set(unit, left.get(unit)! - 1);
    }
  // Common words alone share less than this.
  if (shared < units.length / 3) return null;
  const pairs = alignUnits(
    units.map((entry) => entry.unit),
    said.map((entry) => entry.unit),
  );
  if (!pairs) return null;
  const found = new Map<number, SpokenUnit[]>();
  for (const [a, b] of pairs) {
    const line = units[a].index;
    if (found.has(line)) found.get(line)!.push(said[b]);
    else found.set(line, [said[b]]);
  }
  return written.flatMap((line, index) => {
    const raw = found.get(index);
    if (!raw || raw.length < line.length / 2) return [];
    // Keep words from the dominant voice file when a stray word matched in an earlier/later cue.
    const counts = new Map<string, number>();
    for (const unit of raw) counts.set(unit.source, (counts.get(unit.source) ?? 0) + 1);
    let heard = raw;
    if (counts.size > 1) {
      const [dominant, dominantCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      if (dominantCount >= line.length / 2) {
        heard = raw.filter((unit) => unit.source === dominant);
      } else {
        const span = Math.max(...raw.map((unit) => unit.to)) - raw[0].from;
        const originalSpan = Math.max(1, lines[index].end - lines[index].start);
        if (span > Math.max(10, originalSpan * 3)) return [];
      }
    }
    return [
      {
        index,
        from: heard[0].from,
        to: Math.max(...heard.map((unit) => unit.to)),
        measured: heard.every((unit) => unit.measured),
        sources: [...new Set(heard.map((unit) => unit.source))],
      },
    ];
  });
}
