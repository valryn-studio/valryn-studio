import { spawn } from "node:child_process";
import { ffmpegPath } from "./ffmpeg";

/*
  Clicks in a sound: a jump from one sample to the next that the sound around
  it does not have, as a splice mid-wave, a file that starts or ends off zero
  or a dropped buffer leaves. Read as the second difference of each channel
  (which a smooth wave keeps near zero, however loud), against that difference
  just before and just after: a drum or a consonant is loud on one side of its
  onset for many milliseconds, a click on neither.
*/

const RATE = 48_000;
/** How far a jump must stand out (full scale 1), and how many times the sound beside it. */
const JUMP = 0.06;
const TIMES = 8;
/** The sound compared with: from 1 ms to 12 ms on each side. */
const NEAR = Math.round(RATE * 0.001);
const FAR = Math.round(RATE * 0.012);
/** Jumps this close are one click. */
const SAME_S = 0.05;

export interface Click {
  at_s: number;
  jump: number;
}

/** Finds clicks in a stream of interleaved 48 kHz stereo samples, fed in order. */
export class ClickFinder {
  private last: [number, number, number, number] = [0, 0, 0, 0];
  private buffers: [Float32Array, Float32Array] = [new Float32Array(0), new Float32Array(0)];
  /** The sample the buffers start at. */
  private from = 0;
  readonly clicks: Click[] = [];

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
      for (let index = this.from === 0 ? 0 : FAR; index < until; index++) {
        const jump = Math.abs(jumps[index]);
        if (jump < JUMP) continue;
        if (jump < TIMES * Math.max(rms(index - FAR, index - NEAR), rms(index + NEAR, index + FAR))) continue;
        const at_s = (this.from + index) / RATE;
        const known = this.clicks.find((click) => Math.abs(click.at_s - at_s) < SAME_S);
        if (!known) this.clicks.push({ at_s, jump });
        else if (jump > known.jump) {
          known.jump = jump;
          known.at_s = at_s;
        }
      }
    }
    // Keep what the next samples are compared with: FAR scanned and FAR still to scan.
    const keep = Math.min(length, 2 * FAR);
    const drop = length - keep;
    this.buffers = [this.buffers[0].slice(drop), this.buffers[1].slice(drop)];
    this.from += drop;
  }
}

/** The clicks in one sound track of a file, read as a stream so a long film costs no memory. */
export function findClicks(file: string, track = 0): Promise<Click[]> {
  return new Promise((resolve, reject) => {
    const finder = new ClickFinder();
    const child = spawn(
      ffmpegPath(),
      ["-v", "error", "-i", file, "-map", `0:a:${track}`, "-ac", "2", "-ar", String(RATE), "-f", "f32le", "-"],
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
