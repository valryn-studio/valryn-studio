import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { findLook, lookColour } from "./looks";

/*
  Colour grades, compiled once to a 3D LUT. A grade's parameters (and its
  built-in look, media/looks.ts, and any .cube the project holds) become one 33-point `.cube`, cached by the
  hash of what went into it. The renderer applies it with FFmpeg's `lut3d`
  and the editor's player with the same file as a WebGL 3D texture, both
  interpolating tetrahedrally, so the preview and the export match by
  construction (sprint spike S6: mean ΔE 0.38 between the two).

  The maths works on display values (0 to 1) except exposure and white
  balance, which act on linear light as a camera's would.
*/

export interface GradeParams {
  /** A built-in look by id (media/looks.ts), applied first. */
  look?: string | null;
  /** How much of the built-in look, 0 to 1; 1 when absent. */
  look_strength?: number;
  /** Written by shot matching; changes no colour. */
  match?: boolean;
  /** A .cube look in the project, applied after the built-in one. */
  lut?: string | null;
  /** Stops, -4 to 4. */
  exposure?: number;
  /** -1 to 1, around mid grey. */
  contrast?: number;
  /** -1 (grey) to 1 (twice as saturated). */
  saturation?: number;
  /** -1 (cooler) to 1 (warmer). */
  temperature?: number;
  /** -1 (greener) to 1 (more magenta). */
  tint?: number;
  /** -1 to 1: darken or brighten the highlights, then the shadows, leaving black and white where they are. */
  highlights?: number;
  shadows?: number;
  /** Per channel, -0.5 to 0.5: shadows, mids, highlights. */
  lift?: [number, number, number];
  gamma?: [number, number, number];
  gain?: [number, number, number];
}

/** Points per side of every compiled LUT. */
export const LUT_SIZE = 33;

const cacheRoot = process.env.VALRYN_CACHE_DIR
  ? path.join(path.resolve(process.env.VALRYN_CACHE_DIR), "luts")
  : path.resolve(process.cwd(), "data", "cache", "luts");

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const toDisplay = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(Math.max(0, v), 1 / 2.4) - 0.055);
const clamp = (v: number) => Math.max(0, Math.min(1, v));

/** True when a grade changes nothing, so no LUT is applied at all. */
export function isIdentity(grade: GradeParams | null | undefined): boolean {
  if (!grade) return true;
  const zero = (value: number | undefined) => !value;
  const zeros = (value: [number, number, number] | undefined) => !value || value.every((entry) => !entry);
  return (
    !grade.lut &&
    !grade.look &&
    zero(grade.exposure) &&
    zero(grade.highlights) &&
    zero(grade.shadows) &&
    zero(grade.contrast) &&
    zero(grade.saturation) &&
    zero(grade.temperature) &&
    zero(grade.tint) &&
    zeros(grade.lift) &&
    zeros(grade.gamma) &&
    zeros(grade.gain)
  );
}

/** One colour through a grade's parameters (not its .cube look). */
export function gradeColour(rgb: [number, number, number], grade: GradeParams): [number, number, number] {
  let [r, g, b] = rgb;
  // Exposure and white balance in linear light.
  const stops = Math.pow(2, grade.exposure ?? 0);
  const warm = grade.temperature ?? 0;
  const tint = grade.tint ?? 0;
  const balance = [1 + 0.3 * warm, 1 - 0.25 * tint, 1 - 0.3 * warm];
  [r, g, b] = [r, g, b].map((value, index) => toDisplay(toLinear(value) * stops * balance[index]));
  // Lift, gamma and gain per channel, then contrast about mid grey, then saturation about luma.
  const lift = grade.lift ?? [0, 0, 0];
  const gamma = grade.gamma ?? [0, 0, 0];
  const gain = grade.gain ?? [0, 0, 0];
  [r, g, b] = [r, g, b].map((value, index) => {
    const lifted = clamp((1 + gain[index]) * (value + lift[index] * (1 - value)));
    return Math.pow(lifted, 1 / Math.max(0.05, 1 + gamma[index]));
  });
  // Highlights and shadows move luma in their own range, weighted to vanish at black and white.
  if (grade.highlights || grade.shadows) {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (y > 1e-4) {
      const lifted = y + (0.4 * ((grade.shadows ?? 0) * 6.75 * y * (1 - y) ** 2 + (grade.highlights ?? 0) * 6.75 * y ** 2 * (1 - y))) / 1.5;
      const ratio = Math.max(0, lifted) / y;
      [r, g, b] = [r * ratio, g * ratio, b * ratio].map(clamp);
    }
  }
  const contrast = 1 + (grade.contrast ?? 0);
  [r, g, b] = [r, g, b].map((value) => (value - 0.5) * contrast + 0.5);
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const saturation = 1 + (grade.saturation ?? 0);
  return [clamp(luma + (r - luma) * saturation), clamp(luma + (g - luma) * saturation), clamp(luma + (b - luma) * saturation)];
}

export interface Cube {
  size: number;
  data: Float32Array;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
}

/** Read a .cube (3D only), as Resolve, Premiere and FFmpeg write it. */
export function parseCube(text: string): Cube {
  let size = 0;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const values: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || /^TITLE/i.test(line)) continue;
    const words = line.split(/\s+/);
    if (/^LUT_3D_SIZE$/i.test(words[0])) {
      size = Number(words[1]);
      continue;
    }
    if (/^LUT_1D_SIZE$/i.test(words[0])) throw new Error("Only 3D .cube files are supported.");
    if (/^DOMAIN_MIN$/i.test(words[0])) {
      domainMin = words.slice(1, 4).map(Number) as [number, number, number];
      continue;
    }
    if (/^DOMAIN_MAX$/i.test(words[0])) {
      domainMax = words.slice(1, 4).map(Number) as [number, number, number];
      continue;
    }
    if (/^[A-Z_]+$/i.test(words[0])) continue;
    if (words.length !== 3 || words.some((word) => !Number.isFinite(Number(word))))
      throw new Error(`Unreadable .cube line: ${line.slice(0, 40)}`);
    values.push(...words.map(Number));
  }
  if (!(size >= 2 && size <= 256)) throw new Error("The .cube has no LUT_3D_SIZE between 2 and 256.");
  if (values.length !== size * size * size * 3)
    throw new Error(`The .cube should hold ${size ** 3} colours and holds ${values.length / 3}.`);
  return { size, data: Float32Array.from(values), domainMin, domainMax };
}

/** A colour looked up in a cube, trilinearly (red varies fastest in the file). */
export function sampleCube(cube: Cube, rgb: [number, number, number]): [number, number, number] {
  const n = cube.size - 1;
  const at = rgb.map((value, axis) => clamp((value - cube.domainMin[axis]) / (cube.domainMax[axis] - cube.domainMin[axis] || 1)) * n);
  const lo = at.map(Math.floor).map((value) => Math.min(value, n - 1));
  const f = at.map((value, axis) => value - lo[axis]);
  const out: [number, number, number] = [0, 0, 0];
  for (let corner = 0; corner < 8; corner++) {
    const d = [corner & 1, (corner >> 1) & 1, (corner >> 2) & 1];
    const weight = d.reduce((product, bit, axis) => product * (bit ? f[axis] : 1 - f[axis]), 1);
    if (!weight) continue;
    const index = ((lo[2] + d[2]) * cube.size * cube.size + (lo[1] + d[1]) * cube.size + (lo[0] + d[0])) * 3;
    for (let channel = 0; channel < 3; channel++) out[channel] += weight * cube.data[index + channel];
  }
  return out;
}

/**
 * Grades applied in order (the film's, then an item's), each with its own
 * look first, as one LUT. `looks` holds each grade's .cube already read.
 */
export function compileLut(grades: Array<{ grade: GradeParams; look: Cube | null }>, size = LUT_SIZE): string {
  const lines = ['TITLE "Valryn grade"', `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  for (let bi = 0; bi < size; bi++)
    for (let gi = 0; gi < size; gi++)
      for (let ri = 0; ri < size; ri++) {
        let rgb: [number, number, number] = [ri / (size - 1), gi / (size - 1), bi / (size - 1)];
        for (const { grade, look } of grades) {
          if (grade.look) {
            const strength = grade.look_strength ?? 1;
            const graded = lookColour(rgb, grade.look);
            rgb = rgb.map((value, channel) => value + (graded[channel] - value) * strength) as [number, number, number];
          }
          if (look) rgb = sampleCube(look, rgb);
          rgb = gradeColour(rgb, grade);
        }
        lines.push(rgb.map((value) => value.toFixed(6)).join(" "));
      }
  return `${lines.join("\n")}\n`;
}

/** The .cube a grade names, read from the project. */
export type ReadLook = (relative: string) => Promise<string>;

/**
 * The compiled LUT for these grades, written once into the cache: its hash
 * (what the player fetches it by) and its file (what FFmpeg reads). Null when
 * every grade is the identity, so ungraded pictures pass untouched.
 */
export async function gradeLut(
  grades: Array<GradeParams | null | undefined>,
  readLook: ReadLook,
): Promise<{ hash: string; file: string } | null> {
  const used = grades.filter((grade): grade is GradeParams => !isIdentity(grade));
  if (!used.length) return null;
  const looks = await Promise.all(used.map(async (grade) => (grade.lut ? { path: grade.lut, text: await readLook(grade.lut) } : null)));
  // A built-in look's recipe is hashed too, so changing it compiles anew.
  const recipes = used.map((grade) => (grade.look ? (findLook(grade.look) ?? null) : null));
  const hash = createHash("sha256")
    .update(JSON.stringify([LUT_SIZE, used, recipes, looks.map((look) => look && createHash("sha256").update(look.text).digest("hex"))]))
    .digest("hex")
    .slice(0, 32);
  const file = lutFile(hash);
  try {
    if ((await stat(file)).size > 0) {
      // Touched on use, so pruning removes only grades nothing has asked for in a while.
      const now = new Date();
      await utimes(file, now, now).catch(() => {});
      // A cut whose grades are all compiled still ages out the ones nobody uses.
      void pruneLuts().catch(() => {});
      return { hash, file };
    }
  } catch {
    /* Not compiled yet. */
  }
  await pruneLuts();
  const text = compileLut(used.map((grade, index) => ({ grade, look: looks[index] ? parseCube(looks[index]!.text) : null })));
  await mkdir(cacheRoot, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, text);
  // A concurrent compile of the same grade may hold the name; its file is the same LUT.
  await rename(temporary, file).catch(() => unlink(temporary).catch(() => {}));
  return { hash, file };
}

/**
 * A compiled LUT nothing has used for this long is removed. Every LUT is
 * recompiled from the grade whenever the cut is read, so pruning loses only
 * disk: each is about a megabyte, and grading a cut writes one per change.
 */
export const LUT_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * And past this many bytes the least recently used go first, since dragging a
 * grading slider writes a new one per change. A LUT used in the last hour is
 * always kept, so a cut being graded never loses the ones it is showing.
 */
export const LUT_CACHE_MAX_BYTES = 256 * 1024 * 1024;
const LUT_RECENT_MS = 60 * 60 * 1000;
/** A temporary file lives only while one compile writes it; older than this, the compile died. */
const LUT_TEMPORARY_MAX_AGE_MS = 60 * 60 * 1000;
/** How often pruning looks at the folder, at most. */
const LUT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPrunedAt = 0;

/**
 * Remove compiled LUTs unused for LUT_CACHE_MAX_AGE_MS, then the least recently used past
 * `maxBytes`, and temporary files an interrupted compile left; at most once an hour unless `force`.
 */
export async function pruneLuts(now = Date.now(), force = false, maxBytes = LUT_CACHE_MAX_BYTES): Promise<number> {
  if (!force && now - lastPrunedAt < LUT_PRUNE_INTERVAL_MS) return 0;
  lastPrunedAt = now;
  let removed = 0;
  const kept: Array<{ file: string; size: number; used: number }> = [];
  for (const name of await readdir(cacheRoot).catch(() => [] as string[])) {
    if (!/^[0-9a-f]{32}\.cube(\.[0-9a-f.-]+\.tmp)?$/.test(name)) continue;
    const file = path.join(cacheRoot, name);
    const info = await stat(file).catch(() => null);
    const maxAge = name.endsWith(".tmp") ? LUT_TEMPORARY_MAX_AGE_MS : LUT_CACHE_MAX_AGE_MS;
    if (!info) continue;
    if (now - info.mtimeMs > maxAge) {
      await rm(file, { force: true });
      removed++;
    } else if (!name.endsWith(".tmp")) kept.push({ file, size: info.size, used: info.mtimeMs });
  }
  let total = kept.reduce((sum, lut) => sum + lut.size, 0);
  for (const lut of kept.sort((a, b) => a.used - b.used)) {
    if (total <= maxBytes || now - lut.used < LUT_RECENT_MS) break;
    await rm(lut.file, { force: true });
    total -= lut.size;
    removed++;
  }
  return removed;
}

/** A compiled LUT's file by its hash; the hash is checked so it can never name another path. */
export function lutFile(hash: string): string {
  if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error("Not a LUT hash.");
  return path.join(cacheRoot, `${hash}.cube`);
}

export async function readLut(hash: string): Promise<string | null> {
  try {
    return await readFile(lutFile(hash), "utf8");
  } catch {
    return null;
  }
}
