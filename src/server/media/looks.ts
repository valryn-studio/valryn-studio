/*
  Valryn's built-in looks, each a recipe compiled to a .cube by our own
  maths (so no third-party licence), the way a grade's own LUT is: on first
  use, then cached by grade.ts like any compiled grade. A grade names one by
  id in `look`.

  A recipe works on display values (0 to 1), except exposure and white
  balance, which act on linear light. In order: exposure and white balance,
  a film-like tone curve (contrast about a pivot, lifted blacks, a soft
  shoulder under the white point), split toning by luma, hue bands (shift a
  hue range and scale its saturation), saturation with skin protected, then
  black and white if asked. A LUT is per-colour only: grain, halation and
  blur are not looks.
*/

type RGB = [number, number, number];
interface Band {
  hue: number;
  width: number;
  shift?: number;
  sat?: number;
}
interface Recipe {
  id: string;
  label: string;
  exposure?: number;
  /** Linear white-balance multipliers. */
  balance?: RGB;
  /** S-curve strength, -0.5 (flatter) to 0.6. */
  contrast?: number;
  pivot?: number;
  /** Where black and white land: lifted blacks fade, a lower white softens. */
  blacks?: number;
  whites?: number;
  /** Colour added to shadows and highlights, weighted by luma. */
  shadows?: RGB;
  highlights?: RGB;
  bands?: Band[];
  saturation?: number;
  /** Extra saturation for colours that are still muted. */
  vibrance?: number;
  /** Saturation of skin hues (about 10 to 50 degrees) in place of `saturation`; 1 leaves skin as shot. */
  skin?: number;
  /** Black and white from these channel weights. */
  mono?: RGB;
}

export const LOOKS: Recipe[] = [
  { id: "natural", label: "Natural", contrast: 0.12, saturation: 1.06, vibrance: 0.12, skin: 1 },
  { id: "vivid", label: "Vivid", exposure: 0.08, contrast: 0.2, saturation: 1.22, vibrance: 0.25, skin: 1.04 },
  {
    id: "warm",
    label: "Warm",
    balance: [1.07, 1.01, 0.9],
    contrast: 0.08,
    highlights: [0.025, 0.012, -0.015],
    saturation: 1.05,
    skin: 1.02,
  },
  { id: "cool", label: "Cool", balance: [0.94, 1, 1.08], contrast: 0.12, shadows: [-0.01, 0.005, 0.02], saturation: 0.95, skin: 0.97 },
  {
    id: "cinematic",
    label: "Cinematic",
    contrast: 0.35,
    shadows: [-0.03, 0.01, 0.045],
    highlights: [0.04, 0.015, -0.03],
    bands: [
      { hue: 110, width: 45, shift: 35, sat: 0.75 },
      { hue: 215, width: 40, shift: -15, sat: 1.05 },
      { hue: 30, width: 20, sat: 1.1 },
    ],
    saturation: 1.02,
    skin: 1.05,
  },
  {
    id: "moody",
    label: "Moody",
    exposure: -0.2,
    contrast: 0.3,
    blacks: 0.01,
    shadows: [-0.01, 0.012, 0.02],
    bands: [{ hue: 110, width: 45, shift: 12, sat: 0.6 }],
    saturation: 0.7,
    skin: 0.85,
  },
  {
    id: "vintage",
    label: "Vintage",
    balance: [1.07, 1, 0.88],
    contrast: 0.08,
    blacks: 0.06,
    whites: 0.92,
    shadows: [0.015, 0, -0.01],
    highlights: [0.025, 0.018, -0.01],
    saturation: 0.82,
    skin: 0.92,
  },
  { id: "bw", label: "B&W", contrast: 0.3, blacks: 0.01, mono: [0.36, 0.54, 0.1] },
];

const clamp = (v: number) => Math.max(0, Math.min(1, v));
const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
const toDisplay = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(Math.max(0, v), 1 / 2.4) - 0.055);
const luma = ([r, g, b]: RGB) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function toHsv([r, g, b]: RGB): RGB {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, max ? d / max : 0, max];
}
function fromHsv([h, s, v]: RGB): RGB {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5), f(3), f(1)];
}
/** 1 at the band's centre, falling to 0 at its width, circularly. */
const bandWeight = (hue: number, band: Band) => {
  const d = Math.abs(((hue - band.hue + 540) % 360) - 180);
  return d >= band.width ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * d) / band.width);
};
const SKIN: Band = { hue: 28, width: 24 };

/** The film-like curve: an S about the pivot, then blacks and whites placed with a soft shoulder. */
function tone(x: number, recipe: Recipe): number {
  const c = recipe.contrast ?? 0;
  const p = recipe.pivot ?? 0.45;
  const s = x < p ? p * Math.pow(x / p, 1 + c) : 1 - (1 - p) * Math.pow((1 - x) / (1 - p), 1 + c);
  const blacks = recipe.blacks ?? 0;
  const whites = recipe.whites ?? 1;
  // A shoulder: the top 15% eases into the white point instead of clipping into it.
  const shoulder = (v: number) => (v < 0.85 ? v : 0.85 + 0.15 * Math.tanh((v - 0.85) / 0.15));
  return blacks + ((whites - blacks) * shoulder(clamp(s))) / shoulder(1);
}

function apply(input: RGB, recipe: Recipe): RGB {
  const stops = Math.pow(2, recipe.exposure ?? 0);
  const balance = recipe.balance ?? [1, 1, 1];
  let rgb = input.map((v, i) => clamp(toDisplay(toLinear(v) * stops * balance[i]))) as RGB;
  if (recipe.mono) {
    const [wr, wg, wb] = recipe.mono;
    const y = tone(clamp(rgb[0] * wr + rgb[1] * wg + rgb[2] * wb), recipe);
    return [y, y, y];
  }
  rgb = rgb.map((v) => tone(v, recipe)) as RGB;
  const y = luma(rgb);
  const low = Math.pow(1 - y, 2);
  const high = Math.pow(y, 2);
  rgb = rgb.map((v, i) => clamp(v + (recipe.shadows?.[i] ?? 0) * low + (recipe.highlights?.[i] ?? 0) * high)) as RGB;
  let [h, s, v] = toHsv(rgb);
  const skin = bandWeight(h, SKIN) * Math.min(1, s * 4);
  for (const band of recipe.bands ?? []) {
    const w = bandWeight(h, band) * (1 - skin);
    h = (h + (band.shift ?? 0) * w + 360) % 360;
    s *= 1 + ((band.sat ?? 1) - 1) * w;
  }
  const global = recipe.saturation ?? 1;
  const own = global + (1 - skin) * (recipe.vibrance ?? 0) * (1 - s);
  s = clamp(s * (own + ((recipe.skin ?? global) - own) * skin));
  // Saturation is changed at constant luma, so a muted colour does not darken.
  const out = fromHsv([h, s, v]);
  const shift = y - luma(out);
  return out.map((c) => clamp(c + shift * (1 - Math.abs(global - 1) * 0.5))) as RGB;
}

/** A built-in look by id, or undefined. */
export function findLook(id: string): Recipe | undefined {
  return LOOKS.find((look) => look.id === id);
}

/** One colour through a built-in look. */
export function lookColour(rgb: RGB, id: string): RGB {
  const recipe = findLook(id);
  if (!recipe) throw new Error(`No built-in look ${id}.`);
  return apply(rgb, recipe);
}

/** The looks as the editor lists them, in order. */
export function lookList(): Array<{ id: string; label: string }> {
  return LOOKS.map(({ id, label }) => ({ id, label }));
}
