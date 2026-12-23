import sharp from "sharp";

/*
  Corners of a flat surface in a photo (a sheet of paper, a phone, a screen),
  for mapping content onto it in perspective (/_valryn/surface.js). The film
  agent reads rough corners off a gridded preview; each side is then fitted
  to the strongest straight edge near the line between its two rough
  corners, and adjacent sides meet at the corner. Fitting lines, not
  looking for corner points, also finds the corners of a rounded phone or a
  sheet a hand covers in part. A side with no clear edge keeps its rough
  line. Measured only: Valryn does not decide where a surface is.
*/

export type Point = [number, number];
/** Corners in image pixels: top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Point, Point, Point, Point];

export interface SideFit {
  /** Share of the samples along the side that sat on the fitted edge, 0 to 1. */
  inliers: number;
  /** Median contrast of the edge across the side, 0 to 1 of full scale. */
  contrast: number;
  /** Whether the side was fitted to an edge, or kept its rough line. */
  fitted: boolean;
}

export interface SnapResult {
  width: number;
  height: number;
  quad: Quad;
  /** How far each corner moved from its rough position, in image pixels. */
  moved_px: [number, number, number, number];
  /** Top, right, bottom, left. */
  sides: [SideFit, SideFit, SideFit, SideFit];
}

/** Samples taken along each side, and the share of a side's ends left out (corners are often rounded or covered). */
const SAMPLES = 48;
const END_MARGIN = 0.12;
/** An edge sample is an inlier within this many pixels of the fitted line. */
const INLIER_PX = 1.5;
/** A side is fitted only when this share of its samples agree, at this contrast at least. */
const MIN_INLIERS = 0.35;
const MIN_CONTRAST = 0.02;
/** Brightness is compared this many pixels to either side of a point: generated photos often have soft edges. */
const SPAN_PX = 3;
/** The nearest edge to the rough side wins over a stronger one further off when it has at least this share of the strongest's contrast. */
const NEAR_SHARE = 0.5;

interface Grey {
  width: number;
  height: number;
  data: Uint8Array;
}

async function greyOf(file: string | Buffer): Promise<Grey> {
  const { data, info } = await sharp(file).rotate().greyscale().blur(1).raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8Array(data.buffer, data.byteOffset, data.length) };
}

function sample(grey: Grey, x: number, y: number): number {
  const cx = Math.min(grey.width - 1.001, Math.max(0, x)),
    cy = Math.min(grey.height - 1.001, Math.max(0, y));
  const x0 = Math.floor(cx),
    y0 = Math.floor(cy),
    fx = cx - x0,
    fy = cy - y0;
  const at = (px: number, py: number) => grey.data[py * grey.width + px];
  return ((at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy) / 255;
}

type Line = { point: Point; direction: Point };

/** Least-squares line through points (total least squares, so a vertical side fits as well as a level one). */
function fitLine(points: Point[]): Line {
  const mx = points.reduce((sum, p) => sum + p[0], 0) / points.length;
  const my = points.reduce((sum, p) => sum + p[1], 0) / points.length;
  let sxx = 0,
    syy = 0,
    sxy = 0;
  for (const [x, y] of points) {
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
    sxy += (x - mx) * (y - my);
  }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { point: [mx, my], direction: [Math.cos(angle), Math.sin(angle)] };
}

const distanceTo = (line: Line, [x, y]: Point) =>
  Math.abs((x - line.point[0]) * line.direction[1] - (y - line.point[1]) * line.direction[0]);

function intersect(a: Line, b: Line): Point | null {
  const den = a.direction[0] * b.direction[1] - a.direction[1] * b.direction[0];
  if (Math.abs(den) < 1e-9) return null;
  const t = ((b.point[0] - a.point[0]) * b.direction[1] - (b.point[1] - a.point[1]) * b.direction[0]) / den;
  return [a.point[0] + t * a.direction[0], a.point[1] + t * a.direction[1]];
}

/** The strongest edge across the rough side from p to q, within reach pixels of it: a line, or null when there is none. */
function fitSide(grey: Grey, p: Point, q: Point, reach: number): { line: Line | null; fit: SideFit } {
  const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
  const tangent: Point = [(q[0] - p[0]) / length, (q[1] - p[1]) / length];
  const normal: Point = [-tangent[1], tangent[0]];
  const found: Array<{ point: Point; strength: number; sign: number }> = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t = END_MARGIN + (1 - 2 * END_MARGIN) * (i / (SAMPLES - 1));
    const base: Point = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
    const profile: Array<{ offset: number; value: number }> = [];
    for (let offset = -reach; offset <= reach; offset += 0.5) {
      // The change in brightness across the side, averaged over three points along it.
      let change = 0;
      for (const along of [-1.5, 0, 1.5]) {
        const x = base[0] + normal[0] * offset + tangent[0] * along,
          y = base[1] + normal[1] * offset + tangent[1] * along;
        change +=
          sample(grey, x + normal[0] * SPAN_PX, y + normal[1] * SPAN_PX) - sample(grey, x - normal[0] * SPAN_PX, y - normal[1] * SPAN_PX);
      }
      profile.push({ offset, value: change / 3 });
    }
    // The edge the rough side was drawn on: the nearest peak with a fair share of the strongest one's contrast.
    const strongest = Math.max(...profile.map((entry) => Math.abs(entry.value)));
    const peaks = profile.filter(
      (entry, i) =>
        Math.abs(entry.value) >= strongest * NEAR_SHARE &&
        Math.abs(entry.value) >= Math.abs(profile[i - 1]?.value ?? 0) &&
        Math.abs(entry.value) >= Math.abs(profile[i + 1]?.value ?? 0),
    );
    const best = peaks.sort((a, b) => Math.abs(a.offset) - Math.abs(b.offset))[0] ?? { offset: 0, value: 0 };
    found.push({
      point: [base[0] + normal[0] * best.offset, base[1] + normal[1] * best.offset],
      strength: Math.abs(best.value),
      sign: Math.sign(best.value),
    });
  }
  // One side of a surface is lighter than its surroundings all along: keep the samples whose edge turns the way most do.
  const sign = found.filter((entry) => entry.sign > 0).length >= found.length / 2 ? 1 : -1;
  let kept = found.filter((entry) => entry.sign === sign && entry.strength > 0);
  if (kept.length < 4) return { line: null, fit: { inliers: 0, contrast: 0, fitted: false } };
  let line = fitLine(kept.map((entry) => entry.point));
  for (let round = 0; round < 4; round++) {
    const residuals = kept.map((entry) => distanceTo(line, entry.point)).sort((a, b) => a - b);
    const limit = Math.max(INLIER_PX, residuals[Math.floor(residuals.length / 2)] * 2.5);
    const next = kept.filter((entry) => distanceTo(line, entry.point) <= limit);
    if (next.length < 4) break;
    kept = next;
    line = fitLine(kept.map((entry) => entry.point));
  }
  const inliers = found.filter((entry) => entry.sign === sign && distanceTo(line, entry.point) <= INLIER_PX).length / SAMPLES;
  const strengths = kept.map((entry) => entry.strength).sort((a, b) => a - b);
  const contrast = strengths[Math.floor(strengths.length / 2)];
  const fitted = inliers >= MIN_INLIERS && contrast >= MIN_CONTRAST;
  return { line: fitted ? line : null, fit: { inliers: round3(inliers), contrast: round3(contrast), fitted } };
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;
const round1 = (value: number) => Math.round(value * 10) / 10;

/** Fit each side of a rough quad to the photo's edges and meet them at the corners. */
/**
 * Fit each side of a rough quad to the photo's edges and meet them at the
 * corners. insetPx then moves every side that far inward: a screen sits
 * inside its bezel, and a black screen in a black bezel has no edge of its
 * own, so the body's edge is found and the screen is inset from it.
 */
export async function snapQuad(file: string | Buffer, rough: Quad, reachPx?: number, insetPx = 0): Promise<SnapResult> {
  const grey = await greyOf(file);
  const shortest = Math.min(...rough.map((corner, i) => Math.hypot(rough[(i + 1) % 4][0] - corner[0], rough[(i + 1) % 4][1] - corner[1])));
  const reach = reachPx ?? Math.max(6, Math.min(Math.round(Math.min(grey.width, grey.height) * 0.03), Math.round(shortest / 4)));
  const sides = [0, 1, 2, 3].map((i) => {
    const p = rough[i],
      q = rough[(i + 1) % 4];
    const fitted = fitSide(grey, p, q, reach);
    const roughLine: Line = {
      point: p,
      direction: (() => {
        const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
        return [(q[0] - p[0]) / length, (q[1] - p[1]) / length] as Point;
      })(),
    };
    return { line: fitted.line ?? roughLine, fit: fitted.fit };
  });
  if (insetPx) {
    const centre: Point = [rough.reduce((sum, p) => sum + p[0], 0) / 4, rough.reduce((sum, p) => sum + p[1], 0) / 4];
    for (const side of sides) {
      const normal: Point = [-side.line.direction[1], side.line.direction[0]];
      const inward = (centre[0] - side.line.point[0]) * normal[0] + (centre[1] - side.line.point[1]) * normal[1] > 0 ? 1 : -1;
      side.line = {
        ...side.line,
        point: [side.line.point[0] + normal[0] * insetPx * inward, side.line.point[1] + normal[1] * insetPx * inward],
      };
    }
  }
  // Corner i is where the side before it (i - 1) meets the side from it (i).
  const quad = rough.map((corner, i) => {
    const met = intersect(sides[(i + 3) % 4].line, sides[i].line);
    // Two sides that meet far from the rough corner (nearly parallel lines) are not a corner: keep the rough one.
    return met && Math.hypot(met[0] - corner[0], met[1] - corner[1]) <= reach * 2 + insetPx * 1.5
      ? ([round1(met[0]), round1(met[1])] as Point)
      : corner;
  }) as Quad;
  return {
    width: grey.width,
    height: grey.height,
    quad,
    moved_px: quad.map((corner, i) => round1(Math.hypot(corner[0] - rough[i][0], corner[1] - rough[i][1]))) as SnapResult["moved_px"],
    sides: sides.map((side) => side.fit) as SnapResult["sides"],
  };
}

/** The photo with a labelled pixel grid every step pixels, and the rough and snapped quads when given, as a JPEG at most maxEdge wide or tall. */
export async function surfacePreview(
  file: string | Buffer,
  options: { rough?: Quad; quad?: Quad; step?: number; maxEdge?: number },
): Promise<{ jpeg: Buffer; width: number; height: number; step: number }> {
  const meta = await sharp(file).rotate().metadata();
  const width = (meta.autoOrient?.width ?? meta.width)!,
    height = (meta.autoOrient?.height ?? meta.height)!;
  const step = options.step ?? (Math.max(width, height) > 2400 ? 200 : 100);
  const scale = Math.min(1, (options.maxEdge ?? 2000) / Math.max(width, height));
  const font = Math.max(12, Math.round(14 / scale));
  const stroke = Math.max(1, 1 / scale);
  const lines: string[] = [];
  for (let x = step; x < width; x += step)
    lines.push(
      `<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="#00e5ff" stroke-opacity="${x % (step * 5) ? 0.35 : 0.7}" stroke-width="${stroke}"/><text x="${x + 3 * stroke}" y="${font + 2 * stroke}" font-size="${font}" fill="#00e5ff" stroke="#000" stroke-width="${stroke * 0.6}" paint-order="stroke" font-family="sans-serif">${x}</text>`,
    );
  for (let y = step; y < height; y += step)
    lines.push(
      `<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="#00e5ff" stroke-opacity="${y % (step * 5) ? 0.35 : 0.7}" stroke-width="${stroke}"/><text x="${3 * stroke}" y="${y - 3 * stroke}" font-size="${font}" fill="#00e5ff" stroke="#000" stroke-width="${stroke * 0.6}" paint-order="stroke" font-family="sans-serif">${y}</text>`,
    );
  const polygon = (quad: Quad, colour: string, dash: boolean) =>
    `<polygon points="${quad.map((p) => p.join(",")).join(" ")}" fill="none" stroke="${colour}" stroke-width="${2 * stroke}"${dash ? ` stroke-dasharray="${8 * stroke} ${6 * stroke}"` : ""}/>` +
    quad
      .map(
        (p, i) =>
          `<circle cx="${p[0]}" cy="${p[1]}" r="${5 * stroke}" fill="none" stroke="${colour}" stroke-width="${2 * stroke}"/><text x="${p[0] + 8 * stroke}" y="${p[1] - 8 * stroke}" font-size="${font}" fill="${colour}" stroke="#000" stroke-width="${stroke * 0.6}" paint-order="stroke" font-family="sans-serif">${["tl", "tr", "br", "bl"][i]}</text>`,
      )
      .join("");
  if (options.rough) lines.push(polygon(options.rough, "#ffcc00", true));
  if (options.quad) lines.push(polygon(options.quad, "#ff2d55", false));
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${lines.join("")}</svg>`);
  const jpeg = await sharp(
    await sharp(file)
      .rotate()
      .composite([{ input: svg }])
      .png()
      .toBuffer(),
  )
    .resize(Math.round(width * scale), Math.round(height * scale))
    .jpeg({ quality: 88 })
    .toBuffer();
  return { jpeg, width, height, step };
}
