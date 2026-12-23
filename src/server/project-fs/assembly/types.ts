import type { CameraFinish } from "../../media/cameras";
import type { PlacedItem } from "../drafts";
import type { CutGrade, ItemFit, SubtitleStyle } from "../format";
import type { Cue } from "../media-helpers";

/* What an edit asks for: its items, and the sounds, layers and subtitles laid over them. */

/** One entry of an edit list. `dissolve_s` cross-fades from the entry before it. */
export type EditItem =
  | {
      shot?: string;
      take?: string;
      in_s?: number;
      out_s?: number;
      speed?: number;
      freeze_s?: number;
      dissolve_s?: number;
      gain_db?: number;
      mute?: boolean;
      muted_on?: string;
      voice?: "original" | "clean" | "effects";
      grade?: CutGrade;
      backdrop?: { color: string } | { image: string };
      fit?: ItemFit;
    }
  | { image: string; duration_s: number; dissolve_s?: number; grade?: CutGrade; fit?: ItemFit }
  | { title: string; subtitle?: string; duration_s: number; dissolve_s?: number };

export interface EditOptions {
  scene_id?: string;
  allow_partial?: boolean;
  edit?: EditItem[];
  /** Mix each shot's current speech under its take, from the shot's first frame. */
  speech?: boolean;
  music?: { path: string; gain_db?: number; start_s?: number; duck?: boolean };
  /** Burn shot dialogue into the picture, timed as export_srt times it. */
  subtitles?: boolean;
  /**
   * An SRT file's cues on the film's clock (a cut's subtitles): burned into the
   * film, or written to the zip, in place of shot dialogue.
   */
  subtitle_file?: {
    path: string;
    cues: Cue[];
    /** How they look when burned (defaults from format.ts); `burn` false leaves the picture clean, `soft` adds a subtitle stream. */
    style?: SubtitleStyle & { size: number; color: string; outline: number; position: "bottom" | "top"; margin_v: number };
    burn?: boolean;
    soft?: boolean;
  };
  /** Sounds laid over the film at film times, as `resolveCut` places a cut's cues. */
  cues?: SoundCue[];
  /**
   * The film's versions, in place of `cues` and `subtitle_file`: one picture,
   * each with its own sounds and subtitles. A file each, named for its
   * language, or with `tracks` one file with a sound track per version and
   * each one's subtitles as a stream, none burned in.
   */
  versions?: FilmVersion[];
  tracks?: boolean;
  /** Pictures laid over the film, bottom first, as `resolveCut` places a cut's layer clips. */
  layers?: OverlayClip[];
  /** Duck music cues under the film's sound and speech cues (default true). */
  duck?: boolean;
  /** Normalise the finished mix to this integrated loudness; null or absent leaves it. */
  loudness_lufs?: number | null;
  /** The true-peak ceiling the levelled mix is limited under (default TRUE_PEAK_CEILING_DBTP). */
  true_peak_dbtp?: number;
  /** Explicit output frame (from export target: preview, 1080p, 1440p, 2160p). Defaults to preview (720p in project aspect). */
  frame?: { width: number; height: number };
  /**
   * Upscale each take item before grading, to `frame`, reusing shot-level
   * upscales and saving new ones as reusable takes. Returning null uses the
   * source take directly (already at/above target, or already an upscale).
   */
  upscale?: {
    frame: { width: number; height: number };
    upscaleItem: (item: {
      takePath: string;
      source: string;
      start: number;
      span: number;
      fps: number;
      work: string;
      fit: ItemFit;
    }) => Promise<{ file: string; trimmed: boolean } | null>;
    settings?: Record<string, unknown>;
  };
  /** Where the cut places each edit item, by index: recorded in the export's sidecar so a moment of it finds its item again (`drafts.ts`). */
  placed?: PlacedItem[];
  /** Each edit item's compiled grade (a .cube file, `media/grade.ts`), by index; null or absent leaves it ungraded. */
  item_luts?: Array<string | null>;
  /**
   * Each edit item's camera finish (`media/cameras.ts`), by index; null or
   * absent leaves it plain. Drawn on the graded picture after any upscale and
   * before layers and subtitles.
   */
  item_cameras?: Array<CameraFinish | null>;
  /**
   * Each edit item's sound, by index: the file to play in place of the take's
   * own track (its clean version, aligned with the take) and the gain to play
   * it at, replacing the item's `gain_db`. Null or absent keeps the take's track.
   */
  item_sounds?: Array<{ path: string; gain_db: number } | null>;
  /**
   * Write a zip for another editor instead of a mixed film: the silent picture,
   * one WAV stem per kind of sound, the dialogue as SRT, and a README.
   */
  stems?: boolean;
  /**
   * Film-time spans where the takes' own sound is a spoken line (shots with
   * dialogue): with speech cues, the voice the export's bus loudness is
   * measured from. Absent counts none of the takes' sound as voice.
   */
  speech_spans?: Array<{ from_s: number; to_s: number }>;
  /**
   * Render only items `first` to `last` (indices into the edit), cut on the
   * whole film's frames, as a scene render in exports/scenes/: the cues,
   * layers, subtitles and spans given on the film's clock are cut to its
   * stretch. Neither edge may fall inside a dissolve. Its take sound is kept
   * in the cache under its picture key, for a later film to join.
   */
  window?: SceneWindow;
  /**
   * Join these scene renders, in film order, in place of encoding the items:
   * each one's picture as it is (layers and burned subtitles in it) and its
   * kept take sound; then the film is mixed and delivered as one.
   */
  scene_parts?: Array<{ video: string; sound: string }>;
}

/** A stretch of the film rendered on its own: its edit items, and the scenes it holds under one key. */
export interface SceneWindow {
  first: number;
  last: number;
  key: string;
  scenes: string[];
  name: string;
}

/** One language's version of a film: its sounds and subtitles over the shared picture. `language` null is a film that names none. */
export interface FilmVersion {
  language: string | null;
  cues?: SoundCue[];
  subtitle_file?: EditOptions["subtitle_file"];
}

/** A sound placed on the film's clock: it plays `play_s` from `trim_in_s` into its file, starting at `start_s`. */
export interface SoundCue {
  kind: "music" | "narration" | "dialogue" | "effects";
  path: string;
  start_s: number;
  play_s: number;
  trim_in_s?: number;
  gain_db?: number;
  fade_in_s?: number;
  fade_out_s?: number;
}

/**
 * A picture over the film: a video from `in_s` or an image, playing `play_s`
 * from `start_s`, fitted inside the frame, scaled, centred at `x`, `y`
 * (fractions of the frame), at `opacity`, with fades. Transparency is kept.
 */
export interface OverlayClip {
  path: string;
  kind: "video" | "image";
  has_alpha: boolean;
  start_s: number;
  play_s: number;
  in_s?: number;
  x?: number;
  y?: number;
  scale?: number;
  /** contain fits it inside the frame; cover fills the frame, cropping what is over. */
  fit?: "contain" | "cover";
  opacity?: number;
  fade_in_s?: number;
  fade_out_s?: number;
}
