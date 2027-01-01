import { spawn } from "node:child_process";
import { ffmpegPath } from "./ffmpeg";
import { probeAudioAsync } from "./probe";

/*
  Clicks in a sound: a jump from one sample to the next that the sound around
  it does not have, as a splice mid-wave, a file that starts or ends off zero
  or a dropped buffer leaves. Read as the second difference of each channel
  (which a smooth wave keeps near zero, however loud), against that difference
  just before and just after: a drum or a consonant is loud on one side of its
  onset for many milliseconds, a click on neither.

  A voice's own pulses can read the same, about one a second, so each click
  says how far it stands out from the loudest of the sound beside it, and
  `repeatedClicks` finds what no single file shows: a jump at one position in
  many files, which only whatever made them can leave.
*/

const RATE = 48_000;
/** How far a jump must stand out (full scale 1), and how many times the sound beside it. */
const JUMP = 0.02;
const TIMES = 8;
/** A quiet recording's break is a small jump: down to this, one counts when it stands out this far, as it would once the mix raises it. */
const QUIET_JUMP = 0.005;
const QUIET_STANDS_OUT = 3;
/** The sound compared with: from 1 ms to 12 ms on each side. */
const NEAR = Math.round(RATE * 0.001);
const FAR = Math.round(RATE * 0.012);
/** Jumps this close are one click. */
const SAME_S = 0.05;

export interface Click {
  at_s: number;
  jump: number;
  /** The jump against the largest one from 1 ms to 12 ms either side: a voice's pulses stay near 1 to 3, a clear splice is above. */
  stands_out: number;
}

/** Finds clicks in a stream of interleaved 48 kHz stereo samples, fed in order. */
export class ClickFinder {
  private last: [number, number, number, number] = [0, 0, 0, 0];
  private buffers: [Float32Array, Float32Array] = [new Float32Array(0), new Float32Array(0)];
  /** The sample the buffers start at. */
  private from = 0;
  readonly clicks: Click[] = [];

  constructor(private readonly same_s = SAME_S) {}

  push(samples: Float32Array) {
    const count = samples.length >> 1;
    for (const channel of [0, 1] as const) {
      const held = this.buffers[channel];
      const joined = new Float32Array(held.length + count);
      joined.set(held);
      // One and two samples back, across chunks.
      let a = this.last[channel * 2],
        b = this.last[channel * 2 + 1];
      for (let index = 0; index < count; index++) {
        const value = samples[index * 2 + channel];
        joined[held.length + index] = value - 2 * b + a;
        a = b;
        b = value;
      }
      this.last[channel * 2] = a;
      this.last[channel * 2 + 1] = b;
      this.buffers[channel] = joined;
    }
    this.scan(false);
  }

  finish(): Click[] {
    this.scan(true);
    return this.clicks.sort((x, y) => x.at_s - y.at_s);
  }

  private scan(all: boolean) {
    const length = this.buffers[0].length;
    const until = all ? length : length - FAR;
    if (until <= FAR && !all) return;
    for (const jumps of this.buffers) {
      const energy = new Float64Array(length + 1);
      for (let index = 0; index < length; index++) energy[index + 1] = energy[index] + jumps[index] * jumps[index];
      const rms = (start: number, end: number) => {
        const a = Math.max(0, start),
          b = Math.min(length, end);
        return b > a ? Math.sqrt((energy[b] - energy[a]) / (b - a)) : 0;
      };
      const largest = (start: number, end: number) => {
        let most = 0;
        for (let index = Math.max(0, start); index < Math.min(length, end); index++) most = Math.max(most, Math.abs(jumps[index]));
        return most;
      };
      for (let index = this.from === 0 ? 0 : FAR; index < until; index++) {
        const jump = Math.abs(jumps[index]);
        if (jump < QUIET_JUMP) continue;
        if (jump < TIMES * Math.max(rms(index - FAR, index - NEAR), rms(index + NEAR, index + FAR))) continue;
        const left = largest(index - FAR, index - NEAR);
        const right = largest(index + NEAR, index + FAR);
        // Beside digital silence any jump stands out; the floor keeps the figure finite.
        const stands_out = jump / Math.max(left, right, JUMP / 100);
        // A quiet jump needs sound on both sides: beside silence it is only where the sound starts or stops.
        if (jump < JUMP && (stands_out < QUIET_STANDS_OUT || !Math.min(left, right))) continue;
        const at_s = (this.from + index) / RATE;
        const known = this.clicks.find((click) => Math.abs(click.at_s - at_s) < this.same_s);
        if (!known) this.clicks.push({ at_s, jump, stands_out });
        else if (stands_out > known.stands_out) Object.assign(known, { at_s, jump, stands_out });
      }
    }
    // Keep what the next samples are compared with: FAR scanned and FAR still to scan.
    const keep = Math.min(length, 2 * FAR);
    const drop = length - keep;
    this.buffers = [this.buffers[0].slice(drop), this.buffers[1].slice(drop)];
    this.from += drop;
  }
}

/** The clicks in one sound track of a file, read as a stream so a long film costs no memory. Of those within `same_s`, only the one that stands out most. */
export async function findClicks(file: string, track = 0, same_s = SAME_S): Promise<Click[]> {
  // FFmpeg spreads a mono file over two channels 3 dB down, which would shrink its jumps; copy the channel instead.
  const layout = (await probeAudioAsync(file)).channels === 1 ? ["-af", "pan=stereo|c0=c0|c1=c0"] : ["-ac", "2"];
  return new Promise((resolve, reject) => {
    const finder = new ClickFinder(same_s);
    const child = spawn(
      ffmpegPath(),
      ["-v", "error", "-i", file, "-map", `0:a:${track}`, ...layout, "-ar", String(RATE), "-f", "f32le", "-"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let rest = Buffer.alloc(0);
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const bytes = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = bytes.length - (bytes.length % 8);
      rest = Buffer.from(bytes.subarray(whole));
      if (!whole) return;
      // A copy, so the samples are aligned whatever the chunk's offset.
      finder.push(new Float32Array(new Uint8Array(bytes.subarray(0, whole)).buffer));
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(finder.finish())
        : reject(new Error(`The sound could not be read: ${stderr.trim().split("\n").pop() ?? `exit ${code}`}`)),
    );
  });
}

/** A click at a join that stands out this far is a break; at a sound join, voice pulses alone reach it about once in a hundred. */
export const JOIN_BREAK = 2.5;

/** Whether the sound breaks at each place a decoder joined its chunks: the jump that stands out most there, if any does. */
export function clicksAtJoins(clicks: Click[], joins: number[], reach_s: number) {
  return joins.map((join_s) => {
    const [click] = clicks.filter(({ at_s }) => Math.abs(at_s - join_s) <= reach_s).sort((x, y) => y.stands_out - x.stands_out);
    return { join_s, broken: !!click && click.stands_out >= JOIN_BREAK, click: click ?? null };
  });
}

/** Positions this close in different files are one position. */
const SAME_PLACE_S = 0.01;
/** Only clicks that stand out this far count towards a place, which leaves out most of a voice's own pulses. */
const PLACE_STANDS_OUT = 2;
const PLACE_FILES = 4;
/** How far over chance a place must be, in standard deviations: on real narration a decoder's seam reads 8 and more, chance under 5. */
const PLACE_SCORE = 6;

export interface CheckedFile {
  path: string;
  duration_s: number;
  clicks: Click[];
}

/**
 * Places where clicks recur across files, most files first. Ordinary voice
 * lands somewhere in every window by chance, so a place counts only well over
 * the number expected from how often the files that reach it click
 * (`expected_files`). A place found lists every file that clicks there,
 * however little that click stands out.
 */
export function repeatedClicks(files: CheckedFile[]) {
  const clear = files.map((file) => ({ ...file, clicks: file.clicks.filter((click) => click.stands_out >= PLACE_STANDS_OUT) }));
  const starts = clear.flatMap((file) => file.clicks.map((click) => click.at_s));
  const places = starts.flatMap((from) => {
    const reach = clear.filter((file) => file.duration_s >= from);
    const count = reach.filter((file) => file.clicks.some((click) => click.at_s >= from && click.at_s <= from + SAME_PLACE_S)).length;
    const expected = reach.reduce((sum, file) => sum + (file.clicks.length / file.duration_s) * SAME_PLACE_S, 0);
    // The constant keeps a place in files that hardly click at all from scoring on two or three.
    const score = (count - expected) / Math.sqrt(expected + 0.3);
    return count >= PLACE_FILES && score >= PLACE_SCORE ? [{ from, expected, score, reach: reach.length }] : [];
  });
  const found: typeof places = [];
  for (const place of places.sort((x, y) => y.score - x.score))
    if (!found.some((other) => Math.abs(other.from - place.from) <= 2 * SAME_PLACE_S)) found.push(place);
  return found
    .map(({ from, expected, reach }) => {
      const here = files.flatMap(({ path, clicks }) => {
        const [click] = clicks
          .filter(({ at_s }) => at_s >= from - SAME_PLACE_S && at_s <= from + 2 * SAME_PLACE_S)
          .sort((x, y) => y.stands_out - x.stands_out);
        return click ? [{ path, ...click }] : [];
      });
      const at = here.map((click) => click.at_s).sort((x, y) => x - y);
      return { at_in_file_s: at[at.length >> 1], expected_files: expected, files_that_long: reach, files: here };
    })
    .sort((x, y) => y.files.length - x.files.length);
}
