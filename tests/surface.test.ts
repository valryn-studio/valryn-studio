import { expect, test } from "vitest";
import sharp from "sharp";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { snapQuad, surfacePreview, type Quad } from "../src/server/media/surface";

/*
  snap_corners fits each side of a rough quad to the photo's edge near it.
  The photos here are drawn with a known surface, so how close the measured
  corners land is a number, not a judgement.
*/

const TRUE_QUAD: Quad = [
  [412, 205],
  [1490, 160],
  [1580, 905],
  [330, 860],
];

/** A dim room with a lit sheet in perspective, edges softened as a generated photo's are; optionally a hand across its bottom-left corner. */
async function photo(options: { hand?: boolean; surface?: string; background?: string } = {}): Promise<Buffer> {
  const points = TRUE_QUAD.map((p) => p.join(",")).join(" ");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080">
    <rect width="1920" height="1080" fill="${options.background ?? "#2a2018"}"/>
    <polygon points="${points}" fill="${options.surface ?? "#b9ab90"}"/>
    ${options.hand ? '<ellipse cx="330" cy="860" rx="90" ry="140" fill="#7a5a44"/>' : ""}
  </svg>`;
  return sharp(Buffer.from(svg)).blur(2.5).png().toBuffer();
}

const off = (quad: Quad, by: number[][]) => quad.map((p, i) => [p[0] + by[i][0], p[1] + by[i][1]]) as Quad;
const error = (a: Quad, b: Quad) => Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1])));
const ROUGH_OFFSETS = [
  [18, -14],
  [-16, 17],
  [-19, -12],
  [15, 16],
];

test("rough corners some 20 px off land within 2 px of the surface on a soft-edged photo", async () => {
  const rough = off(TRUE_QUAD, ROUGH_OFFSETS);
  const snapped = await snapQuad(await photo(), rough);
  expect(error(rough, TRUE_QUAD)).toBeGreaterThan(20);
  expect(error(snapped.quad, TRUE_QUAD)).toBeLessThan(2);
  expect(snapped.sides.every((side) => side.fitted)).toBe(true);
  expect(snapped.moved_px.every((moved) => moved > 15)).toBe(true);
});

test("a corner a hand covers is still where its two sides meet", async () => {
  const snapped = await snapQuad(await photo({ hand: true }), off(TRUE_QUAD, ROUGH_OFFSETS));
  expect(Math.hypot(snapped.quad[3][0] - TRUE_QUAD[3][0], snapped.quad[3][1] - TRUE_QUAD[3][1])).toBeLessThan(4);
});

test("a dark surface on a dark wall, as a switched-off screen is, is found as long as there is any edge", async () => {
  const snapped = await snapQuad(await photo({ surface: "#0b0b0b", background: "#2e2924" }), off(TRUE_QUAD, ROUGH_OFFSETS));
  expect(error(snapped.quad, TRUE_QUAD)).toBeLessThan(2);
});

test("a side with no edge keeps its rough line, and says so", async () => {
  const flat = await sharp({ create: { width: 1920, height: 1080, channels: 3, background: "#555555" } })
    .png()
    .toBuffer();
  const rough = off(TRUE_QUAD, ROUGH_OFFSETS);
  const snapped = await snapQuad(flat, rough);
  expect(snapped.sides.every((side) => !side.fitted)).toBe(true);
  expect(error(snapped.quad, rough)).toBeLessThan(0.5);
});

test("inset moves every side inward, for a screen inside its bezel", async () => {
  const snapped = await snapQuad(await photo(), off(TRUE_QUAD, ROUGH_OFFSETS), undefined, 20);
  // Each corner moves inward along both of its sides: about 20 / sin(angle) px, so 20 to 30 px for these angles.
  for (const [i, corner] of snapped.quad.entries()) {
    const moved = Math.hypot(corner[0] - TRUE_QUAD[i][0], corner[1] - TRUE_QUAD[i][1]);
    expect(moved).toBeGreaterThan(25);
    expect(moved).toBeLessThan(35);
  }
  const centre = [945, 532];
  const toCentre = (p: number[]) => Math.hypot(p[0] - centre[0], p[1] - centre[1]);
  for (const [i, corner] of snapped.quad.entries()) expect(toCentre(corner)).toBeLessThan(toCentre(TRUE_QUAD[i]));
});

test("the preview is the photo with a labelled grid, at most 2000 px on its long edge", async () => {
  const preview = await surfacePreview(await photo(), { rough: TRUE_QUAD });
  const meta = await sharp(preview.jpeg).metadata();
  expect([meta.format, meta.width, meta.height]).toEqual(["jpeg", 1920, 1080]);
  expect(preview.step).toBe(100);
});

test("the served kit maps the unit square onto the four corners, and converts photo pixels to a cover-fit frame", () => {
  const sandbox: any = { window: {} };
  vm.runInNewContext(readFileSync(join(__dirname, "..", "motion", "valryn", "surface.js"), "utf8"), sandbox);
  const { homography, fromImage } = sandbox.window.Surface;
  const values = /matrix3d\((.+)\)/
    .exec(homography(400, 300, TRUE_QUAD))![1]
    .split(",")
    .map(Number);
  // CSS matrix3d is column-major: a point (x, y) lands at ((m0 x + m4 y + m12) / w, (m1 x + m5 y + m13) / w), w = m3 x + m7 y + m15.
  const apply = (x: number, y: number) => {
    const w = values[3] * x + values[7] * y + values[15];
    return [(values[0] * x + values[4] * y + values[12]) / w, (values[1] * x + values[5] * y + values[13]) / w];
  };
  for (const [i, [x, y]] of [
    [0, 0],
    [400, 0],
    [400, 300],
    [0, 300],
  ].entries()) {
    const [px, py] = apply(x, y);
    expect(px).toBeCloseTo(TRUE_QUAD[i][0], 6);
    expect(py).toBeCloseTo(TRUE_QUAD[i][1], 6);
  }
  // A 2560x1440 photo shown cover-fit in a 1344x768 frame: scale 768/1440, so 1365.3 px wide and cropped 10.7 px each side.
  const [x, y] = fromImage(
    [
      [0, 0],
      [2560, 0],
      [2560, 1440],
      [0, 1440],
    ],
    { width: 2560, height: 1440 },
    { width: 1344, height: 768 },
  )[2];
  expect(x).toBeCloseTo(1354.667, 2);
  expect(y).toBeCloseTo(768, 6);
});
