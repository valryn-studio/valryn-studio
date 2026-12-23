/*
  Valryn's camera finishes: what a picture would carry had a real camera,
  lens or filter made it. A finish is spatial and per frame (grain, halation,
  bloom, diffusion, lens falloff, fringing, sharpening), so it is an FFmpeg
  filter graph, not a LUT: a grade's colour (`looks.ts`, `grade.ts`) is
  applied first, then the finish, after any upscale and before layers and
  subtitles, so an upscaler never sees grain and text stays clean.

  Every size (blur, grain, fringe, falloff) is scaled by the picture's height
  over FINISH_HEIGHT, so a 768p preview and a 4K upscale look alike. No finish
  moves the frame: no shake, no weave, no reframing.

  Each recipe keeps its own colour cast small, so any look composes with it.
*/

export interface CameraFinish {
  preset: string;
  strength: number;
}
interface Preset {
  id: string;
  label: string;
  /** What it is, in a few words, for the film agent. */ about: string;
  graph: (b: Builder) => string[];
}

/** The height every recipe's sizes are written for. */
export const FINISH_HEIGHT = 768;

/** Draws one recipe's chains between `[<p>in]` and `[<p>out]`, labels prefixed so several finishes share one graph. */
class Builder {
  constructor(
    readonly width: number,
    readonly height: number,
    readonly frames: number,
    readonly fps: number,
    readonly p: string,
  ) {}
  get k() {
    return this.height / FINISH_HEIGHT;
  }
  l(name: string) {
    return `[${this.p}${name}]`;
  }
  px(value: number) {
    return +(value * this.k).toFixed(3);
  }
  even(value: number) {
    return Math.max(2, Math.round(value / 2) * 2);
  }
  /** A source of exactly this finish's frames. */
  source(spec: string) {
    return `${spec}:s=${this.width}x${this.height}:r=${this.fps},trim=end_frame=${this.frames}`;
  }
  /** 1 in the centre falling to 0 toward the corners, computed once and held; `ax` under 1 makes it a wider oval. */
  mask(out: string, inner: number, outer: number, ax = 1) {
    const e = `255*clip((${outer}-hypot(${ax}*(X-W/2)/(W/2),(Y-H/2)/(H/2)))/${+(outer - inner).toFixed(3)},0,1)`;
    return (
      `color=c=black:s=${this.width}x${this.height}:r=${this.fps},format=gbrp,trim=end_frame=1,geq=r='${e}':g='${e}':b='${e}',` +
      `loop=loop=${this.frames - 1}:size=1${this.l(out)}`
    );
  }
  /** A sharp centre and softer edges, as a lens wide open. */
  falloff(src: string, out: string, sigma: number, sigmaV: number, inner: number, outer: number, ax = 1) {
    return [
      `${this.l(src)}split=2${this.l(out + "s")}${this.l(out + "h")}`,
      `${this.l(out + "s")}gblur=sigma=${this.px(sigma)}:sigmaV=${this.px(sigmaV)}${this.l(out + "soft")}`,
      this.mask(out + "m", inner, outer, ax),
      `${this.l(out + "soft")}${this.l(out + "h")}${this.l(out + "m")}maskedmerge${this.l(out)}`,
    ];
  }
  /**
   * Grain laid over the picture: film grain is one plane of noise drawn on a
   * smaller canvas (`scale`) and enlarged, so it clumps; sensor noise is per
   * channel at full size.
   */
  grain(src: string, out: string, opts: { scale: number; amount: number; blur: number; colour?: boolean; opacity: number }) {
    const w = this.even(this.width * opts.scale),
      h = this.even(this.height * opts.scale);
    return [
      `color=c=0x808080:s=${w}x${h}:r=${this.fps},trim=end_frame=${this.frames},format=${opts.colour ? "gbrp" : "gray"},noise=alls=${opts.amount}:allf=t,` +
        `scale=${this.width}:${this.height}:flags=bicubic,gblur=sigma=${this.px(opts.blur)},format=gbrp${this.l(out + "g")}`,
      `${this.l(src)}${this.l(out + "g")}blend=all_mode=overlay:all_opacity=${opts.opacity}:shortest=1${this.l(out)}`,
    ];
  }
  /** The parts brighter than `from`, blurred and tinted: halation, bloom or a flare. */
  glow(src: string, out: string, from: number, sigma: number, sigmaV: number, tint: [number, number, number]) {
    return (
      `${this.l(src)}curves=all='0/0 ${from}/0 1/1',gblur=sigma=${this.px(sigma)}:sigmaV=${this.px(sigmaV)},` +
      `colorchannelmixer=rr=${tint[0]}:gg=${tint[1]}:bb=${tint[2]}${this.l(out)}`
    );
  }
  screen(a: string, b: string, out: string, opacity: number) {
    return `${this.l(a)}${this.l(b)}blend=all_mode=screen:all_opacity=${opacity}:shortest=1${this.l(out)}`;
  }
  /** Lateral fringing: red enlarged most, green a little, blue not, about the centre, so it grows toward the edges and is nil in the middle. */
  fringe(src: string, out: string, red: number, green: number) {
    const grow = (plane: string, by: number) =>
      `${this.l(out + plane)}scale=${this.even(this.width * (1 + by))}:-2,crop=${this.width}:${this.height},setsar=1${this.l(out + plane + "2")}`;
    return [
      `${this.l(src)}setsar=1,extractplanes=r+g+b${this.l(out + "r")}${this.l(out + "g")}${this.l(out + "b")}`,
      grow("r", red + green),
      grow("g", green),
      `${this.l(out + "g2")}${this.l(out + "b")}${this.l(out + "r2")}mergeplanes=0x001020:gbrp${this.l(out)}`,
    ];
  }
}

export const CAMERAS: Preset[] = [
  {
    // A digital cinema camera finished with film emulation in the grade: today's streaming drama and commercial look.
    id: "cinema",
    label: "Cinema",
    about: "a digital cinema camera finished with film emulation: streaming drama, commercials",
    graph: (b) => [
      `${b.l("in")}split=3${b.l("a")}${b.l("hl")}${b.l("bl")}`,
      `${b.l("a")}cas=0.3${b.l("a2")}`,
      ...b.falloff("a2", "lens", 1, 1, 0.55, 1.4),
      b.glow("hl", "hal", 0.8, 5, 5, [1, 0.32, 0.12]),
      b.glow("bl", "bloom", 0.62, 20, 20, [1, 1, 1]),
      b.screen("lens", "bloom", "l1", 0.12),
      b.screen("l1", "hal", "l2", 0.2),
      `${b.l("l2")}curves=all='0/0.012 0.25/0.245 0.75/0.755 0.9/0.875 1/0.955',vignette=angle=0.4${b.l("l3")}`,
      ...b.grain("l3", "out", { scale: 0.7, amount: 24, blur: 0.45, opacity: 0.3 }),
    ],
  },
  {
    // 16mm film: indie, music video, nostalgia. Coarse grain, strong warm halation, lifted blacks, soft.
    id: "16mm",
    label: "16mm Film",
    about: "small-format film, coarse grain and warm halation: indie, music video, nostalgia",
    graph: (b) => [
      `${b.l("in")}gblur=sigma=${b.px(0.75)},split=3${b.l("base")}${b.l("hl")}${b.l("bl")}`,
      b.glow("hl", "hal", 0.7, 7, 7, [1, 0.3, 0.1]),
      b.glow("bl", "bloom", 0.55, 18, 18, [1, 1, 1]),
      b.screen("base", "bloom", "l1", 0.12),
      b.screen("l1", "hal", "l2", 0.38),
      `${b.l("l2")}curves=all='0/0.04 0.25/0.27 0.75/0.74 1/0.92',vignette=angle=0.55${b.l("l3")}`,
      ...b.grain("l3", "out", { scale: 0.5, amount: 28, blur: 0.6, opacity: 0.36 }),
    ],
  },
  {
    // A full-frame mirrorless camera as it records: YouTube, documentary, corporate. Clean, crisp, fine sensor noise.
    id: "creator",
    label: "Creator",
    about: "a full-frame mirrorless camera as it records, clean with fine sensor noise: YouTube, documentary, corporate",
    graph: (b) => [
      `${b.l("in")}cas=0.3,curves=all='0/0 0.2/0.185 0.5/0.5 0.8/0.815 1/0.99',vignette=angle=0.25${b.l("a")}`,
      ...b.grain("a", "out", { scale: 1, amount: 8, blur: 0.25, colour: true, opacity: 0.3 }),
    ],
  },
  {
    // A Black Pro-Mist 1/4 in front of the lens: beauty, romance, dreamy music video. Glowing highlights, soft micro-contrast.
    id: "promist",
    label: "Pro-Mist",
    about: "a diffusion filter, glowing highlights and soft skin: close-ups, beauty, romance",
    graph: (b) => [
      `${b.l("in")}split=3${b.l("base")}${b.l("hl")}${b.l("halo")}`,
      b.glow("hl", "mist", 0.38, 36, 36, [1, 0.97, 0.94]),
      b.glow("halo", "halo2", 0.6, 7, 7, [1, 0.9, 0.82]),
      `${b.l("base")}gblur=sigma=${b.px(0.5)}${b.l("soft")}`,
      b.screen("soft", "mist", "l1", 0.55),
      b.screen("l1", "halo2", "l2", 0.25),
      `${b.l("l2")}curves=all='0/0.025 0.5/0.5 0.8/0.78 1/0.94'${b.l("l3")}`,
      ...b.grain("l3", "out", { scale: 0.8, amount: 14, blur: 0.4, opacity: 0.2 }),
    ],
  },
  {
    // Anamorphic lenses: blockbusters and car ads. Blue horizontal flares, oval falloff, fringing, a deeper vignette.
    id: "anamorphic",
    label: "Anamorphic",
    about: "anamorphic lenses, blue flares off lights and oval falloff: hero shots, night, product",
    graph: (b) => [
      `${b.l("in")}split=3${b.l("a")}${b.l("hl")}${b.l("st")}`,
      ...b.fringe("a", "ca", 0.003, 0.0015),
      ...b.falloff("ca", "lens", 2.4, 1.2, 0.35, 1.2, 0.8),
      b.glow("st", "streak", 0.68, 120, 0.7, [0.1, 0.5, 1]),
      b.glow("hl", "bloom", 0.66, 14, 14, [1, 0.92, 0.85]),
      b.screen("lens", "streak", "l1", 0.9),
      b.screen("l1", "bloom", "l2", 0.12),
      `${b.l("l2")}curves=all='0/0 0.2/0.17 0.5/0.5 0.85/0.87 1/0.97',vignette=angle=0.55${b.l("l3")}`,
      ...b.grain("l3", "out", { scale: 0.7, amount: 22, blur: 0.45, opacity: 0.28 }),
    ],
  },
  {
    // A phone's computational video: UGC and social. HDR-flattened, strong local contrast, oversharpened, colour noise, no vignette.
    id: "phone",
    label: "Phone",
    about: "a phone's computational video, HDR and oversharpened: UGC and social (shows AI flaws more, not less)",
    graph: (b) => [
      `${b.l("in")}curves=all='0/0.03 0.15/0.21 0.5/0.55 0.85/0.85 1/0.95',split=3${b.l("p")}${b.l("p1")}${b.l("p2")}`,
      `${b.l("p1")}gblur=sigma=${b.px(18)}${b.l("pblur")}`,
      `${b.l("p2")}${b.l("pblur")}blend=all_mode=grainextract${b.l("detail")}`,
      `${b.l("p")}${b.l("detail")}blend=all_mode=grainmerge:all_opacity=0.5${b.l("local")}`,
      `${b.l("local")}cas=0.7,unsharp=5:5:0.5,eq=saturation=1.1,format=gbrp${b.l("a")}`,
      ...b.grain("a", "out", { scale: 1, amount: 14, blur: 0.2, colour: true, opacity: 0.3 }),
    ],
  },
];

export function findCamera(id: string): Preset | undefined {
  return CAMERAS.find((camera) => camera.id === id);
}

export function cameraList(): Array<{ id: string; label: string }> {
  return CAMERAS.map(({ id, label }) => ({ id, label }));
}

/**
 * The finish an item gets: its own when it has one (a null preset turns the
 * film's off for it), else the film's. Strength defaults to 1; none at all,
 * strength 0 or a preset that no longer exists is no finish.
 */
export function resolveCamera(
  film: { preset: string | null; strength?: number } | null | undefined,
  own: { preset: string | null; strength?: number } | null | undefined,
): CameraFinish | null {
  const chosen = own ?? film;
  if (!chosen?.preset || !findCamera(chosen.preset)) return null;
  const strength = chosen.strength ?? 1;
  return strength > 0 ? { preset: chosen.preset, strength: Math.min(1, strength) } : null;
}

/**
 * One finish as filter chains from `[<prefix>in]` to `[<prefix>out]`, both
 * gbrp, over exactly `frames` frames of `frame`. Under full strength the
 * finished picture is laid over the plain one at that opacity.
 */
export function cameraChains(
  finish: CameraFinish,
  frame: { width: number; height: number },
  frames: number,
  fps: number,
  prefix: string,
): string[] {
  const preset = findCamera(finish.preset);
  if (!preset) throw new Error(`No camera finish ${finish.preset}.`);
  const b = new Builder(frame.width, frame.height, frames, fps, prefix);
  if (finish.strength >= 1) return preset.graph(b);
  // The recipe drawn under its own prefix, `<prefix>f`, so it runs from [<prefix>fin] to [<prefix>fout].
  const inner = new Builder(frame.width, frame.height, frames, fps, `${prefix}f`);
  return [
    `${b.l("in")}split=2${b.l("plain")}${inner.l("in")}`,
    ...preset.graph(inner),
    // blend's normal mode keeps the first input at all_opacity, so the plain picture takes what the finish does not.
    `${b.l("plain")}${inner.l("out")}blend=all_mode=normal:all_opacity=${+(1 - finish.strength).toFixed(3)}:shortest=1${b.l("out")}`,
  ];
}

/**
 * The whole picture's filter graph, `[0:v]` to `[v]`: each span of frames
 * through its own finish (or none), joined again. Neighbouring spans with the
 * same finish are drawn as one, and a picture with one finish throughout is
 * not split at all.
 */
export function cameraGraph(
  spans: Array<{ from: number; to: number; finish: CameraFinish | null }>,
  frame: { width: number; height: number },
  fps: number,
): string {
  const runs: typeof spans = [];
  for (const span of spans) {
    if (span.to <= span.from) continue;
    const last = runs.at(-1);
    if (last && last.to === span.from && sameFinish(last.finish, span.finish)) last.to = span.to;
    else runs.push({ ...span });
  }
  if (!runs.length) throw new Error("A camera finish needs at least one frame.");
  const chains: string[] = [];
  const outs: string[] = [];
  const whole = runs.length === 1;
  if (!whole) chains.push(`[0:v]format=gbrp,split=${runs.length}${runs.map((_, at) => `[s${at}]`).join("")}`);
  for (const [at, run] of runs.entries()) {
    const head = whole ? "[0:v]format=gbrp" : `[s${at}]trim=start_frame=${run.from}:end_frame=${run.to},setpts=PTS-STARTPTS`;
    if (!run.finish) {
      chains.push(`${head}[o${at}]`);
      outs.push(`[o${at}]`);
      continue;
    }
    chains.push(`${head}[c${at}in]`, ...cameraChains(run.finish, frame, run.to - run.from, fps, `c${at}`));
    outs.push(`[c${at}out]`);
  }
  chains.push(whole ? `${outs[0]}format=yuv420p[v]` : `${outs.join("")}concat=n=${runs.length}:v=1:a=0,format=yuv420p[v]`);
  return chains.join(";");
}

function sameFinish(a: CameraFinish | null, b: CameraFinish | null) {
  return a === b || (!!a && !!b && a.preset === b.preset && a.strength === b.strength);
}
