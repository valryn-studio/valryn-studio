import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gradeColour, type GradeParams } from "./grade";
import { ffmpegPath } from "./ffmpeg";

/*
  Shot matching: clips of one scene brought to look shot together. A frame
  of each clip is measured (brightness, contrast, warmth, tint, saturation);
  the scene's target is the median of each, so its most typical clip barely
  moves and outliers come in. Each clip's grade is then fitted by searching
  the grade's own sliders through gradeColour, the very maths the LUT is
  compiled from, so what is fitted is what renders. Nothing here writes.
*/

const run = promisify(execFile);
type RGB = [number, number, number];

/** A frame's pixels (display values 0 to 1), small: matching needs colour, not detail. */
export async function sampleFrame(file: string, at_s: number | null): Promise<RGB[]> {
  const seek = at_s === null ? [] : ["-ss", String(Math.max(0, at_s))];
  const { stdout } = await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      ...seek,
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      "scale=64:64:force_original_aspect_ratio=decrease",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 1 << 20, timeout: 60_000 },
  );
  const pixels: RGB[] = [];
  for (let index = 0; index + 2 < stdout.length; index += 3)
    pixels.push([stdout[index] / 255, stdout[index + 1] / 255, stdout[index + 2] / 255]);
  if (!pixels.length) throw new Error("No frame could be read.");
  return pixels;
}

export interface FrameStats {
  brightness: number;
  contrast: number;
  warmth: number;
  tint: number;
  saturation: number;
}
const KEYS: Array<keyof FrameStats> = ["brightness", "contrast", "warmth", "tint", "saturation"];
/** How much each measure counts when fitting: brightness and casts are what the eye catches first between cuts. */
const WEIGHTS: FrameStats = { brightness: 8, contrast: 0.5, warmth: 1, tint: 1, saturation: 0.5 };

export function frameStats(pixels: RGB[]): FrameStats {
  let sum = 0,
    square = 0,
    saturation = 0;
  for (const [r, g, b] of pixels) {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += y;
    square += y * y;
    saturation += Math.max(r, g, b) - Math.min(r, g, b);
  }
  const n = pixels.length;
  const mean = sum / n;
  // Everything but brightness relative to it, so exposure moves brightness alone and contrast cannot fake a smaller cast.
  const scale = Math.max(mean, 0.02);
  /*
    The cast is read from the frame's most neutral pixels (greys, whites,
    shadows), as a colourist reads it, so a close-up of skin or a red wall is
    not mistaken for a white-balance error.
  */
  const neutral = [...pixels]
    .sort((p, q) => Math.max(...p) - Math.min(...p) - (Math.max(...q) - Math.min(...q)))
    .slice(0, Math.max(1, Math.floor(n / 4)));
  let warmth = 0,
    tint = 0,
    level = 0;
  for (const [r, g, b] of neutral) {
    warmth += r - b;
    tint += g - (r + b) / 2;
    level += (r + g + b) / 3;
  }
  const neutralScale = Math.max(level / neutral.length, 0.02);
  return {
    brightness: mean,
    contrast: Math.sqrt(Math.max(0, square / n - mean * mean)) / scale,
    warmth: warmth / neutral.length / neutralScale,
    tint: tint / neutral.length / neutralScale,
    saturation: saturation / n / scale,
  };
}

/** A frame's measures with its black and white points (2nd and 98th percentile of luma), as measure_cut reports them. */
export interface FrameLevels extends FrameStats {
  black: number;
  white: number;
}

export function frameLevels(pixels: RGB[]): FrameLevels {
  const lumas = pixels.map(([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b).sort((a, b) => a - b);
  const at = (share: number) => lumas[Math.min(lumas.length - 1, Math.floor(lumas.length * share))];
  return { ...frameStats(pixels), black: at(0.02), white: at(0.98) };
}

/**
 * How much a cut from one frame to another jumps: the measures' weighted
 * distance, with the weights the fit uses, so brightness and casts count most.
 * Whole-frame measures also move with what a shot shows, so a high score
 * between two different setups can be the subject, not the light.
 */
export function jumpScore(from: FrameStats, to: FrameStats): number {
  return Math.sqrt(KEYS.reduce((total, key) => total + WEIGHTS[key] * (to[key] - from[key]) ** 2, 0));
}

/** Each measure's median across clips: the scene's look. */
export function sceneTarget(stats: FrameStats[]): FrameStats {
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };
  return Object.fromEntries(KEYS.map((key) => [key, median(stats.map((entry) => entry[key]))])) as unknown as FrameStats;
}

type Slider = "exposure" | "contrast" | "saturation" | "temperature" | "tint";
/** How far matching may move each slider: enough to fix a drifting take, not to remake it. */
const LIMITS: Record<Slider, number> = { exposure: 0.6, contrast: 0.2, saturation: 0.3, temperature: 0.6, tint: 0.6 };

/**
 * What each slider costs per unit, squared: the fit prefers the smallest
 * correction, so a slider that barely helps stays at zero, and brightness is
 * fixed with exposure rather than by bending contrast.
 */
const COST: Record<Slider, number> = { exposure: 0.0005, contrast: 0.03, saturation: 0.002, temperature: 0.001, tint: 0.001 };

/**
 * The sliders that bring `pixels` closest to `target`, rounded to the
 * editor's steps, zeros left out; `limited` when a slider needed all its
 * range, which means the clip differs in what it shows, not in how it was
 * shot, and should be left alone.
 */
export function fitGrade(pixels: RGB[], target: FrameStats): { grade: GradeParams; limited: boolean } {
  const sample = pixels.filter((_, index) => index % 2 === 0);
  const error = (grade: GradeParams) => {
    const stats = frameStats(sample.map((pixel) => gradeColour(pixel, grade)));
    const cost = (Object.keys(COST) as Slider[]).reduce(
      (total, key) => total + COST[key] * ((grade[key as keyof GradeParams] as number) ?? 0) ** 2,
      0,
    );
    return cost + KEYS.reduce((total, key) => total + WEIGHTS[key] * (stats[key] - target[key]) ** 2, 0);
  };
  const grade: Record<Slider, number> = { exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0 };
  let best = error(grade);
  /*
    In stages, as a colourist works: brightness and white balance first, then
    contrast and saturation, then all together in small steps. Fitted at
    once, contrast (which pivots on mid grey) would be bent to fix brightness.
  */
  const stages: Array<{ keys: Slider[]; steps: number[] }> = [
    { keys: ["exposure", "temperature", "tint"], steps: [0.2, 0.1, 0.05, 0.02] },
    { keys: ["contrast", "saturation"], steps: [0.1, 0.05, 0.02] },
    { keys: ["exposure", "contrast", "saturation", "temperature", "tint"], steps: [0.02] },
  ];
  for (const { keys, steps } of stages) {
    for (const step of steps) {
      for (let improved = true, rounds = 0; improved && rounds < 30; rounds++) {
        improved = false;
        for (const key of keys) {
          for (const direction of [1, -1]) {
            const value = Math.max(-LIMITS[key], Math.min(LIMITS[key], grade[key] + direction * step));
            if (value === grade[key]) continue;
            const tried = error({ ...grade, [key]: value });
            if (tried < best - 1e-9) {
              best = tried;
              grade[key] = value;
              improved = true;
            }
          }
        }
      }
    }
  }
  const out: GradeParams = {};
  for (const key of Object.keys(grade) as Slider[]) {
    const value = Math.round(grade[key] * 100) / 100;
    if (value) out[key] = value;
  }
  // Exposure and white balance at their limit mean a different subject; contrast and saturation are only held back.
  return {
    grade: out,
    limited: (["exposure", "temperature", "tint"] as Slider[]).some((key) => Math.abs(grade[key]) >= LIMITS[key] - 1e-9),
  };
}
