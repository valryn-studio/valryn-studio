/**
 * What a clip is called.
 *
 * One field does two jobs: it labels the step on a shot's strip, and it is what
 * an unassigned clip shows in the library instead of reading "Unassigned". Both
 * want the same short, honest phrase.
 *
 * Deliberately NOT derived from prompt text. An asset auto-named from the first
 * words of a prompt is the `20260715_103115.jpg` problem wearing a name — it
 * looks filed and says nothing — and the same is true of a clip. What is used
 * instead is the thing that actually produced it: the operation, or the filename
 * the user chose. Every one of these is editable afterwards, so the name is
 * written rather than derived the moment anyone disagrees with it.
 */

/** Labels for the operations this app performs, in the user's words. */
export const STEP_NAMES = {
  render: "Render",
  upload: "Upload",
  remove_bg: "No background",
  extract_audio: "Extracted Audio",
  mute_video: "Video (No Audio)",
  enhance_voice: "Clean voice",
  excerpt: "Excerpt",
  upscale: "Upscaled",
  motion: "Motion graphic",
} as const;

/** What a still Valryn filed as `<role>-NN` is called, by role. */
export const ROLE_LABELS = {
  sheet: "Sheet",
  view: "View",
  opening: "Opening frame",
  closing: "Closing frame",
  turnaround: "Turnaround",
  extract: "Extract",
} as const;

/** The other words in a name Valryn gives. components/ui/media-names.ts shows them translated. */
export const MEDIA_WORDS = {
  take: "Take",
  speech: "Speech",
  music: "Music",
  sfx: "SFX",
  audio: "Audio",
  narration: "Narration",
  image: "Image",
  cut: "Cut",
} as const;

/** A filename as a label: no extension, no UUID prefix, not empty. */
export function nameFromFilename(filename: string | null | undefined): string | null {
  if (!filename) return null;
  const base = filename
    .replace(/^[0-9a-f-]{36}_/i, "")
    .replace(/\.[A-Za-z0-9]{1,8}$/, "")
    .trim();
  return base || null;
}

/** A stable name for a still at the moment it enters the library. */
export function imageNameFor(candidate?: string | null): string {
  return nameFromFilename(candidate) || MEDIA_WORDS.image;
}

/**
 * The name to store for a clip the app produced itself.
 *
 * `mode` is what the worker already records as `prompt_mode`, which for a render
 * is an H3 mode like `Ref2VA` and for the background tools is the operation. A
 * render is called "Render" whichever H3 mode produced it, because the mode is a
 * routing detail and the user did not choose it.
 */
export function stepNameFor(mode: string | null | undefined, originalFilename?: string | null): string {
  if (mode === "upload") return nameFromFilename(originalFilename) || STEP_NAMES.upload;
  if (mode && mode in STEP_NAMES) return STEP_NAMES[mode as keyof typeof STEP_NAMES];
  return STEP_NAMES.render;
}

/**
 * A shot's storyboard folder name, fixed when the folder is made: "S14 · Shot 01 ·
 * description". Renaming the folder is the user's; this never runs over it.
 */
export function storyboardFolderName(
  sceneNumber: number | null | undefined,
  shotNumber: number | null | undefined,
  description?: string | null,
): string {
  const label = shotLabel(sceneNumber, shotNumber);
  return description?.trim() ? `${label} · ${description.trim()}` : label;
}

const pad = (n: number | null | undefined) => String(n ?? 0).padStart(2, "0");

/** "S14": which scene a piece of media belongs to. */
export function sceneLabel(sceneNumber: number | null | undefined): string {
  return `S${pad(sceneNumber)}`;
}

/** "S14 · Shot 01": which shot a piece of media belongs to, in every name that carries it. */
export function shotLabel(sceneNumber: number | null | undefined, shotNumber: number | null | undefined): string {
  return `${sceneLabel(sceneNumber)} · Shot ${pad(shotNumber)}`;
}

/**
 * A shot's generated media is named for its shot, "S14 · Shot 01 · Render":
 * a bare "Render" or "Opening frame" cannot be told apart from forty others.
 */
export function shotMediaName(sceneNumber: number | null | undefined, shotNumber: number | null | undefined, step: string): string {
  return `${shotLabel(sceneNumber, shotNumber)} · ${step}`;
}
