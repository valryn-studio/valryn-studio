/*
  A click taken out of a voice without moving anything: the few milliseconds
  across the break are played again from one or more pitch periods earlier,
  faded in before the break and out after it. The period is the one whose
  sound matches both sides best, so the wave carries on instead of dipping.
  Every sample outside the stretch, and the file's length, stay as they were.
*/

const FADE_S = 0.005;
/** The samples at the break itself, which a lossy file smears over a few. */
const BREAK_S = 0.0003;
const PERIOD_MAX_S = 0.025;
/** A click named in seconds is looked for this close. */
const FIND_S = 0.006;

const wave = (samples: Float32Array, channels: number) => {
  if (channels === 1) return samples;
  const mono = new Float32Array(samples.length / channels);
  for (let index = 0; index < mono.length; index++)
    for (let c = 0; c < channels; c++) mono[index] += samples[index * channels + c] / channels;
  return mono;
};

/** How alike two stretches are, -1 to 1. */
function likeness(x: Float32Array, a: number, b: number, length: number): number {
  let ab = 0,
    aa = 0,
    bb = 0;
  for (let index = 0; index < length; index++) {
    ab += x[a + index] * x[b + index];
    aa += x[a + index] ** 2;
    bb += x[b + index] ** 2;
  }
  return ab / Math.sqrt(aa * bb + 1e-12);
}

/** Repairs the click nearest `at_s` in interleaved samples, in place; null when there is too little sound before or after it. */
export function repairClick(samples: Float32Array, channels: number, rate: number, at_s: number): { from_s: number; to_s: number } | null {
  const x = wave(samples, channels);
  const reach = Math.round(FIND_S * rate);
  const near = Math.round(at_s * rate);
  let at = -1;
  let most = -1;
  for (let index = Math.max(2, near - reach); index <= Math.min(x.length - 1, near + reach); index++) {
    const jump = Math.abs(x[index] - 2 * x[index - 1] + x[index - 2]);
    if (jump > most) [most, at] = [jump, index];
  }
  if (at < 0) return null;
  const fade = Math.round(FADE_S * rate);
  const guard = Math.max(2, Math.round(BREAK_S * rate));
  const before = at - 1 - guard; // first sample the break may touch
  const after = at + guard; // first sample past it
  const shortest = after - before + fade;
  if (before - fade - shortest < 0 || after + fade > x.length) return null;
  let period = shortest;
  let best = -Infinity;
  for (let lag = shortest; lag <= PERIOD_MAX_S * rate && before - fade - lag >= 0; lag++) {
    const score = likeness(x, before - fade, before - fade - lag, fade) + likeness(x, after, after - lag, fade);
    if (score > best) [best, period] = [score, lag];
  }
  // The source of every sample written lies before the break, so nothing read here was written here first.
  const source = samples.slice((before - fade - period) * channels, (after + fade - period) * channels);
  const start = before - fade;
  for (let index = start; index < after + fade; index++) {
    const mix = index < before ? (index - start + 1) / (fade + 1) : index < after ? 1 : 1 - (index - after + 1) / (fade + 1);
    for (let c = 0; c < channels; c++) {
      const place = index * channels + c;
      samples[place] = samples[place] * (1 - mix) + source[(index - start) * channels + c] * mix;
    }
  }
  return { from_s: start / rate, to_s: (after + fade) / rate };
}
