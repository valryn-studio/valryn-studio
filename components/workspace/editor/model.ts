/*
  The editor's view of cut.json, as `get_cut` returns it (src/server/project-fs/cut.ts
  `Timeline`), and the small helpers every part of the editor shares. The editor
  never computes a placement of its own: every time it draws comes from the
  server's timeline, and every edit is an op whose answer it reads back.
*/

export type CueKind = "music" | "narration" | "dialogue" | "effects";
export type Voice = "original" | "clean" | "effects";

export interface EditItem {
  id?: string;
  shot?: string;
  take?: string;
  in_s?: number;
  out_s?: number;
  speed?: number;
  freeze_s?: number;
  dissolve_s?: number;
  gain_db?: number;
  mute?: boolean;
  voice?: Voice;
  grade?: Grade;
  camera?: Camera;
  backdrop?: { color: string } | { image: string };
  image?: string;
  title?: string;
  subtitle?: string;
  duration_s?: number;
}

export type Bus = "dialogue" | "narration" | "effects" | "music";

/** How a clip's sound is mixed: its bus, the file played, its measured loudness, its level to the bus target, and the gain in all. */
export interface ClipSound {
  bus: Bus;
  path: string;
  clean_path: string | null;
  effects_path: string | null;
  measured_lufs: number | null;
  level_db: number;
  gain_db: number;
}

export interface TimelineItem {
  index: number;
  item_id: string | null;
  kind: "shot" | "image" | "title";
  label: string;
  shot_id: string | null;
  scene_id: string | null;
  path: string | null;
  start_s: number;
  duration_s: number;
  dissolve_s: number;
  source_s: number | null;
  edit: EditItem;
  sound: ClipSound | null;
  /** Its compiled grade's hash (the film's and its own), or null when ungraded. */
  lut: string | null;
  /** The camera finish it gets (the film's, or its own in its place), or null. */
  camera: { preset: string; strength: number } | null;
  /** Its take's newest cutout, or null. */
  cutout: string | null;
}

/** A colour grade as cut.json holds it (src/server/project-fs/format.ts gradeSchema). */
export interface Grade {
  look?: string | null;
  look_strength?: number;
  match?: true;
  lut?: string | null;
  exposure?: number;
  contrast?: number;
  saturation?: number;
  temperature?: number;
  tint?: number;
  highlights?: number;
  shadows?: number;
  lift?: [number, number, number];
  gamma?: [number, number, number];
  gain?: [number, number, number];
}

/** A camera finish as cut.json holds it (src/server/project-fs/format.ts cameraSchema); an item's null preset turns the film's off for it. */
export interface Camera {
  preset: string | null;
  strength?: number;
}

export interface TimelineScene {
  scene_id: string;
  number: number;
  name: string;
  start_s: number;
  duration_s: number;
  skipped: boolean;
  shots: number;
}

export interface TimelineCue {
  id: string;
  kind: CueKind;
  path: string;
  start_s: number;
  in_s?: number;
  duration_s?: number;
  gain_db?: number;
  fade_in_s?: number;
  fade_out_s?: number;
  note?: string;
  voice?: Voice;
  /** The one language whose version plays it; without one, every version does. */
  language?: string;
  play_s: number;
  file_duration_s: number | null;
  sound: ClipSound;
  /** The level and fades the render mixes it at. */
  mix: { gain_db: number; fade_in_s: number; fade_out_s: number };
}

export interface LayerClip {
  id: string;
  track: LayerTrack;
  path: string;
  kind: "video" | "image";
  has_alpha: boolean;
  start_s: number;
  in_s?: number;
  duration_s?: number;
  x?: number;
  y?: number;
  scale?: number;
  fit?: "contain" | "cover";
  opacity?: number;
  fade_in_s?: number;
  fade_out_s?: number;
  note?: string;
  play_s: number;
  file_duration_s: number | null;
}

/** The two tracks over the picture, in drawing order (src/server/project-fs/format.ts LAYER_TRACKS). */
export type LayerTrack = "overlay" | "graphics";
export interface TimelineLayer {
  id: LayerTrack;
  name: string;
  clips: LayerClip[];
}
export interface SubtitleLine {
  start: number;
  end: number;
  text: string;
  index: number;
}
export interface SubtitleStyle {
  font?: string;
  size: number;
  color: string;
  outline: number;
  position: "bottom" | "top";
  margin_v: number;
  max_chars?: number;
}

export interface Timeline {
  /** The version shown, and every language the film comes out in, the main one first; null and empty in a film without languages. */
  language: string | null;
  languages: string[];
  has_cut_file: boolean;
  fps: number;
  total_s: number;
  items: TimelineItem[];
  scenes: TimelineScene[];
  cues: TimelineCue[];
  layers: TimelineLayer[];
  missing_shots: Array<{ shot_id: string; label: string }>;
  issues: Array<{
    cue_id?: string;
    clip_id?: string;
    item_id?: string;
    message: string;
    /** The update_cue that ends a cut-off voice in a pause. */
    fix?: { cue_id: string; duration_s: number };
  }>;
  mix: {
    lufs: number;
    profile: string | null;
    lufs_range: { min: number; max: number };
    true_peak_dbtp: number;
    buses: Record<Bus, number>;
    profiles: Array<{ name: string; label: string; lufs: number }>;
    bus_targets: Record<Bus, number>;
  };
  grade: Grade | null;
  looks: Array<{ id: string; label: string }>;
  camera: Camera | null;
  cameras: Array<{ id: string; label: string }>;
  subtitles: {
    path: string;
    lines: SubtitleLine[];
    past_end: number;
    style: SubtitleStyle;
    burn: boolean;
    soft: boolean;
    issues: Array<{ index: number; message: string }>;
  } | null;
  subtitle_issue: string | null;
}

/** A language by its own name: English, 中文. */
export function languageLabel(tag: string): string {
  try {
    return new Intl.DisplayNames([tag], { type: "language" }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/** Whether the film comes out in more than one language. */
export const hasVersions = (timeline: Pick<Timeline, "languages">) => timeline.languages.length > 1;

export interface CutState {
  timeline: Timeline;
  render: { path: string; created_at: string } | null;
  base: string;
  history: { undo: number; redo: number };
}

/**
 * What the inspector and the keyboard act on. Picture items, cues and layer
 * clips can be selected together (Ctrl or Shift adds to the selection), and a
 * selection of more than one kind is `mixed`.
 */
export type Selection =
  | { kind: "item"; ids: string[] }
  | { kind: "cue"; ids: string[] }
  | { kind: "clip"; ids: string[] }
  | { kind: "mixed"; items: string[]; cues: string[]; clips: string[] }
  | { kind: "scene"; id: string }
  | { kind: "subtitle"; index: number }
  | null;

export interface SelectedParts {
  items: string[];
  cues: string[];
  clips: string[];
}

/** The items, cues and layer clips a selection holds (none for a scene or subtitle line). */
export function selectedParts(selection: Selection): SelectedParts {
  if (!selection) return { items: [], cues: [], clips: [] };
  if (selection.kind === "mixed") return { items: selection.items, cues: selection.cues, clips: selection.clips };
  if (selection.kind === "item") return { items: selection.ids, cues: [], clips: [] };
  if (selection.kind === "cue") return { items: [], cues: selection.ids, clips: [] };
  if (selection.kind === "clip") return { items: [], cues: [], clips: selection.ids };
  return { items: [], cues: [], clips: [] };
}

/** A selection of these parts: one kind when only one is there, else mixed; null when empty. */
export function fromParts(parts: SelectedParts): Selection {
  const kinds = (["item", "cue", "clip"] as const).filter((kind) => parts[`${kind}s`].length);
  if (!kinds.length) return null;
  if (kinds.length > 1) return { kind: "mixed", ...parts };
  return { kind: kinds[0], ids: parts[`${kinds[0]}s`] };
}

/** `next` added to `current`, or taken out of it when all of it is in already: what Ctrl- or Shift-click does. */
export function toggleSelection(current: Selection, next: Selection): Selection {
  const have = selectedParts(current),
    add = selectedParts(next);
  const keys = ["items", "cues", "clips"] as const;
  if (keys.every((key) => !add[key].length)) return current;
  const removing = keys.every((key) => add[key].every((id) => have[key].includes(id)));
  const merged = (key: (typeof keys)[number]) =>
    removing ? have[key].filter((id) => !add[key].includes(id)) : [...have[key], ...add[key].filter((id) => !have[key].includes(id))];
  return fromParts({ items: merged("items"), cues: merged("cues"), clips: merged("clips") });
}

/** Clips of one track that overlap, each in the first lane free at its start, as CapCut stacks them: each id's lane, and how many lanes. */
export function lanesOf<T extends { id: string; start_s: number; play_s: number }>(
  clips: T[],
): { lane: Map<string, number>; count: number } {
  const ends: number[] = [];
  const lane = new Map<string, number>();
  for (const clip of [...clips].sort((x, y) => x.start_s - y.start_s)) {
    let index = ends.findIndex((end) => end <= clip.start_s + 1e-6);
    if (index < 0) {
      index = ends.length;
      ends.push(0);
    }
    ends[index] = clip.start_s + clip.play_s;
    lane.set(clip.id, index);
  }
  return { lane, count: Math.max(1, ends.length) };
}

/** A time snapped to the film's frames (`timeline.fps`). */
export const snapFrame = (seconds: number, fps: number) => Math.round(seconds * fps) / fps;

/** m:ss.f, or m:ss:ff in frames of `fps` when given. */
export function clock(seconds: number, fps?: number) {
  const safe = Math.max(0, seconds);
  const minutes = Math.floor(safe / 60);
  const rest = safe - minutes * 60;
  if (fps) {
    const whole = Math.floor(rest + 1e-6);
    return `${minutes}:${String(whole).padStart(2, "0")}:${String(Math.round((rest - whole) * fps) % fps).padStart(2, "0")}`;
  }
  return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
}

/** "1:23.4", "83.4" or "83" as seconds; null when it is none of them. */
export function parseClock(text: string): number | null {
  const match = /^\s*(?:(\d+):)?(\d+(?:\.\d+)?)\s*$/.exec(text);
  return match ? Number(match[1] ?? 0) * 60 + Number(match[2]) : null;
}

/** A project file named by the folder that owns it: "母亲 · speech-04", "15-三叔进门 · take-01". */
export function fileLabel(relative: string) {
  const parts = relative.split("/");
  const file = parts[parts.length - 1].replace(/\.[^.]+$/, "");
  const owner = ["audio", "takes", "images", "videos", "storyboards"].includes(parts[parts.length - 2])
    ? parts[parts.length - 3]
    : parts[parts.length - 2];
  return owner ? `${owner} · ${file}` : file;
}

/** A project file as the project-media route serves it. */
export const mediaUrl = (projectId: string, relative: string, query = "") =>
  `/api/project-media/${projectId}/${relative.split("/").map(encodeURIComponent).join("/")}${query}`;

/** Decibels to a linear gain, for the preview's volumes. */
export const dbToGain = (db: number) => Math.pow(10, db / 20);
