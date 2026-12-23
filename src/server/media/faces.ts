/*
  The finishing pass on faces (face_check, face_fix): every decision, as
  arithmetic on what `scripts/faces.py` measured. The script finds faces and
  paints pixels; this module decides who each face is, how big and how like
  its character it is, which frames of a swap are kept (the never-worse gate)
  and where the fix is pasted back. Nothing here judges a picture beyond these
  numbers, and nothing reaches a prompt. These are the canonical values; the
  guide is filled from them.

  Likeness is the cosine similarity of ArcFace (InsightFace buffalo_l
  w600k_r50) embeddings, 0 to 1; reports show it x100.
*/

/** A cast member's face smaller than this (box height) at FACE_SIZE_AT lines is small, and fixed in the finishing pass. */
export const SMALL_FACE_PX = 100;
/** The frame's short side SMALL_FACE_PX is measured against: H3's 768p. Other sizes are scaled to it. */
export const FACE_SIZE_AT = 768;
/** A character's average likeness to their sheet face under this flags the shot for review. */
export const LOW_LIKENESS = 0.6;
/** The least average likeness to a sheet face at which a face track is taken for that character. */
export const IDENTIFY_MIN = 0.15;
/** A frame whose likeness falls this far under its neighbours' (median of 3 either side) is melting. */
export const MELT_DROP = 0.15;
/** A head turned further than this (the nose's offset from the eyes' midpoint, in eye distances) is a profile, skipped. */
export const PROFILE_YAW = 0.35;
/** A face the detector is less sure of than this is taken as covered (a hand, a phone, hair), skipped. A heuristic. */
export const COVERED_SCORE = 0.6;
/** Linking a face to a track: the least overlap with the track's last box, and the most samples it may be unseen. */
export const TRACK_IOU = 0.3;
export const TRACK_GAP = 3;

/**
 * The never-worse gate: a swapped frame is kept only where it is at least as
 * good as the original. Each rule takes a frame's weight down to 0 (the
 * original frame); between keep and drop it falls linearly.
 */
export const GATE = {
  /** Likeness to the source face: kept at or above the original's less `keep`, dropped at the original's less `drop`. */
  likeness: { keep: 0.01, drop: 0.04 },
  /** Mouth change (Procrustes-aligned 106-point landmarks, mean mouth residual x10): kept at or under `keep`, dropped at `drop`. */
  expression: { keep: 0.06, drop: 0.09 },
  /** Head turn changed by more than this: dropped. */
  yaw: 0.25,
  /** Any bystander less like their own original face than this: dropped. */
  bystander: 0.65,
  /** A dropped frame takes this many frames on either side down with it: half the smoothing kernel, so it stays the original after smoothing. */
  erode: 3,
  /**
   * A stretch of kept frames shorter than this, between dropped ones, is dropped too, so the face does not flick
   * between the fix and the original. It only ever drops: a dropped frame is never kept again.
   */
  min_run: 6,
  /** The weights are then smoothed by this kernel, so the fix cross-fades instead of popping. */
  smooth: [1, 2, 3, 4, 3, 2, 1],
} as const;

/** Paste-back: the ellipse around the target face taken from the fix, in face sizes (the box's longer side). */
export const PASTE = { rx: 0.62, ry: 0.78, dy: 0.05, feather: 0.25 } as const;

/** Measure every frame up to this many; longer takes every other frame (the gate interpolates between). */
export const MEASURE_EVERY_FRAME_UP_TO = 130;
/** CodeFormer's fidelity weight on the swapped face (0 = most restored, 1 = most faithful). */
export const CODEFORMER_WEIGHT = 0.7;
/**
 * How much of CodeFormer's face is mixed over inswapper's by default (QA, 2026-12-13: 0.65 sharpens a close-up
 * with likeness kept and beard shimmer still under the original's; all of it shimmers on beards and hair).
 * A face_fix call may name its own.
 */
export const CODEFORMER_MIX = 0.65;
/**
 * Steadying the swap over time (QA, 2026-12-12: beard shimmer under the original's, likeness kept):
 * the five points it is placed by (a One Euro filter run both ways), its colour moved toward the
 * original's with both averaged over `colour_radius` frames either side, and its detail blended with
 * its neighbours' warped onto it by optical flow. The smoothed points stay within `max_drift` pixels (of the
 * take's own frame) of the detected ones, so a fast turn is not overshot (QA, 2026-12-13).
 */
export const STEADY = { points: { min_cutoff: 1.2, beta: 0.04, max_drift: 1.5 }, colour: 0.7, colour_radius: 3, flow: 0.3 } as const;

export type Box = [number, number, number, number];

/** One frame of `faces.py fix`: the target in the original and the same place in the swapped frame. */
export interface FixRow {
  i: number;
  target: boolean;
  box?: Box;
  /** Likeness to the source face, before and after. */
  before?: number;
  after?: number | null;
  before_sheet?: number;
  after_sheet?: number;
  yaw_before?: number;
  yaw_after?: number;
  expression?: number;
  bystander_min?: number | null;
  fixed_box?: Box;
}

export interface FixMeasure {
  frames: number;
  fps: number;
  width: number;
  height: number;
  stride: number;
  rows: FixRow[];
}

export interface Ellipse {
  cx: number;
  cy: number;
  ax: number;
  ay: number;
  blur: number;
}
export interface CompositeFrame {
  weight: number;
  ellipse: Ellipse | null;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
// Rounded so a value at a threshold is exactly 0 or 1, not a float a hair off.
const ramp = (value: number, keep: number, drop: number) => Math.round(clamp01((drop - value) / (drop - keep)) * 1e6) / 1e6;

/** One measured frame's weight by the gate's rules, or null where the original has no target (nothing measured). */
export function frameWeight(row: FixRow): number | null {
  if (!row.target || row.before === undefined) return null;
  if (row.after === null || row.after === undefined) return 0; // the face was lost
  if (row.bystander_min !== null && row.bystander_min !== undefined && row.bystander_min < GATE.bystander) return 0;
  if (row.yaw_before !== undefined && row.yaw_after !== undefined && Math.abs(row.yaw_after - row.yaw_before) > GATE.yaw) return 0;
  const likeness = ramp(row.before - row.after, GATE.likeness.keep, GATE.likeness.drop);
  const expression = ramp(row.expression ?? 0, GATE.expression.keep, GATE.expression.drop);
  return Math.min(likeness, expression);
}

/** Linear interpolation of measured values over every frame; ends hold the nearest. Null when nothing was measured. */
function interpolate(points: Array<[number, number]>, frames: number): number[] | null {
  if (!points.length) return null;
  const out = new Array<number>(frames);
  let k = 0;
  for (let i = 0; i < frames; i++) {
    while (k + 1 < points.length && points[k + 1][0] <= i) k++;
    const [x0, y0] = points[k];
    const next = points[k + 1];
    if (i <= x0 || !next) out[i] = i < points[0][0] ? points[0][1] : y0;
    else out[i] = y0 + ((next[1] - y0) * (i - x0)) / (next[0] - x0);
  }
  return out;
}

/** The gate's weight for every frame: measured rules, interpolated, eroded, short kept stretches dropped, then smoothed. */
export function gateWeights(rows: FixRow[], frames: number): number[] {
  const measured = rows.flatMap((row) => {
    const w = frameWeight(row);
    return w === null || row.i >= frames ? [] : [[row.i, w] as [number, number]];
  });
  const raw = interpolate(measured, frames) ?? new Array<number>(frames).fill(0);
  const eroded = raw.map((_, i) => Math.min(...raw.slice(Math.max(0, i - GATE.erode), i + GATE.erode + 1)));
  // Short kept stretches between drops go too; one that is the whole take stays.
  for (let i = 0; i < frames;) {
    if (eroded[i] <= 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < frames && eroded[j] > 0) j++;
    if (j - i < GATE.min_run && j - i < frames) eroded.fill(0, i, j);
    i = j;
  }
  const kernel = GATE.smooth as readonly number[];
  const half = Math.floor(kernel.length / 2);
  const total = kernel.reduce((a, b) => a + b, 0);
  return eroded.map((_, i) => kernel.reduce((sum, k, j) => sum + k * eroded[Math.min(frames - 1, Math.max(0, i + j - half))], 0) / total);
}

/** The paste-back ellipse around a face box. */
export function pasteEllipse(box: Box): Ellipse {
  const [x1, y1, x2, y2] = box;
  const size = Math.max(x2 - x1, y2 - y1);
  return {
    cx: (x1 + x2) / 2,
    cy: (y1 + y2) / 2 + PASTE.dy * size,
    ax: PASTE.rx * size,
    ay: PASTE.ry * size,
    blur: Math.max(1, Math.floor(size * PASTE.feather)) | 1,
  };
}

/** Every frame's paste-back ellipse: around the fixed face, else the original's, held from the last frame that had one. */
export function pasteEllipses(rows: FixRow[], frames: number): Array<Ellipse | null> {
  const byFrame = new Map(rows.map((row) => [row.i, row.fixed_box ?? row.box ?? null]));
  const out: Array<Ellipse | null> = [];
  let last: Box | null = null;
  for (let i = 0; i < frames; i++) {
    const box = byFrame.get(i);
    if (box) last = box;
    out.push(last ? pasteEllipse(last) : null);
  }
  return out;
}

/** What `faces.py composite` paints: per frame, how much of the fix and where. */
export function compositePlan(measure: FixMeasure): CompositeFrame[] {
  const weights = gateWeights(measure.rows, measure.frames);
  const ellipses = pasteEllipses(measure.rows, measure.frames);
  return weights.map((weight, i) => ({ weight: Math.round(weight * 1000) / 1000, ellipse: ellipses[i] }));
}

/** How many times the result switches between mostly the fix and mostly the original (weight 0.5). */
export function toggles(plan: CompositeFrame[]): number {
  let count = 0;
  for (let i = 1; i < plan.length; i++) if (plan[i].weight >= 0.5 !== plan[i - 1].weight >= 0.5) count++;
  return count;
}

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const pct = (value: number | null) => (value === null ? null : Math.round(value * 1000) / 10);

/** A fix's numbers for its sidecar and report: likeness before and after the gate (x100), and how much of the swap was kept. */
export function fixSummary(measure: FixMeasure, plan: CompositeFrame[]) {
  const rows = measure.rows.filter((row) => row.target && row.before_sheet !== undefined);
  const blend = (row: FixRow, before: number | undefined, after: number | undefined) => {
    const w = plan[row.i]?.weight ?? 0;
    return after === undefined || before === undefined ? before : w * after + (1 - w) * before;
  };
  const values = (pick: (row: FixRow) => number | undefined) => rows.map(pick).filter((v): v is number => v !== undefined);
  return {
    frames: measure.frames,
    kept_pct: Math.round((mean(plan.map((frame) => frame.weight)) ?? 0) * 100),
    toggles: toggles(plan),
    sheet_before: pct(mean(values((row) => row.before_sheet))),
    sheet_after: pct(mean(values((row) => blend(row, row.before_sheet, row.after_sheet ?? undefined)))),
    source_before: pct(mean(values((row) => row.before))),
    source_after: pct(mean(values((row) => blend(row, row.before, row.after ?? undefined)))),
    worse_frames: rows.filter(
      (row) => row.after !== null && row.after !== undefined && row.before !== undefined && row.after < row.before - GATE.likeness.drop,
    ).length,
    lost_frames: rows.filter((row) => row.after === null).length,
  };
}

// --- face_check: who is where, how big and how like ---

export interface MeasuredFace {
  box: Box;
  score: number;
  yaw: number;
  sims: Record<string, number>;
}
export interface TakeMeasure {
  fps: number;
  width: number;
  height: number;
  frames: number;
  stride: number;
  samples: Array<{ i: number; faces: MeasuredFace[] }>;
}

/** A cast member to look for: their sheet face's key in `sims`, and their chosen source image's when they have one. */
export interface Candidate {
  id: string;
  name: string;
  sheet: string;
  source?: string;
}

interface Track {
  faces: Array<{ i: number; face: MeasuredFace }>;
  lastSample: number;
}

const iou = (a: Box, b: Box) => {
  const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = w * h;
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter + 1e-9);
};

/** Faces linked across samples by overlap: one track per continuous appearance. */
export function faceTracks(measure: TakeMeasure): Track[] {
  const tracks: Track[] = [];
  measure.samples.forEach((sample, s) => {
    const taken = new Set<Track>();
    for (const face of [...sample.faces].sort((a, b) => b.score - a.score)) {
      let best: Track | null = null,
        bestIou = TRACK_IOU;
      for (const track of tracks) {
        if (taken.has(track) || s - track.lastSample > TRACK_GAP) continue;
        const overlap = iou(track.faces[track.faces.length - 1].face.box, face.box);
        if (overlap > bestIou) {
          best = track;
          bestIou = overlap;
        }
      }
      if (!best) {
        best = { faces: [], lastSample: s };
        tracks.push(best);
      }
      best.faces.push({ i: sample.i, face });
      best.lastSample = s;
      taken.add(best);
    }
  });
  return tracks;
}

/** Maximum-weight bipartite matching (Kuhn-Munkres) on an r x c non-negative weight matrix; returns [row, col] pairs with weight > 0. */
function maxWeightMatching(weights: number[][]): Array<[number, number]> {
  const rows = weights.length;
  const cols = weights[0]?.length ?? 0;
  if (!rows || !cols) return [];
  const n = Math.max(rows, cols);
  // Minimise cost = -weight in 1-indexed arrays.
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(n + 1).fill(0);
  const p = new Array<number>(n + 1).fill(0);
  const way = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(n + 1).fill(Infinity);
    const used = new Array<boolean>(n + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const w = i0 <= rows && j <= cols ? weights[i0 - 1][j - 1] : 0;
        const cur = -w - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }
  const pairs: Array<[number, number]> = [];
  for (let j = 1; j <= cols; j++) {
    const i = p[j];
    if (i >= 1 && i <= rows && weights[i - 1][j - 1] > 0) pairs.push([i - 1, j - 1]);
  }
  return pairs;
}

/**
 * Which track is whom, by likeness to the sheet faces alone (never position or
 * size): optimal 1-to-1 matching by total likeness, each track to one cast
 * member, and a cast member's tracks never overlapping in time.
 */
export function identify(tracks: Track[], candidates: Candidate[]): Map<Track, Candidate> {
  const assigned = new Map<Track, Candidate>();
  if (!tracks.length || !candidates.length) return assigned;
  const span = (track: Track): [number, number] => [track.faces[0].i, track.faces[track.faces.length - 1].i];
  const clashes = (track: Track, candidate: Candidate) => {
    const [from, to] = span(track);
    for (const [other, who] of assigned) {
      if (who !== candidate) continue;
      const [a, b] = span(other);
      if (a <= to && from <= b) return true;
    }
    return false;
  };
  // Repeat so a character who leaves and re-enters (non-overlapping tracks) can match their second track too.
  while (true) {
    const remaining = tracks.filter((track) => !assigned.has(track));
    if (!remaining.length) break;
    const weights = remaining.map((track) =>
      candidates.map((candidate) => {
        if (clashes(track, candidate)) return 0;
        const likeness = mean(track.faces.map(({ face }) => face.sims[candidate.sheet] ?? 0)) ?? 0;
        return likeness >= IDENTIFY_MIN ? likeness + Math.min(track.faces.length, 1000) * 1e-6 : 0;
      }),
    );
    const matched = maxWeightMatching(weights);
    if (!matched.length) break;
    for (const [ti, ci] of matched) assigned.set(remaining[ti], candidates[ci]);
  }
  return assigned;
}

export interface FaceFrame {
  frame: number;
  box: Box;
  px: number;
  sheet: number;
  source: number | null;
  yaw: number;
  score: number;
  skip: "profile" | "covered" | null;
}

export interface CastInShot {
  character: string;
  name: string;
  /** How sure the match is: the average likeness to the sheet face over every frame they were found in (x100). */
  match: number;
  face_px: { median: number; min: number };
  small: boolean;
  /** Likeness x100 over the frames not skipped (all frames when every one is). */
  likeness: { mean: number; worst: number; worst_frame: number };
  source_likeness: { mean: number; worst: number } | null;
  melting: number[];
  skipped: { profile: number[]; covered: number[]; absent: number[] };
  low: boolean;
  /** Frames for a contact sheet: worst, median and best, with their boxes. */
  frames: Array<{ frame: number; box: Box; likeness: number }>;
}

/** Whether a face this tall in a frame with this short side counts as small. */
export function isSmallFace(px: number, shortSide: number): boolean {
  return px * (FACE_SIZE_AT / shortSide) < SMALL_FACE_PX;
}

const median = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : 0;
};

/** Every identified cast member in one measured take. */
export function analyzeTake(measure: TakeMeasure, candidates: Candidate[]): { cast: CastInShot[]; unidentified: number } {
  const tracks = faceTracks(measure);
  const assigned = identify(tracks, candidates);
  const shortSide = Math.min(measure.width, measure.height);
  const sampleFrames = measure.samples.map((sample) => sample.i);
  const cast: CastInShot[] = [];
  for (const candidate of candidates) {
    const mine = [...assigned].filter(([, who]) => who === candidate).map(([track]) => track);
    if (!mine.length) continue;
    const frames: FaceFrame[] = mine
      .flatMap((track) => track.faces)
      .sort((a, b) => a.i - b.i)
      .map(({ i, face }) => ({
        frame: i,
        box: face.box,
        px: face.box[3] - face.box[1],
        sheet: face.sims[candidate.sheet] ?? 0,
        source: candidate.source ? (face.sims[candidate.source] ?? null) : null,
        yaw: face.yaw,
        score: face.score,
        skip: Math.abs(face.yaw) > PROFILE_YAW ? "profile" : face.score < COVERED_SCORE ? "covered" : null,
      }));
    const usable = frames.filter((f) => !f.skip);
    const judged = usable.length ? usable : frames;
    const seen = new Set(frames.map((f) => f.frame));
    const [first, last] = [frames[0].frame, frames[frames.length - 1].frame];
    const melting = usable
      .filter((f, k) => {
        const around = usable
          .slice(Math.max(0, k - 3), k)
          .concat(usable.slice(k + 1, k + 4))
          .map((g) => g.sheet);
        return around.length >= 2 && f.sheet < median(around) - MELT_DROP;
      })
      .map((f) => f.frame);
    const worst = judged.reduce((a, b) => (b.sheet < a.sheet ? b : a));
    const byLikeness = [...judged].sort((a, b) => a.sheet - b.sheet);
    const picks = [byLikeness[0], byLikeness[Math.floor(byLikeness.length / 2)], byLikeness[byLikeness.length - 1]];
    const sources = judged.map((f) => f.source).filter((v): v is number => v !== null);
    const likenessMean = mean(judged.map((f) => f.sheet)) ?? 0;
    const medianPx = median(frames.map((f) => f.px));
    cast.push({
      character: candidate.id,
      name: candidate.name,
      match: pct(mean(frames.map((f) => f.sheet)) ?? 0)!,
      face_px: { median: Math.round(medianPx), min: Math.round(Math.min(...frames.map((f) => f.px))) },
      small: isSmallFace(medianPx, shortSide),
      likeness: { mean: pct(likenessMean)!, worst: pct(worst.sheet)!, worst_frame: worst.frame },
      source_likeness: sources.length ? { mean: pct(mean(sources))!, worst: pct(Math.min(...sources))! } : null,
      melting,
      skipped: {
        profile: frames.filter((f) => f.skip === "profile").map((f) => f.frame),
        covered: frames.filter((f) => f.skip === "covered").map((f) => f.frame),
        absent: sampleFrames.filter((i) => i > first && i < last && !seen.has(i)),
      },
      low: likenessMean < LOW_LIKENESS,
      frames: picks.filter((f, k) => picks.indexOf(f) === k).map((f) => ({ frame: f.frame, box: f.box, likeness: pct(f.sheet)! })),
    });
  }
  return { cast, unidentified: tracks.filter((track) => !assigned.has(track) && track.faces.length >= 3).length };
}
