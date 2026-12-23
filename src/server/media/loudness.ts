import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { setBounded } from "../bounded-map";
import { ffmpegPath } from "./ffmpeg";
import { pruneCacheDir, touchCacheEntry } from "./cache-prune";

const run = promisify(execFile);

/** Measurements kept in memory: a trim measures a new span each time, and the file cache keeps every one. */
export const LOUDNESS_MEMORY_MAX = 5_000;

/*
  The cut's sound levels, in one place. Each clip is measured once (EBU R128)
  and gained to its bus's target, so lines from different takes and voices sit
  level and music sits under them; a clip's own gain_db and its bus's trim move
  it from there. The finished mix is then brought to the delivery's integrated
  loudness and held under the true-peak ceiling by a limiter.
*/

/** Volume profiles: named loudness targets for `cut.json` `mix.lufs`, which may hold any value in LUFS_RANGE. */
export const DELIVERY_TARGETS = {
  // YouTube, TikTok and Instagram all normalise playback near -14.
  social: { label: "YouTube / TikTok / Instagram", lufs: -14 },
  web: { label: "Web / podcast", lufs: -16 },
  broadcast: { label: "Broadcast", lufs: -23 },
} as const;
export type DeliveryTarget = keyof typeof DELIVERY_TARGETS;
export const DEFAULT_DELIVERY: DeliveryTarget = "social";
/** The integrated loudness a mix may be brought to. */
export const LUFS_RANGE = { min: -30, max: -8 } as const;

/** The profile whose loudness is exactly `lufs`, or null for a custom value. */
export function deliveryProfile(lufs: number): DeliveryTarget | null {
  return (Object.keys(DELIVERY_TARGETS) as DeliveryTarget[]).find((name) => DELIVERY_TARGETS[name].lufs === lufs) ?? null;
}

/** No export's true peak goes above this. */
export const TRUE_PEAK_CEILING_DBTP = -1;

/**
 * Where each bus's clips are levelled to before the mix is brought to its
 * delivery target: dialogue is the anchor, narration level with it, a take's
 * sound without dialogue (effects and atmosphere) below it, music well below
 * and ducked under dialogue and narration besides.
 */
export const BUS_TARGETS_LUFS = {
  dialogue: -20,
  narration: -20,
  effects: -26,
  music: -28,
} as const;
export type Bus = keyof typeof BUS_TARGETS_LUFS;
export const BUSES = Object.keys(BUS_TARGETS_LUFS) as Bus[];

/**
 * How far levelling may lift a clip on each bus: speech and music up to 12 dB,
 * so a quiet line or bed is heard; effects and atmosphere never, so a take
 * that is quiet on purpose (a still room) stays quiet. Any clip may be cut by
 * up to LEVEL_MAX_CUT_DB.
 */
export const LEVEL_MAX_BOOST_DB: Record<Bus, number> = { dialogue: 12, narration: 12, effects: 0, music: 12 };
export const LEVEL_MAX_CUT_DB = -24;

/**
 * How music ducks: a compressor on the bed keyed by the film's sound and any
 * speech over it. Above `threshold` (linear, about -30.5 dBFS) each dB of key
 * takes (1 - 1/ratio) dB off the music.
 */
export const DUCK = { threshold: 0.03, ratio: 8, attack_ms: 20, release_ms: 400 } as const;
export const DUCK_THRESHOLD_DBFS = 20 * Math.log10(DUCK.threshold);

/** The ffmpeg filter that ducks `bed` under `key` into `out`. */
export function duckFilter(bed: string, key: string, out: string): string {
  return `[${bed}][${key}]sidechaincompress=threshold=${DUCK.threshold}:ratio=${DUCK.ratio}:attack=${DUCK.attack_ms}:release=${DUCK.release_ms}[${out}]`;
}

/**
 * Estimated duck depth under a line at the dialogue target: how far the key
 * sits above the threshold, times the ratio's share. An estimate from the
 * settings (the compressor reads RMS, not LUFS), not a measurement.
 */
export function estimatedDuckDb(): number {
  return Math.round((BUS_TARGETS_LUFS.dialogue - DUCK_THRESHOLD_DBFS) * (1 - 1 / DUCK.ratio));
}

/** Below this a measurement is silence, not a level. */
const SILENCE_LUFS = -60;

export interface Loudness {
  /** Integrated loudness in LUFS; null when the sound is silent or too short to gate. */
  integrated_lufs: number | null;
  /** True peak in dBTP (4x oversampled); null when there is no sound. */
  true_peak_dbtp: number | null;
  /** Loudness range in LU; null when not measurable. */
  lra_lu: number | null;
}

/** A file with no sound to measure. */
const SOUNDLESS: Loudness = { integrated_lufs: null, true_peak_dbtp: null, lra_lu: null };

const cacheRoot = process.env.VALRYN_CACHE_DIR
  ? path.join(path.resolve(process.env.VALRYN_CACHE_DIR), "loudness")
  : path.resolve(process.cwd(), "data", "cache", "loudness");

/** Remove measurements unused for 30 days, past 64 MB the least recently used, and interrupted writes. */
export function pruneLoudness(now = Date.now(), maxBytes = 64 * 1024 * 1024): Promise<number> {
  return pruneCacheDir(cacheRoot, {
    now,
    maxBytes,
    isEntry: (name) => /^[0-9a-f]{64}\.json$/.test(name),
    isTemporary: (name) => /^[0-9a-f]{64}\.json\.\d+\.\d+\.tmp$/.test(name),
  });
}

declare global {
  // eslint-disable-next-line no-var
  var __valrynLoudness: Map<string, Promise<Loudness>> | undefined;
}

function number(text: string, label: RegExp): number | null {
  const all = [...text.matchAll(label)];
  const value = all.length ? Number(all[all.length - 1][1]) : NaN;
  return Number.isFinite(value) ? value : null;
}

/** Measure a file's sound now, uncached: `ebur128` over the range, or the whole file. */
export async function measureNow(file: string, range?: { from_s: number; duration_s: number }, track?: number): Promise<Loudness> {
  const { stderr } = await run(
    ffmpegPath(),
    [
      "-hide_banner",
      "-nostats",
      ...(range ? ["-ss", String(Math.max(0, range.from_s)), "-t", String(Math.max(0.01, range.duration_s))] : []),
      "-i",
      file,
      "-vn",
      ...(track === undefined ? [] : ["-map", `0:a:${track}`]),
      "-af",
      "ebur128=peak=true:framelog=verbose",
      "-f",
      "null",
      "-",
    ],
    { timeout: 300_000, maxBuffer: 64 * 1024 * 1024 },
  );
  const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
  const integrated = number(summary, /I:\s+(-?[\d.]+|-inf) LUFS/g);
  const peak = number(summary, /Peak:\s+(-?[\d.]+|-inf) dBFS/g);
  return {
    integrated_lufs: integrated !== null && integrated > SILENCE_LUFS ? integrated : null,
    true_peak_dbtp: peak !== null && peak > -120 ? peak : null,
    lra_lu: integrated !== null && integrated > SILENCE_LUFS ? number(summary, /LRA:\s+([\d.]+) LU/g) : null,
  };
}

/**
 * A file's loudness over a range (or the whole file), measured once per file
 * version and range. Kept in the app's cache, not the project, so measuring
 * never looks like an edit to the folder watcher.
 */
export async function measureLoudness(file: string, range?: { from_s: number; duration_s: number }): Promise<Loudness> {
  const info = await stat(file);
  const span = range ? [Math.round(range.from_s * 1000), Math.round(range.duration_s * 1000)] : null;
  const key = createHash("sha256")
    .update(JSON.stringify([file, info.size, info.mtimeMs, span]))
    .digest("hex");
  const memory = (globalThis.__valrynLoudness ??= new Map());
  const known = memory.get(key);
  if (known) return known;
  const work = (async () => {
    const target = path.join(cacheRoot, `${key}.json`);
    try {
      const known = JSON.parse(await readFile(target, "utf8")) as Loudness;
      await touchCacheEntry(target);
      return known;
    } catch {
      /* Not measured yet. */
    }
    const measured = await measureNow(file, range && { from_s: span![0] / 1000, duration_s: span![1] / 1000 }).catch((error) => {
      /*
        A file with no sound (a silent graphics take) has nothing to measure, and
        that is as lasting as a level: it is kept like one, all null, so it is not
        measured again on every read of the cut. Any other failure (a file still
        being written) is measured again next time.
      */
      if (/does not contain any stream/.test(String((error as { stderr?: unknown }).stderr ?? ""))) return SOUNDLESS;
      throw error;
    });
    await mkdir(cacheRoot, { recursive: true });
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, JSON.stringify(measured));
    await rename(temporary, target).catch(() => unlink(temporary).catch(() => {}));
    return measured;
  })();
  setBounded(memory, key, work, LOUDNESS_MEMORY_MAX);
  work.catch(() => memory.delete(key));
  return work;
}

/** The gain that brings a clip measured at `lufs` to its bus target, within the levelling bounds; 0 when unmeasurable. */
export function levelGain(bus: Bus, lufs: number | null): number {
  if (lufs === null) return 0;
  const gain = BUS_TARGETS_LUFS[bus] - lufs;
  return Math.round(Math.max(LEVEL_MAX_CUT_DB, Math.min(LEVEL_MAX_BOOST_DB[bus], gain)) * 10) / 10;
}

/** Each step of `momentaryLoudness`, in seconds. */
const MOMENT_S = 0.1;
/** Speech is present where the voice's momentary loudness is within this many LU of its own integrated loudness. */
export const SPEECH_WITHIN_LU = 20;

/**
 * A file's momentary loudness (EBU R128, a 400 ms window) every 100 ms, and
 * its integrated loudness: what `busLoudness` compares across stems.
 */
export async function momentaryLoudness(file: string): Promise<{ moments: number[]; integrated_lufs: number | null }> {
  // ebur128 logs each frame only at FFmpeg's verbose level.
  const { stderr } = await run(
    ffmpegPath(),
    ["-hide_banner", "-nostats", "-v", "verbose", "-i", file, "-vn", "-af", "ebur128=framelog=verbose", "-f", "null", "-"],
    { timeout: 300_000, maxBuffer: 256 * 1024 * 1024 },
  );
  const moments = [...stderr.matchAll(/\bt:\s*[\d.]+\s+TARGET:.*?\bM:\s*(-?[\d.]+|-inf|nan)/g)].map((match) => Number(match[1]) || -120);
  const integrated = number(stderr.slice(stderr.lastIndexOf("Summary:")), /I:\s+(-?[\d.]+|-inf) LUFS/g);
  return { moments, integrated_lufs: integrated !== null && integrated > SILENCE_LUFS ? integrated : null };
}

/**
 * How the finished mix's voice and music sit together, measured on its stems
 * as the render mixed them: `voice` (speech cues, and the takes' own sound
 * where a take has a spoken line), `music_dry` (the music before ducking) and
 * `music_wet` (after). Speech is present where the voice is within
 * SPEECH_WITHIN_LU of its integrated loudness; music is playing where the dry
 * music is above silence. Levels are energy averages of momentary loudness
 * over those moments, moved by `gain_db` (what mastering applied) so they read
 * at the delivered level; differences do not depend on it. Null where there
 * is nothing to compare: no speech, no music, or no music during speech.
 */
export interface BusLoudness {
  basis: "measured";
  speech_s: number;
  music_s: number;
  voice_lufs: number | null;
  music_under_speech_lufs: number | null;
  music_in_gaps_lufs: number | null;
  duck_db: number | null;
  voice_to_music_lu: number | null;
}

export function busLoudness(
  voice: { moments: number[]; integrated_lufs: number | null },
  dry: number[],
  wet: number[],
  gain_db: number,
): BusLoudness {
  const frames = Math.min(voice.moments.length, dry.length, wet.length);
  const speech = (index: number) =>
    voice.integrated_lufs !== null &&
    voice.moments[index] > SILENCE_LUFS &&
    voice.moments[index] >= voice.integrated_lufs - SPEECH_WITHIN_LU;
  const playing = (index: number) => dry[index] > SILENCE_LUFS;
  const indexes = Array.from({ length: frames }, (_, index) => index);
  const average = (values: number[]) =>
    values.length ? 10 * Math.log10(values.reduce((sum, value) => sum + 10 ** (value / 10), 0) / values.length) : null;
  const round = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);
  const delivered = (value: number | null) => round(value === null ? null : value + gain_db);
  const spoken = indexes.filter(speech);
  const under = spoken.filter(playing);
  const gaps = indexes.filter((index) => playing(index) && !speech(index));
  const voiceLevel = average(spoken.map((index) => voice.moments[index]));
  const wetUnder = average(under.map((index) => wet[index]));
  const dryUnder = average(under.map((index) => dry[index]));
  return {
    basis: "measured",
    speech_s: round(spoken.length * MOMENT_S)!,
    music_s: round(indexes.filter(playing).length * MOMENT_S)!,
    voice_lufs: delivered(voiceLevel),
    music_under_speech_lufs: delivered(wetUnder),
    music_in_gaps_lufs: delivered(average(gaps.map((index) => wet[index]))),
    duck_db: dryUnder !== null && wetUnder !== null ? round(dryUnder - wetUnder) : null,
    voice_to_music_lu: voiceLevel !== null && wetUnder !== null ? round(voiceLevel - wetUnder) : null,
  };
}
