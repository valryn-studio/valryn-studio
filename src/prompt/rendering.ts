/**
 * How a drafted image prompt names its medium, by the project's style preset
 * (config/styles.json). Live-action styles are photographic; the animated
 * ones say what they are drawn or rendered as, so a sheet or storyboard in an
 * anime project is not asked for a photograph.
 */
export interface Rendering {
  /** True when the style is live action, so photographic detail applies. */
  photographic: boolean;
  /** What a storyboard frame is, before its aspect ratio. */
  still: string;
  /** The medium, opening the closing clause of a draft. */
  finish: string;
}

const ANIMATED: Record<string, Rendering> = {
  anime: { photographic: false, still: "Anime film still", finish: "Hand-drawn anime, clean line art, flat cel shading" },
  "3d-animation": {
    photographic: false,
    still: "3D animated film still",
    finish: "3D animated render, clean modelled surfaces, soft global illumination",
  },
};

const PHOTOGRAPHIC: Rendering = { photographic: true, still: "Cinematic film still", finish: "Photographic" };

export function renderingFor(style?: string | null): Rendering {
  const id = (style || "").trim().toLowerCase();
  // `illustrated` is the earlier name of 3d-animation (prompt/emitter.ts).
  return ANIMATED[id === "illustrated" ? "3d-animation" : id] ?? PHOTOGRAPHIC;
}
