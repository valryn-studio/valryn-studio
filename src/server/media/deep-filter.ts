import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ffmpegPath, ffprobePath } from "./ffmpeg";
import { bundledFile } from "./install-paths";

const run = promisify(execFile);

/*
  DeepFilterNet 3 on this machine: its official `deep-filter` executable (MIT
  or Apache-2.0, model built in, CPU), run by the worker like FFmpeg, whatever
  provider is selected. It makes the effects track beside a clean voice: the
  clean voice itself is AuK's (`queue/media/voice.ts`), which regenerates the
  speech rather than filtering it, so it does not line up with its source
  sample for sample and cannot be subtracted from it. DeepFilterNet's voice
  does, so the source less that voice is everything but the voice.

  It is part of Valryn: the release archive carries it in
  `<installRoot>/bundled/deep-filter/`, and the Voice clean-up pack (`host_packs` in
  `config/models.json`, which pins each platform's build and its sha256) is
  what the in-app installer fetches there when a checkout or an install lacks
  it. It resolves like FFmpeg (`ffmpeg.ts`): `VALRYN_DEEP_FILTER`, returned as
  given; then `<installRoot>/bundled/deep-filter/`; then `PATH`. A miss is null, so
  `enhance_voice` refuses with the pack to install before it queues anything.
*/

/** The Voice clean-up pack in `config/models.json`. */
export const DEEP_FILTER_PACK = "voice";

export function deepFilterBinary(): string | null {
  const configured = process.env.VALRYN_DEEP_FILTER?.trim();
  if (configured) return configured;
  const name = process.platform === "win32" ? "deep-filter.exe" : "deep-filter";
  const bundled = bundledFile("deep-filter", name);
  if (existsSync(bundled)) return bundled;
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = path.join(folder, name);
    if (folder && existsSync(candidate)) return candidate;
  }
  return null;
}

/** The model's own rate: input is resampled to it and output comes back at it. */
export const DEEP_FILTER_RATE = 48000;

/**
 * A file's sound, cleaned: decoded to 48 kHz mono, filtered with the model's
 * delay compensated (`-D`, so the clean track lines up with its picture), and
 * written to `output` as 48 kHz WAV. The source is only read.
 */
export async function enhanceVoiceLocally(source: string, output: string, signal?: AbortSignal): Promise<void> {
  const binary = deepFilterBinary();
  if (!binary)
    throw new Error(
      'The Voice clean-up pack is not installed on this computer. Install it under Settings › Providers › Local (install_model_packs({packs: ["voice"]})).',
    );
  const work = await mkdtemp(path.join(os.tmpdir(), "valryn-deepfilter-"));
  try {
    const input = path.join(work, "voice.wav");
    await run(
      ffmpegPath(),
      ["-v", "error", "-y", "-i", source, "-vn", "-ac", "1", "-ar", String(DEEP_FILTER_RATE), "-c:a", "pcm_s16le", input],
      { timeout: 600_000, signal },
    );
    const outDir = path.join(work, "out");
    await run(binary, ["-D", "-o", outDir, input], { timeout: 1_800_000, signal, maxBuffer: 16 * 1024 * 1024 });
    const written = (await readdir(outDir)).find((name) => name.toLowerCase().endsWith(".wav"));
    if (!written) throw new Error("deep-filter wrote no file.");
    // Delay compensation drops the model's lookahead from the end; padded back, the clean track is exactly as long as its source.
    const { stdout } = await run(ffprobePath(), ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", input], {
      timeout: 60_000,
    });
    const length = Number(stdout.trim());
    await run(
      ffmpegPath(),
      [
        "-v",
        "error",
        "-y",
        "-i",
        path.join(outDir, written),
        ...(length > 0 ? ["-af", `apad=whole_dur=${length}`, "-t", String(length)] : []),
        "-c:a",
        "pcm_s16le",
        "-ar",
        String(DEEP_FILTER_RATE),
        output,
      ],
      { timeout: 600_000, signal },
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Everything in `source` but its voice: the source less `clean`, a version of
 * it lined up sample for sample (DeepFilterNet's, from enhanceVoiceLocally),
 * written to `output` as 48 kHz stereo WAV.
 */
export async function writeEffects(source: string, clean: string, output: string, signal?: AbortSignal): Promise<void> {
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      "-i",
      source,
      "-i",
      clean,
      "-filter_complex",
      "[0:a:0]aresample=48000,aformat=channel_layouts=stereo[mix];[1:a:0]aresample=48000,aformat=channel_layouts=stereo,volume=-1,apad[voice];[mix][voice]amix=inputs=2:normalize=0:duration=first[rest]",
      "-map",
      "[rest]",
      "-c:a",
      "pcm_s16le",
      output,
    ],
    { timeout: 600_000, signal },
  );
}

/** A source's effects track: its voice cleaned by DeepFilterNet here, then taken out of it (writeEffects). */
export async function writeEffectsLocally(source: string, output: string, signal?: AbortSignal): Promise<void> {
  const work = await mkdtemp(path.join(os.tmpdir(), "valryn-effects-"));
  try {
    const voice = path.join(work, "voice.wav");
    await enhanceVoiceLocally(source, voice, signal);
    await writeEffects(source, voice, output, signal);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
