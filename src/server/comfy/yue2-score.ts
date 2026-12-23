/**
 * YuE2's two-voice ABC score, and its official instrumental step.
 *
 * YuE2's planner writes a Vocal melody and an Ins (instrument) melody, and the
 * music stage sings whatever the Vocal voice holds, lyrics or none. YuE2's own
 * instrumental workflow (multimodal-art-projection/YuE,
 * skills/yue2-music/instrumental: abc_tools.py, instrumentalize.py,
 * compile_score.py) moves every Vocal note to Ins before the music is made.
 * This is a port of that step: the same dialect, the same Vocal-priority rule
 * where the two voices overlap, the same chords kept, and the same round-trip
 * checks, failing closed rather than sending a score that changed the plan.
 *
 * All times are exact fractions of a quarter note.
 */

type Fraction = { n: number; d: number };

function gcd(a: number, b: number): number {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a || 1;
}
const lcm = (a: number, b: number) => (a / gcd(a, b)) * b;
function frac(n: number, d = 1): Fraction {
  if (d < 0) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}
const add = (a: Fraction, b: Fraction) => frac(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a: Fraction, b: Fraction) => frac(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a: Fraction, b: Fraction) => frac(a.n * b.n, a.d * b.d);
const div = (a: Fraction, b: Fraction) => frac(a.n * b.d, a.d * b.n);
const cmp = (a: Fraction, b: Fraction) => a.n * b.d - b.n * a.d;
const eq = (a: Fraction, b: Fraction) => cmp(a, b) === 0;
const min = (a: Fraction, b: Fraction) => (cmp(a, b) <= 0 ? a : b);
const max = (a: Fraction, b: Fraction) => (cmp(a, b) >= 0 ? a : b);
const text = (a: Fraction) => (a.d === 1 ? `${a.n}` : `${a.n}/${a.d}`);
const ZERO = frac(0);

const VOICES = ["Vocal", "Ins"] as const;
type VoiceName = (typeof VOICES)[number];
const DURATIONS = [48, 32, 24, 16, 12, 8, 6, 4, 3, 2, 1];
const QUALITIES = ["", "m", "dim", "aug", "7", "maj7", "m7", "dim7", "m7b5", "sus4", "sus2", "6", "m6", "7sus4", "m(maj7)"];
const PITCH_NAME = "[A-G](?:bb|##|b|#)?";
const CHORD = new RegExp(`^${PITCH_NAME}(?:${QUALITIES.map((q) => q.replace(/[()]/g, "\\$&")).join("|")})(?:/${PITCH_NAME})?$`);
const TOKEN =
  /"(?<chord>[^"\n]*)"|\[K:(?<key>[^\]\n]+)\]|(?<acc>\^\^|__|\^|_|=)?(?<note>[A-Ga-gz])(?<oct>[,']*)(?<duration>[0-9]*)(?<tie>-?)/y;
const NATURAL: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const KEYS: Record<string, number> = Object.fromEntries([
  ...["Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#"].map((k, i) => [k, i - 7]),
  ...["Abm", "Ebm", "Bbm", "Fm", "Cm", "Gm", "Dm", "Am", "Em", "Bm", "F#m", "C#m", "G#m", "D#m", "A#m"].map((k, i) => [k, i - 7]),
]);
/** The section labels YuE2 writes as `% label` comments. */
const SECTIONS = new Set(["intro", "verse", "pre-chorus", "chorus", "bridge", "interlude", "outro", "instrumental"]);
const VOICE_LINES = ['V: Vocal clef=treble name="Vocal Melody" snm="Vocal"', 'V: Ins clef=treble name="Ins Melody" snm="Inst."'];

function fail(condition: boolean, message: string): void {
  if (condition) throw new Error(`YuE2 score: ${message}`);
}

function keyAccidentals(key: string): Record<string, number> {
  fail(!(key in KEYS), `unsupported key ${JSON.stringify(key)}`);
  const count = KEYS[key];
  const result: Record<string, number> = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  for (const letter of (count > 0 ? "FCGDAEB" : "BEADGCF").slice(0, Math.abs(count))) result[letter] = count > 0 ? 1 : -1;
  return result;
}

function meterValue(value: string): [number, number] {
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(value);
  fail(!match, `unsupported meter ${JSON.stringify(value)}`);
  const [n, d] = [Number(match![1]), Number(match![2])];
  fail(d > 1024 || (d & (d - 1)) !== 0, `unsupported meter denominator ${d}`);
  return [n, d];
}

/** [onset, MIDI pitch, duration] */
type Note = [Fraction, number, Fraction];
type Bar = { start: Fraction; length: Fraction; meter: [number, number] };
interface Voice {
  meter: [number, number];
  key: string;
  time: Fraction;
  notes: Note[];
  bars: Bar[];
  chords: Array<[Fraction, string]>;
  keys: Array<[Fraction, string]>;
  pending: [number, number] | null;
}
interface Score {
  bpm: number;
  voices: Record<VoiceName, Voice>;
  musicLines: Map<number, VoiceName>;
}

function parseBar(body: string, voice: Voice, unit: Fraction, context: string): void {
  const [n, d] = voice.meter;
  const length = frac(4 * n, d);
  const start = voice.time;
  let offset = ZERO;
  // Native exporters carry an accidental by letter, across octaves, to the bar's end.
  let local: Record<string, number> = {};
  if (body === "Z") {
    fail(voice.pending !== null, `${context}: tie enters a full-measure rest`);
    offset = length;
  } else {
    let cursor = 0;
    while (cursor < body.length) {
      if (/\s/.test(body[cursor])) {
        cursor++;
        continue;
      }
      TOKEN.lastIndex = cursor;
      const match = TOKEN.exec(body);
      fail(!match || match[0] === "", `${context}: unsupported token at ${JSON.stringify(body.slice(cursor, cursor + 24))}`);
      cursor = TOKEN.lastIndex;
      const g = match!.groups!;
      fail(cmp(offset, length) >= 0, `${context}: event after the measure end`);
      if (g.chord !== undefined) {
        fail(!CHORD.test(g.chord), `${context}: unsupported chord ${JSON.stringify(g.chord)}`);
        voice.chords.push([add(start, offset), g.chord]);
        continue;
      }
      if (g.key !== undefined) {
        keyAccidentals(g.key);
        voice.key = g.key;
        voice.keys.push([add(start, offset), g.key]);
        local = {};
        continue;
      }
      const units = Number(g.duration || "1");
      fail(!DURATIONS.includes(units), `${context}: unsupported duration ${units}`);
      const duration = mul(frac(units * 4), unit);
      fail(cmp(add(offset, duration), length) > 0, `${context}: note or rest exceeds the meter`);
      fail(g.oct.includes(",") && g.oct.includes("'"), `${context}: mixed octave marks`);
      if (g.note === "z") {
        fail(!!(g.acc || g.oct || g.tie), `${context}: a rest cannot carry accidentals, octave marks or ties`);
        fail(voice.pending !== null, `${context}: tie enters a rest`);
      } else {
        const letter = g.note.toUpperCase();
        let written = 60 + NATURAL[letter] + (g.note !== letter ? 12 : 0);
        written += 12 * ((g.oct.match(/'/g)?.length ?? 0) - (g.oct.match(/,/g)?.length ?? 0));
        let alteration = local[letter] ?? keyAccidentals(voice.key)[letter];
        if (g.acc) {
          alteration = { "=": 0, _: -1, __: -2, "^": 1, "^^": 2 }[g.acc]!;
          local[letter] = alteration;
        }
        let pitch = written + alteration;
        if (voice.pending !== null) {
          const [oldPitch, oldWritten] = voice.pending;
          // An unmarked continuation keeps its tied accidental across a barline.
          if (!g.acc && written === oldWritten) pitch = oldPitch;
          fail(pitch !== oldPitch, `${context}: tie changes pitch from ${oldPitch} to ${pitch}`);
          const last = voice.notes[voice.notes.length - 1];
          last[2] = add(last[2], duration);
        } else {
          fail(pitch < 0 || pitch > 127, `${context}: pitch ${pitch} is outside MIDI range`);
          voice.notes.push([add(start, offset), pitch, duration]);
        }
        voice.pending = g.tie ? [pitch, written] : null;
      }
      offset = add(offset, duration);
    }
  }
  fail(!eq(offset, length), `${context}: duration ${text(offset)} quarters is not the meter's ${text(length)}`);
  voice.bars.push({ start, length, meter: voice.meter });
  voice.time = add(voice.time, length);
}

function lines(score: string): string[] {
  const result = score.split(/\r?\n/);
  while (result.length && result[result.length - 1] === "") result.pop();
  return result;
}

/** Parse YuE2's native two-voice dialect, failing closed on anything outside it. */
export function parseYuE2Score(score: string): Score {
  const all = lines(score);
  fail(all.length < 12, "incomplete two-voice score");
  fail(all[0] !== "X:1" || all[1] !== "T:", "expected the native X:1 and blank T: header");
  fail(!all[2].startsWith("M:"), "missing M: header");
  const meter = meterValue(all[2].slice(2));
  const unitMatch = /^L:1\/([1-9][0-9]*)$/.exec(all[3]);
  fail(!unitMatch, "expected L:1/<power of two>");
  const denominator = Number(unitMatch![1]);
  fail(denominator > 1024 || (denominator & (denominator - 1)) !== 0, "unsupported L: denominator");
  const unit = frac(1, denominator);
  const tempo = /^Q:1\/4=([1-9][0-9]*)$/.exec(all[4]);
  fail(!tempo, "expected an integer quarter-note tempo Q:1/4=<BPM>");
  fail(all[5] !== VOICE_LINES[0] || all[6] !== VOICE_LINES[1], "expected the native Vocal and Ins voice definitions");
  fail(!all[7].startsWith("K:"), "missing K: header");
  const key = all[7].slice(2);
  keyAccidentals(key);
  const voice = (): Voice => ({ meter, key, time: ZERO, notes: [], bars: [], chords: [], keys: [[ZERO, key]], pending: null });
  const voices: Record<VoiceName, Voice> = { Vocal: voice(), Ins: voice() };
  const musicLines = new Map<number, VoiceName>();
  let cursor = 8;
  let group = 0;
  while (cursor < all.length) {
    while (cursor < all.length && all[cursor].startsWith("% ")) cursor++;
    fail(cursor === all.length, "dangling section comment without music");
    group++;
    const counts: number[] = [];
    for (const name of VOICES) {
      const context = `group ${group}, ${name}`;
      fail(cursor >= all.length || all[cursor] !== `V: ${name}`, `${context}: expected V: ${name}`);
      cursor++;
      const current = voices[name];
      const fields = new Set<string>();
      while (cursor < all.length && /^[MK]:/.test(all[cursor])) {
        const field = all[cursor][0];
        const value = all[cursor].slice(2);
        fail(fields.has(field), `${context}: duplicate ${field}: field`);
        fields.add(field);
        if (field === "M") current.meter = meterValue(value);
        else {
          keyAccidentals(value);
          current.key = value;
          current.keys.push([current.time, value]);
        }
        cursor++;
      }
      fail(cursor >= all.length, `${context}: missing music line`);
      const line = all[cursor];
      fail(!line.endsWith("|"), `${context}: music line must end with a plain barline`);
      musicLines.set(cursor, name);
      cursor++;
      const bars: string[] = [];
      for (const raw of line.slice(0, -1).split("|")) {
        const bar = raw.trim();
        fail(!bar, `${context}: empty measure or unsupported barline`);
        const rest = /^Z([2-4])?$/.exec(bar);
        if (rest) bars.push(...Array(Number(rest[1] || "1")).fill("Z"));
        else bars.push(bar);
      }
      fail(bars.length < 1 || bars.length > 4, `${context}: expected 1–4 measures`);
      counts.push(bars.length);
      for (const bar of bars) parseBar(bar, current, unit, `${context}, bar ${current.bars.length + 1}`);
    }
    fail(counts[0] !== counts[1], `group ${group}: voices have different measure counts`);
  }
  for (const name of VOICES) fail(voices[name].pending !== null, `${name}: unresolved tie at the end`);
  fail(voices.Ins.chords.length > 0, "chord symbols belong in Vocal, not Ins");
  fail(!sameBars(voices.Vocal.bars, voices.Ins.bars), "voice meter and time grids differ");
  fail(!sameTimeline(voices.Vocal.keys, voices.Ins.keys), "voice key-change timelines differ");
  return { bpm: Number(tempo![1]), voices, musicLines };
}

const sameNotes = (a: Note[], b: Note[]) =>
  a.length === b.length && a.every((x, i) => eq(x[0], b[i][0]) && x[1] === b[i][1] && eq(x[2], b[i][2]));
const sameBars = (a: Bar[], b: Bar[]) =>
  a.length === b.length &&
  a.every((x, i) => eq(x.start, b[i].start) && eq(x.length, b[i].length) && x.meter[0] === b[i].meter[0] && x.meter[1] === b[i].meter[1]);
const sameTimeline = (a: Array<[Fraction, string]>, b: Array<[Fraction, string]>) =>
  a.length === b.length && a.every((x, i) => eq(x[0], b[i][0]) && x[1] === b[i][1]);
const noteOrder = (a: Note, b: Note) => cmp(a[0], b[0]) || a[1] - b[1] || cmp(a[2], b[2]);

/** A rhythm length in score units, split into the dialect's supported durations. */
function lengths(value: Fraction): number[] {
  fail(value.d !== 1 || value.n <= 0, `unrepresentable duration ${text(value)}`);
  let left = value.n;
  const result: number[] = [];
  for (const part of DURATIONS)
    while (left >= part) {
      result.push(part);
      left -= part;
    }
  return result;
}

function spelling(pitch: number, key: string, active: Record<string, number>): string {
  const signature = keyAccidentals(key);
  const preferSharp = Object.values(signature).reduce((a, b) => a + b, 0) >= 0;
  const candidates: Array<{ score: number[]; letter: string; alteration: number; octave: number }> = [];
  for (const [letter, pc] of Object.entries(NATURAL)) {
    for (const alteration of [-1, 0, 1]) {
      const base = pitch - alteration - 60 - pc;
      if (((base % 12) + 12) % 12) continue;
      const preferred = preferSharp ? alteration < 0 : alteration > 0;
      candidates.push({
        score: [alteration !== signature[letter] ? 1 : 0, Math.abs(alteration), preferred ? 1 : 0],
        letter,
        alteration,
        octave: Math.floor(base / 12),
      });
    }
  }
  candidates.sort(
    (a, b) => a.score[0] - b.score[0] || a.score[1] - b.score[1] || a.score[2] - b.score[2] || a.letter.localeCompare(b.letter),
  );
  const { letter, alteration, octave } = candidates[0];
  let accidental = "";
  if (alteration !== (active[letter] ?? signature[letter])) {
    accidental = ({ "-1": "_", "0": "=", "1": "^" } as Record<string, string>)[String(alteration)];
    active[letter] = alteration;
  }
  const name = octave < 0 ? letter + ",".repeat(-octave) : octave === 0 ? letter : letter.toLowerCase() + "'".repeat(octave - 1);
  return accidental + name;
}

function compress(bars: string[]): string {
  let result = "";
  for (let index = 0; index < bars.length;) {
    if (bars[index] !== "Z") {
      result += `${bars[index]}|`;
      index++;
      continue;
    }
    let end = index + 1;
    while (end < bars.length && bars[end] === "Z") end++;
    const count = end - index;
    result += `Z${count > 1 ? count : ""}|`;
    index = end;
  }
  return result;
}

const rests = (units: number[]) => units.map((n) => `z${n !== 1 ? n : ""}`).join("");

interface EventBar {
  meter: string;
  key: string;
  section?: string;
}

/** Serialize one melody line and its chords to the dialect: the melody in Ins, Vocal holding rests and chords only. */
function compileInstrumental(
  bpm: number,
  firstKey: string,
  eventBars: EventBar[],
  notes: Note[],
  chords: Array<[Fraction, string]>,
): string {
  let unitDenominator = 32;
  let time = ZERO;
  let section: string | undefined;
  const bars = eventBars.map((item) => {
    const [n, d] = meterValue(item.meter);
    keyAccidentals(item.key);
    unitDenominator = lcm(unitDenominator, 4 * d);
    section = item.section ?? section;
    fail(section !== undefined && !SECTIONS.has(section), `unknown section label ${JSON.stringify(section)}`);
    const start = time;
    time = add(time, frac(4 * n, d));
    return { start, end: time, meter: item.meter, key: item.key, section };
  });
  fail(!notes.length, "the instrumental score has no sounding notes");
  for (const [start, pitch, duration] of notes) {
    fail(cmp(start, ZERO) < 0 || cmp(duration, ZERO) <= 0 || cmp(add(start, duration), time) > 0, "a note falls outside the score");
    fail(pitch < 0 || pitch > 127, `pitch ${pitch} is outside MIDI range`);
    unitDenominator = lcm(unitDenominator, lcm(div(start, frac(4)).d, div(duration, frac(4)).d));
  }
  for (let i = 1; i < notes.length; i++)
    fail(cmp(add(notes[i - 1][0], notes[i - 1][2]), notes[i][0]) > 0, `overlapping melody notes at quarter ${text(notes[i][0])}`);
  for (const [when, symbol] of chords) {
    fail(cmp(when, ZERO) < 0 || cmp(when, time) >= 0 || !CHORD.test(symbol), "unsupported chord symbol or onset");
    unitDenominator = lcm(unitDenominator, div(when, frac(4)).d);
  }
  fail(unitDenominator > 1024 || (unitDenominator & (unitDenominator - 1)) !== 0, "rhythm is outside the power-of-two grid");
  const unitQuarters = frac(4, unitDenominator);
  const ins: string[] = [];
  const vocal: string[] = [];
  for (const bar of bars) {
    const { start, end } = bar;
    const events = notes.filter(([onset, , duration]) => cmp(onset, end) < 0 && cmp(add(onset, duration), start) > 0);
    let pieces = "";
    let cursor = start;
    const active: Record<string, number> = {};
    for (const [onset, pitch, duration] of events) {
      const a = max(start, onset);
      const b = min(end, add(onset, duration));
      if (cmp(a, cursor) > 0) pieces += rests(lengths(div(sub(a, cursor), unitQuarters)));
      const parts = lengths(div(sub(b, a), unitQuarters));
      parts.forEach((count, i) => {
        const tie = i < parts.length - 1 || cmp(b, add(onset, duration)) < 0 ? "-" : "";
        pieces += spelling(pitch, bar.key, active) + (count !== 1 ? count : "") + tie;
      });
      cursor = b;
    }
    if (cmp(cursor, end) < 0) pieces += rests(lengths(div(sub(end, cursor), unitQuarters)));
    ins.push(events.length ? pieces : "Z");
    const current = [...chords].reverse().find(([when]) => cmp(when, start) <= 0)?.[1] ?? null;
    const changes: Array<[Fraction, string | null]> = [
      [start, current],
      ...chords.filter(([when]) => cmp(start, when) < 0 && cmp(when, end) < 0),
    ];
    let chunks = "";
    changes.forEach(([when, symbol], i) => {
      const stop = i + 1 < changes.length ? changes[i + 1][0] : end;
      chunks += (symbol ? `"${symbol}"` : "") + rests(lengths(div(sub(stop, when), unitQuarters)));
    });
    vocal.push(changes.some(([, symbol]) => symbol) ? chunks : "Z");
  }
  const out = ["X:1", "T:", `M:${bars[0].meter}`, `L:1/${unitDenominator}`, `Q:1/4=${bpm}`, ...VOICE_LINES, `K:${firstKey}`];
  for (let index = 0; index < bars.length;) {
    const bar = bars[index];
    const previous = index ? bars[index - 1] : bar;
    let end = index + 1;
    while (
      end < bars.length &&
      end - index < 4 &&
      bars[end].meter === bar.meter &&
      bars[end].key === bar.key &&
      bars[end].section === bar.section
    )
      end++;
    if (bar.section !== undefined && (index === 0 || bar.section !== previous.section)) out.push(`% ${bar.section}`);
    for (const [name, rendered] of [
      ["Vocal", vocal],
      ["Ins", ins],
    ] as const) {
      out.push(`V: ${name}`);
      if (bar.meter !== previous.meter) out.push(`M:${bar.meter}`);
      if (bar.key !== previous.key) out.push(`K:${bar.key}`);
      out.push(compress(rendered.slice(index, end)));
    }
    index = end;
  }
  return `${out.join("\n")}\n`;
}

/** The section each Vocal bar opens, from the `% label` comments. */
function sectionStarts(score: string, parsed: Score): Map<string, string> {
  const result = new Map<string, string>();
  let cursor = 0;
  let pending: string | null = null;
  lines(score).forEach((line, index) => {
    if (line.startsWith("% ")) {
      pending = line.slice(2);
      fail(!SECTIONS.has(pending), `unknown section label ${JSON.stringify(pending)}`);
    }
    if (parsed.musicLines.get(index) !== "Vocal") return;
    if (pending !== null) {
      result.set(text(parsed.voices.Vocal.bars[cursor].start), pending);
      pending = null;
    }
    for (const bar of line.slice(0, -1).split("|")) {
      const rest = /^Z([2-4])?$/.exec(bar.trim());
      cursor += rest ? Number(rest[1] || "1") : 1;
    }
  });
  return result;
}

function subtractIntervals(start: Fraction, duration: Fraction, occupied: Array<[Fraction, Fraction]>): Array<[Fraction, Fraction]> {
  let pieces: Array<[Fraction, Fraction]> = [[start, add(start, duration)]];
  for (const [left, right] of occupied) {
    const remaining: Array<[Fraction, Fraction]> = [];
    for (const [a, b] of pieces) {
      if (cmp(right, a) <= 0 || cmp(left, b) >= 0) remaining.push([a, b]);
      else {
        if (cmp(a, left) < 0) remaining.push([a, left]);
        if (cmp(right, b) < 0) remaining.push([right, b]);
      }
    }
    pieces = remaining;
  }
  return pieces;
}

export interface YuE2Transfer {
  /** Vocal notes moved to Ins, each with its pitch, onset and length kept. */
  vocal_notes_moved: number;
  /** Ins notes the Vocal line did not overlap, kept whole. */
  ins_notes_kept: number;
  /** Ins notes the Vocal line overlapped, kept only where it rests. */
  ins_notes_trimmed: number;
  /** The score's length at its tempo; YuE2 can end the audio sooner or later. */
  nominal_s: number;
}

/**
 * YuE2's instrumental step: every Vocal note moves to Ins, Vocal keeps only
 * rests and chords, and where the two overlapped the Vocal note wins and the
 * Ins note is kept around it. Meter, tempo, keys, sections and harmony carry
 * over; any check that fails throws instead of returning a changed plan.
 */
export function instrumentalYuE2Score(planned: string): { score: string; mode: "full" | "melody"; transfer: YuE2Transfer } {
  fail(typeof planned !== "string" || !planned.trim(), "the planner returned no score");
  const source = parseYuE2Score(planned);
  const { Vocal: vocal, Ins: ins } = source.voices;
  fail(!vocal.notes.length && !ins.notes.length, "the score has no sounding notes");
  const occupied = vocal.notes.map(([t, , d]): [Fraction, Fraction] => [t, add(t, d)]);
  const merged: Note[] = vocal.notes.map(([t, p, d]): Note => [t, p, d]);
  let kept = 0;
  let trimmed = 0;
  for (const [start, pitch, duration] of ins.notes) {
    const pieces = subtractIntervals(start, duration, occupied);
    if (pieces.length === 1 && eq(pieces[0][0], start) && eq(pieces[0][1], add(start, duration))) kept++;
    else trimmed++;
    merged.push(...pieces.map(([a, b]): Note => [a, pitch, sub(b, a)]));
  }
  merged.sort(noteOrder);
  const sections = sectionStarts(planned, source);
  const starts = new Set(vocal.bars.map((bar) => text(bar.start)));
  fail(
    vocal.keys.some(([when]) => !starts.has(text(when))),
    "an inline key change falls inside a bar",
  );
  const bars: EventBar[] = vocal.bars.map(({ start, meter: [n, d] }) => {
    const key = [...vocal.keys].reverse().find(([t]) => cmp(t, start) <= 0)![1];
    const section = sections.get(text(start));
    return { meter: `${n}/${d}`, key, ...(section ? { section } : {}) };
  });
  const chords: Array<[Fraction, string]> = [];
  for (const [when, symbol] of vocal.chords) {
    const last = chords[chords.length - 1];
    if (last && eq(last[0], when)) {
      fail(last[1] !== symbol, "conflicting chord labels at the same time");
      continue;
    }
    chords.push([when, symbol]);
  }
  const score = compileInstrumental(source.bpm, vocal.keys[0][1], bars, merged, chords);
  const target = parseYuE2Score(score);
  fail(!sameNotes(target.voices.Ins.notes, merged) || target.voices.Vocal.notes.length > 0, "the transfer changed the intended notes");
  fail(!sameBars(target.voices.Ins.bars, ins.bars) || target.bpm !== source.bpm, "the transfer changed meter, timing or tempo");
  for (const note of vocal.notes) fail(!target.voices.Ins.notes.some((n) => noteOrder(n, note) === 0), "a Vocal note was not kept exactly");
  const harmony = (list: Array<[Fraction, string]>) => list.filter((item, i) => i === 0 || list[i - 1][1] !== item[1]);
  fail(!sameTimeline(harmony(target.voices.Vocal.chords), harmony(vocal.chords)), "the transfer changed the harmony");
  return {
    score,
    // YuE2's mode follows the score: chords make it a full plan.
    mode: target.voices.Vocal.chords.length ? "full" : "melody",
    transfer: {
      vocal_notes_moved: vocal.notes.length,
      ins_notes_kept: kept,
      ins_notes_trimmed: trimmed,
      nominal_s: Math.round((((ins.time.n / ins.time.d) * 60) / source.bpm) * 100) / 100,
    },
  };
}
