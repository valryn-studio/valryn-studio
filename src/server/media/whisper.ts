import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { hostEntries } from "../comfy/manifest";
import { ffmpegPath } from "./ffmpeg";
import { packFile, resolveInstallDir } from "./install-paths";
import type { TranscriptSegment, TranscriptWord } from "./transcript";
import { MACHINE_LANE_SLOTS } from "../../providers/concurrency-limits";

const run = promisify(execFile);

/*
  Speech recognition on this machine: whisper.cpp's `whisper-cli` executable
  (MIT, CPU build) with OpenAI's Whisper large-v3-turbo weights and the Silero
  voice-activity model, run by the worker like FFmpeg. ComfyUI has no
  speech-to-text node of its own, and no selection rents a container or pays an
  endpoint for it: every provider transcribes here.

  It is part of Valryn: the executable lives in `<installRoot>/packs/whisper/`,
  downloaded on demand (the release archive does not carry it), and the Transcripts pack (`host_packs` in
  `config/models.json`, which pins every file and its sha256) is what the
  in-app installer fetches into that folder, executable and weights, when a
  checkout or an install lacks them.

  The executable resolves like FFmpeg (`ffmpeg.ts`): `VALRYN_WHISPER`, returned
  as given; then `<installRoot>/packs/whisper/`; then `PATH`. Unlike FFmpeg a miss is
  reported as null rather than left to a failed spawn, because `transcribe`
  refuses with the pack to install before it queues anything.

  On a machine with an NVIDIA GPU the pack also offers whisper.cpp's CUDA
  build (`whisper-cli-cuda`, in `<installRoot>/packs/whisper/cuda/`), a speed-up
  and not a requirement: about 15 to 19 times faster on an RTX 5080, the same
  weights and settings. A transcript runs on it when it is installed and
  `VALRYN_WHISPER` names no program; when it fails, the transcript runs again
  on the CPU build and this process keeps to the CPU build from then on. Its
  first run on a GPU newer than its CUDA compiles the GPU code once (about 40
  s); NVIDIA's driver keeps the result.
*/

/** The Transcripts pack and its entries in `config/models.json`. */
export const TRANSCRIPTS_PACK = "transcripts";
export const WHISPER_CLI_ENTRY = "whisper-cli";
export const WHISPER_MODEL_ENTRY = "whisper-large-v3-turbo";
export const WHISPER_VAD_ENTRY = "whisper-vad-silero";
export const WHISPER_CUDA_ENTRY = "whisper-cli-cuda";

const executable = () => (process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli");

export function whisperBinary(): string | null {
  const configured = process.env.VALRYN_WHISPER?.trim();
  if (configured) return configured;
  const bundled = packFile("whisper", executable());
  if (existsSync(bundled)) return bundled;
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(folder, executable());
    if (folder && existsSync(candidate)) return candidate;
  }
  return null;
}

/** Set when the CUDA build failed in this process: transcripts keep to the CPU build until a restart. */
let cudaFailed = false;

/**
 * whisper.cpp's CUDA build, when this machine has the GPU it is for, it is
 * installed, `VALRYN_WHISPER` names no program of the user's, and it has not
 * failed in this process. Null otherwise: transcripts run on `whisperBinary()`.
 */
export function whisperGpuBinary(): string | null {
  if (cudaFailed || process.env.VALRYN_WHISPER?.trim()) return null;
  const entry = hostEntries(TRANSCRIPTS_PACK).find((item) => item.id === WHISPER_CUDA_ENTRY);
  if (!entry || entry.kind !== "archive") return null;
  const binary = path.join(resolveInstallDir(entry.directory), entry.key_file);
  return existsSync(binary) ? binary : null;
}

/** For tests: forget a failure of the CUDA build. */
export function resetWhisperGpu(): void {
  cudaFailed = false;
}

/** The weights folder: `VALRYN_WHISPER_MODELS`, else where the Transcripts pack installs them. */
function modelPath(entryId: string): string | null {
  const entry = hostEntries(TRANSCRIPTS_PACK).find((item) => item.id === entryId);
  if (!entry || entry.kind !== "file") return null;
  const folder = process.env.VALRYN_WHISPER_MODELS?.trim();
  return folder ? path.join(folder, entry.filename) : path.join(resolveInstallDir(entry.directory), entry.filename);
}

export function whisperModels(): { model: string; vad: string } | null {
  const model = modelPath(WHISPER_MODEL_ENTRY),
    vad = modelPath(WHISPER_VAD_ENTRY);
  return model && vad && existsSync(model) && existsSync(vad) ? { model, vad } : null;
}

/** The Transcripts entries this machine lacks, by their ids in `config/models.json`; empty when it can transcribe. */
export function whisperMissing(): string[] {
  const missing = whisperBinary() ? [] : [WHISPER_CLI_ENTRY];
  for (const id of [WHISPER_MODEL_ENTRY, WHISPER_VAD_ENTRY]) {
    const file = modelPath(id);
    if (!file || !existsSync(file)) missing.push(id);
  }
  return missing;
}

/**
 * What is said in a file's sound: decoded to the 16 kHz mono the model reads,
 * cut to its stretches of voice (so silence and room tone are not made into
 * words), and transcribed with times on the file's own clock. `language` is a
 * Whisper code; without it the language is detected. The source is only read.
 */
/** whisper.cpp's threads for one transcript: the processors less two, shared by the transcripts that run at once, 2 to 8. */
export function whisperThreads(cores = os.availableParallelism()): number {
  return Math.max(2, Math.min(8, Math.floor((cores - 2) / MACHINE_LANE_SLOTS.transcribe)));
}

export async function transcribeLocally(
  source: string,
  options: { language?: string; signal?: AbortSignal } = {},
): Promise<{ segments: TranscriptSegment[]; language: string | null }> {
  const binary = whisperBinary();
  const models = whisperModels();
  if (!binary || !models)
    throw new Error(
      'The Transcripts pack is not installed on this computer. Install it under Settings › Providers › Local (install_model_packs({packs: ["transcripts"]})).',
    );
  const work = await mkdtemp(path.join(os.tmpdir(), "valryn-whisper-"));
  try {
    const input = path.join(work, "sound.wav");
    await run(ffmpegPath(), ["-v", "error", "-y", "-i", source, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", input], {
      timeout: 600_000,
      signal: options.signal,
    });
    const output = path.join(work, "heard");
    // Without -np whisper-cli logs where each stretch of voice sits on the file's clock and on the clock it
    // transcribed (the stretches joined, silence cut out); its token times are on the second, so they are mapped back.
    const args = [
      "-m",
      models.model,
      "-f",
      input,
      "-l",
      options.language ?? "auto",
      "--vad",
      "-vm",
      models.vad,
      "-t",
      String(whisperThreads()),
      "-ojf",
      "-of",
      output,
    ];
    const recognize = (program: string) => run(program, args, { timeout: 3_600_000, signal: options.signal, maxBuffer: 64 * 1024 * 1024 });
    const gpu = whisperGpuBinary();
    let stderr: string;
    try {
      ({ stderr } = await recognize(gpu ?? binary));
    } catch (error) {
      // A GPU build that cannot run here (a driver too old, a card it does not support) falls back to the CPU build.
      if (!gpu || options.signal?.aborted) throw error;
      cudaFailed = true;
      ({ stderr } = await recognize(binary));
    }
    const onFile = vadClock(stderr);
    const written = JSON.parse(await readFile(`${output}.json`, "utf8")) as {
      result?: { language?: string };
      transcription?: Array<{ offsets?: { from?: number; to?: number }; text?: string; tokens?: WhisperToken[] }>;
    };
    return {
      language: written.result?.language ?? null,
      segments: (written.transcription ?? []).map((entry) => {
        // The full JSON gives each token's probability; control tokens ([_BEG_], [_TT_299]) are not words.
        const tokens = (entry.tokens ?? []).filter((token) => typeof token.p === "number" && !/^\[_.*\]$/.test(token.text ?? ""));
        const timed = onFile
          ? tokens.flatMap((token) =>
              token.offsets?.from === undefined || token.offsets.to === undefined
                ? []
                : [{ ...token, offsets: { from: onFile(token.offsets.from / 1000) * 1000, to: onFile(token.offsets.to / 1000) * 1000 } }],
            )
          : tokens;
        // whisper.cpp maps a segment's own bounds coarsely (seconds off where silence was cut); its mapped tokens bound it instead.
        const spoken = timed.filter((token) => /[\p{L}\p{N}]/u.test(token.text ?? ""));
        const start_s = onFile && spoken.length ? spoken[0].offsets!.from! / 1000 : (entry.offsets?.from ?? 0) / 1000;
        const end_s = onFile && spoken.length ? Math.max(start_s, spoken.at(-1)!.offsets!.to! / 1000) : (entry.offsets?.to ?? 0) / 1000;
        const words = tokenWords(timed, start_s, end_s);
        return {
          start_s,
          end_s,
          text: entry.text ?? "",
          ...(tokens.length ? { confidence: tokens.reduce((sum, token) => sum + token.p!, 0) / tokens.length } : {}),
          ...(words.length ? { words } : {}),
        };
      }),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** whisper-cli's gap between stretches of voice (`--vad-samples-overlap`, 0.1 s by default): kept as silence after each one. */
const VAD_OVERLAP_S = 0.1;

/**
 * A time on the clock whisper.cpp transcribed with voice-activity detection
 * (the stretches of voice joined) as a time on the file's own clock, from
 * the stretches whisper-cli logs (`vad_segment_info`). whisper.cpp maps its
 * segments' bounds itself, coarsely, and leaves its tokens' times on the
 * joined clock, seconds early by the silence cut before them. Null when the
 * log names no stretch: the times are then the file's own.
 */
export function vadClock(log: string): ((seconds: number) => number) | null {
  const stretches = [
    ...log.matchAll(/vad_segment_info: orig_start: ([\d.]+), orig_end: ([\d.]+), vad_start: ([\d.]+), vad_end: ([\d.]+)/g),
  ].map((match) => ({ start: Number(match[1]), end: Number(match[2]), joined: Number(match[3]) }));
  if (!stretches.length) return null;
  return (seconds) => {
    const stretch = stretches.findLast((entry) => entry.joined <= seconds + 1e-6) ?? stretches[0];
    return Math.max(stretch.start, Math.min(stretch.start + (seconds - stretch.joined), stretch.end + VAD_OVERLAP_S));
  };
}

interface WhisperToken {
  text?: string;
  p?: number;
  offsets?: { from?: number; to?: number };
}

const WIDE_START = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const WIDE_END = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u;

/**
 * A segment's tokens as words with times. whisper.cpp times every token of
 * its full JSON (`-ojf` turns token timestamps on); a word runs from a token
 * that starts with a space to the next, punctuation held with the word
 * before. Chinese and Japanese, written without spaces, start a word at each
 * token of theirs; a token that is only a broken piece of a character
 * (U+FFFD) adds its time to the word before. Times are kept inside the
 * segment; a segment whose tokens are untimed gives no words, and is then
 * timed as a whole.
 */
export function tokenWords(tokens: WhisperToken[], start_s: number, end_s: number): TranscriptWord[] {
  const words: TranscriptWord[] = [];
  const clamp = (seconds: number) => Math.min(end_s, Math.max(start_s, seconds));
  for (const token of tokens) {
    if (token.offsets?.from === undefined || token.offsets.to === undefined) continue;
    const text = (token.text ?? "").replace(/\uFFFD/g, "");
    const from = clamp(token.offsets.from / 1000),
      to = clamp(token.offsets.to / 1000);
    const last = words.at(-1);
    const spoken = /[\p{L}\p{N}]/u.test(text);
    if (last && (!spoken || !(/^\s/.test(text) || WIDE_START.test(text) || WIDE_END.test(last.word)))) {
      last.word += text;
      last.end_s = Math.max(last.end_s, to);
    } else if (text.trim()) words.push({ word: text, start_s: from, end_s: Math.max(from, to) });
  }
  if (!words.length || words.every((word) => word.end_s <= word.start_s)) return [];
  return words.map((word) => ({ ...word, word: word.word.trim() })).filter((word) => /[\p{L}\p{N}]/u.test(word.word));
}
