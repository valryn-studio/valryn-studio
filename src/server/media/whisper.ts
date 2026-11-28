import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { hostEntries } from '../comfy/manifest';
import { installRoot } from '../install-root';
import { ffmpegPath } from './ffmpeg';
import type { TranscriptSegment, TranscriptWord } from './transcript';

const run = promisify(execFile);

/*
  Speech recognition on this machine: whisper.cpp's `whisper-cli` executable
  (MIT, CPU build) with OpenAI's Whisper large-v3-turbo weights and the Silero
  voice-activity model, run by the worker like FFmpeg. ComfyUI has no
  speech-to-text node of its own, and no selection rents a container or pays an
  endpoint for it: every provider transcribes here.

  It is part of Valryn: the executable lives in `<installRoot>/whisper/`,
  downloaded on demand (the release archive does not carry it), and the Transcripts pack (`host_packs` in
  `config/models.json`, which pins every file and its sha256) is what the
  in-app installer fetches into that folder, executable and weights, when a
  checkout or an install lacks them.

  The executable resolves like FFmpeg (`ffmpeg.ts`): `VALRYN_WHISPER`, returned
  as given; then `<installRoot>/whisper/`; then `PATH`. Unlike FFmpeg a miss is
  reported as null rather than left to a failed spawn, because `transcribe`
  refuses with the pack to install before it queues anything.
*/

/** The Transcripts pack and its entries in `config/models.json`. */
export const TRANSCRIPTS_PACK = 'transcripts';
export const WHISPER_CLI_ENTRY = 'whisper-cli';
export const WHISPER_MODEL_ENTRY = 'whisper-large-v3-turbo';
export const WHISPER_VAD_ENTRY = 'whisper-vad-silero';

const executable = () => (process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli');

export function whisperBinary(): string | null {
  const configured = process.env.VALRYN_WHISPER?.trim();
  if (configured) return configured;
  const bundled = path.join(installRoot(), 'whisper', executable());
  if (existsSync(bundled)) return bundled;
  for (const folder of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(folder, executable());
    if (folder && existsSync(candidate)) return candidate;
  }
  return null;
}

/** The weights folder: `VALRYN_WHISPER_MODELS`, else where the Transcripts pack installs them. */
function modelPath(entryId: string): string | null {
  const entry = hostEntries(TRANSCRIPTS_PACK).find((item) => item.id === entryId);
  if (!entry || entry.kind !== 'file') return null;
  const folder = process.env.VALRYN_WHISPER_MODELS?.trim();
  return folder ? path.join(folder, entry.filename) : path.join(installRoot(), entry.directory, entry.filename);
}

export function whisperModels(): { model: string; vad: string } | null {
  const model = modelPath(WHISPER_MODEL_ENTRY), vad = modelPath(WHISPER_VAD_ENTRY);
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
export async function transcribeLocally(source: string, options: { language?: string; signal?: AbortSignal } = {}): Promise<{ segments: TranscriptSegment[]; language: string | null }> {
  const binary = whisperBinary();
  const models = whisperModels();
  if (!binary || !models) throw new Error('The Transcripts pack is not installed on this computer. Install it under Settings › Providers › Local (install_model_packs({packs: ["transcripts"]})).');
  const work = await mkdtemp(path.join(os.tmpdir(), 'valryn-whisper-'));
  try {
    const input = path.join(work, 'sound.wav');
    await run(ffmpegPath(), ['-v', 'error', '-y', '-i', source, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', input], { timeout: 600_000, signal: options.signal });
    const output = path.join(work, 'heard');
    await run(binary, ['-m', models.model, '-f', input, '-l', options.language ?? 'auto', '--vad', '-vm', models.vad,
      '-t', String(Math.max(2, Math.min(8, os.availableParallelism() - 2))), '-np', '-ojf', '-of', output],
      { timeout: 3_600_000, signal: options.signal, maxBuffer: 16 * 1024 * 1024 });
    const written = JSON.parse(await readFile(`${output}.json`, 'utf8')) as {
      result?: { language?: string };
      transcription?: Array<{ offsets?: { from?: number; to?: number }; text?: string; tokens?: WhisperToken[] }>;
    };
    return {
      language: written.result?.language ?? null,
      segments: (written.transcription ?? []).map((entry) => {
        // The full JSON gives each token's probability; control tokens ([_BEG_], [_TT_299]) are not words.
        const tokens = (entry.tokens ?? []).filter((token) => typeof token.p === 'number' && !/^\[_.*\]$/.test(token.text ?? ''));
        const start_s = (entry.offsets?.from ?? 0) / 1000, end_s = (entry.offsets?.to ?? 0) / 1000;
        const words = tokenWords(tokens, start_s, end_s);
        return {
          start_s, end_s, text: entry.text ?? '',
          ...(tokens.length ? { confidence: tokens.reduce((sum, token) => sum + token.p!, 0) / tokens.length } : {}),
          ...(words.length ? { words } : {}),
        };
      }),
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

interface WhisperToken { text?: string; p?: number; offsets?: { from?: number; to?: number } }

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
    const text = (token.text ?? '').replace(/\uFFFD/g, '');
    const from = clamp(token.offsets.from / 1000), to = clamp(token.offsets.to / 1000);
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
