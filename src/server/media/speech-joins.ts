import { spawn } from "node:child_process";
import { clicksAtJoins, findClicks } from "./clicks";
import { ffmpegPath } from "./ffmpeg";

/*
  Where Qwen3-TTS's decoder joins its chunks, and whether a finished line
  breaks there. It decodes the voice sample and the line as one run of codes,
  300 at a time, then cuts the sample off, so the first join falls at 24 s less
  the sample's length: 4.64 s into every line of a 19.36 s sample, whatever it
  says. As shipped, its ComfyUI node drops 23 ms of sound at each join (the
  `patches` of its entry in config/models.json mend it), and a provider's own
  copy may still do so.
*/

const CODEC_RATE = 24_000;
const CODE_SAMPLES = 1920;
const CHUNK_CODES = 300;

/** The sound an unpatched decoder loses at the end of each chunk, in samples. */
const CHUNK_LOSS = 555;
/** How many codes read as padding are looked for. */
const LOST_CODES = 3;
/** How far from a join its break is looked for: at it, but for a lossy file's smear; or as far as lost samples move it, when the line fits no layout. */
const EXACT_REACH_S = 0.003;
const LOOSE_REACH_S = 0.025;
/** Clicks this close are one: near enough that a sharper voice pulse beside a join does not hide its break. */
const SAME_CLICK_S = 0.002;

/** The ways a node leaves a line: Valryn's patched one; the same as shipped; and RunningHub's, as shipped, which cuts the sample off at its own length. */
const LAYOUTS = [
  { loss: 0, proportional: true },
  { loss: CHUNK_LOSS, proportional: true },
  { loss: CHUNK_LOSS, proportional: false },
];

/**
 * How a line was decoded, told by its length. The nodes also take a code that
 * happens to be 0 for padding and drop 80 ms for it, which moves a cut made
 * in proportion.
 */
function layoutOf(sampleCodes: number, lineLength: number): { cut: number; loss: number; exact: boolean } {
  for (let lost = 0; lost <= LOST_CODES; lost++)
    for (const { loss, proportional } of LAYOUTS) {
      const least = sampleCodes + Math.max(1, Math.floor(lineLength / CODE_SAMPLES));
      for (let codes = least; codes <= least + lost + 2; codes++) {
        const whole = (codes - lost) * CODE_SAMPLES - loss * Math.ceil(codes / CHUNK_CODES);
        const cut = proportional ? Math.floor((sampleCodes / codes) * whole) : sampleCodes * CODE_SAMPLES;
        if (Math.abs(whole - cut - lineLength) <= 1) return { cut, loss, exact: true };
      }
    }
  return { cut: sampleCodes * CODE_SAMPLES, loss: 0, exact: false };
}

/** The joins inside a line, in seconds, and how near each a break would be, from the lengths of its voice sample (0: none, as a designed voice has) and itself, in samples at 24 kHz. */
export function joinsInLine(sampleLength: number, lineLength: number): { joins: number[]; reach_s: number } {
  const { cut, loss, exact } = layoutOf(Math.ceil(sampleLength / CODE_SAMPLES), lineLength);
  const chunk = CHUNK_CODES * CODE_SAMPLES - loss;
  const joins: number[] = [];
  for (let at = chunk - cut; at < lineLength; at += chunk) if (at > 0) joins.push(at / CODEC_RATE);
  return { joins, reach_s: exact ? EXACT_REACH_S : LOOSE_REACH_S };
}

/** A file's length in samples at the codec's rate, decoded: a container's own duration counts an MP3's padding. */
function decodedLength(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpegPath(),
      ["-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", String(CODEC_RATE), "-f", "s16le", "-"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => (bytes += chunk.length));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(bytes / 2) : reject(new Error(`The sound could not be read (exit ${code}).`))));
  });
}

export interface SpeechJoin {
  at_s: number;
  broken: boolean;
  jump: number | null;
  stands_out: number | null;
}

/** Each join in a finished line, and whether the sound breaks there. */
export async function checkSpeechJoins(file: string, sample: string | null): Promise<SpeechJoin[]> {
  const { joins, reach_s } = joinsInLine(sample ? await decodedLength(sample) : 0, await decodedLength(file));
  if (!joins.length) return [];
  return clicksAtJoins(await findClicks(file, 0, SAME_CLICK_S), joins, reach_s).map(({ join_s, broken, click }) => ({
    at_s: Math.round((broken && click ? click.at_s : join_s) * 1000) / 1000,
    broken,
    jump: click && Math.round(click.jump * 1000) / 1000,
    stands_out: click && Math.round(click.stands_out * 10) / 10,
  }));
}
