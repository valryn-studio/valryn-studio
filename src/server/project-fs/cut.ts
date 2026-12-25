import { readTextSync } from "./atomic-write";
import { planShares } from "./fit-size";
import { createHash } from "node:crypto";
import { findLook, lookList } from "../media/looks";
import { cameraList, findCamera, resolveCamera, type CameraFinish } from "../media/cameras";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { probeAudioAsync, probeVideoAsync, type VideoProbe } from "../media/probe";
import { cachedProbe } from "../media/probe-cache";
import { inParallel } from "../media/in-parallel";
import {
  BUS_TARGETS_LUFS,
  BUSES,
  DEFAULT_DELIVERY,
  DELIVERY_TARGETS,
  deliveryProfile,
  LEVEL_MAX_BOOST_DB,
  levelGain,
  LUFS_RANGE,
  measureLoudness,
  TRUE_PEAK_CEILING_DBTP,
  type Bus,
  type DeliveryTarget,
} from "../media/loudness";
import {
  cutSchema,
  layerTracks,
  SUBTITLE_STYLE_DEFAULTS,
  type CutCue,
  type CutFile,
  type CutCamera,
  type CutGrade,
  type CutLayerClip,
  type CutMix,
  type CutSubtitles,
  type LayerTrack,
  type SubtitleStyle,
} from "./format";

/** What the editor calls each track over the picture. */
export const TRACK_NAMES: Record<LayerTrack, string> = { overlay: "Overlay", graphics: "Graphics" };
import { gradeLut, isIdentity, lutFile, parseCube } from "../media/grade";
import { parseProjectJson } from "./json";
import { projectPathResolver, resolveProjectPath, type PathResolver } from "./paths";
import { once } from "./read-once";
import { currentTake, scanProject, type ProjectMedia, type ScannedProject } from "./scan";
import { assembleEdit } from "./edit-assembly";
import { sceneWindowKeys } from "./assembly/scene-window";
import { findTake } from "./assembly/plan";
import { type EditItem, type EditOptions } from "./assembly/types";
import { itemFrame as frameAt } from "./assembly/clock";
import { FILM_FPS } from "./film-fps";
import { keptSound } from "./piece-cache";
import { fileSafe, writeUnderFreeName } from "./export-name";
import { parseSrt, shotCues, srtText, writtenWords, type Cue } from "./media-helpers";
import { allMedia } from "./model";
import { reviewPassed } from "../../media/review";
import {
  breakCue,
  CUT_OVERHANG_S,
  CUT_SNAP_S,
  FASTEST_READ,
  hasWideText,
  lineFits,
  lineWidth,
  LONGEST_SUBTITLE_S,
  readableWidth,
  sentences,
  SHORTEST_SUBTITLE_S,
  splitAtUnit,
} from "./subtitle-lines";
import {
  cutFingerprint,
  followTakes,
  keepTakeLengths,
  lengthsChanged,
  readTakeLengths,
  type FollowItem,
  type TakeLengths,
} from "./cut-follow";
import { isSpoken, spokenUnits, whenSaid, type Heard, type Speech, type SpokenCue, type SpokenUnit } from "./subtitle-follow";
import { heardSegments, lineUnits, type Transcript, type TranscriptSegment } from "../media/transcript";
import { resolveExportDimensions, type ExportTarget } from "../../media/dims";
import type { DetailChoice, Detailer, UpscalerChoice } from "../../providers/fixtures";
import { planExport } from "./export-plan";

/*
  The film's assembly as times: where each picture item starts and how long it
  runs, and where each cue starts and how long it plays. The Assembly view,
  the agent's plan-only call and the renderer all read this one answer, so what
  the lanes show is what renders.

  Lengths are probed from the files, as the renderer measures them, and cached
  by path and modification time so reopening the view does not re-probe the film.
*/

export const CUT_FILE = "cut.json";

export interface TimelineItem {
  index: number;
  /** The edit item's `id`, or the one its first write will give it (`derivedItemId`). */
  item_id: string;
  kind: "shot" | "image" | "title";
  label: string;
  shot_id: string | null;
  scene_id: string | null;
  /** The take, image or nothing (a title) this item shows. */
  path: string | null;
  start_s: number;
  duration_s: number;
  dissolve_s: number;
  /** A shot item's whole take length, which bounds its trim; null for images and titles. */
  source_s: number | null;
  edit: EditItem;
  /** How a shot item's own sound is mixed; null for stills and titles. */
  sound: ClipSound | null;
  /** The compiled LUT (its hash) of the film's grade and the item's own, or null when ungraded. Titles are never graded. */
  lut: string | null;
  /** The camera finish the item gets (the film's, or its own in its place), or null for none. Titles never get one. */
  camera: CameraFinish | null;
  /** A shot item's take's newest cutout (remove_background), which use_cutout lays on a layer; null when it has none. */
  cutout: string | null;
}

/**
 * How one clip's sound sits in the mix: its bus, the file played (the source,
 * or its clean version), its measured loudness over the part that plays, the
 * level that brings it to its bus target, and the gain applied in all
 * (level, the clip's own gain_db and the bus trim).
 */
export interface ClipSound {
  bus: Bus;
  path: string;
  /** The source's clean version, when enhance_voice has made one. */
  clean_path: string | null;
  /** The source less its clean voice, made beside it by the same enhance_voice job. */
  effects_path: string | null;
  measured_lufs: number | null;
  level_db: number;
  gain_db: number;
  /**
   * How far below its bus target a clip stays because levelling stopped at
   * its bus's lift limit, after its own gain_db; null when it reaches the
   * target (or its bus is never lifted).
   */
  short_by_db: number | null;
}

/** A layer clip placed on the film's clock: how long it plays, and what it is. */
export interface TimelineLayerClip extends CutLayerClip {
  track: LayerTrack;
  kind: "video" | "image";
  play_s: number;
  file_duration_s: number | null;
  has_alpha: boolean;
}

export interface TimelineLayer {
  id: LayerTrack;
  name: string;
  clips: TimelineLayerClip[];
}

/**
 * How each kind of cue sits in the mix, so a cue needs only a start time: its
 * bus (whose target its measured level is brought to) and its fades. Music is
 * a bed under the film: faded, ducked under dialogue and narration, and it
 * ends where the next music cue starts. Narration plays its whole length; a
 * take's separated dialogue and effects play as their takes did.
 */
export const CUE_RULES = {
  music: { bus: "music", fade_in_s: 1.2, fade_out_s: 2.5 },
  narration: { bus: "narration", fade_in_s: 0, fade_out_s: 0 },
  dialogue: { bus: "dialogue", fade_in_s: 0, fade_out_s: 0 },
  effects: { bus: "effects", fade_in_s: 0, fade_out_s: 0 },
} as const satisfies Record<CutCue["kind"], { bus: Bus; fade_in_s: number; fade_out_s: number }>;
/** A cue's fades: its kind's, replaced by its own. */
export function cueFades(cue: CutCue) {
  const rule = CUE_RULES[cue.kind];
  return { fade_in_s: cue.fade_in_s ?? rule.fade_in_s, fade_out_s: cue.fade_out_s ?? rule.fade_out_s };
}

export interface TimelineCue extends CutCue {
  play_s: number;
  file_duration_s: number | null;
  sound: ClipSound;
  /** The gain and fades the render mixes it at, so a preview can play it the same way. */
  mix: { gain_db: number; fade_in_s: number; fade_out_s: number };
}

/** The cut's mix: its loudness and the profile that names it (null when custom), the true-peak ceiling, and each bus's trim. */
export interface TimelineMix {
  lufs: number;
  profile: DeliveryTarget | null;
  lufs_range: { min: number; max: number };
  true_peak_dbtp: number;
  buses: Record<Bus, number>;
  /** What can be chosen, and each bus's level, so the editor never restates them. */
  profiles: Array<{ name: DeliveryTarget; label: string; lufs: number }>;
  bus_targets: Record<Bus, number>;
}

/**
 * A scene as the cut uses it: where its shots start on the film's clock and
 * how long they run together, or, when the cut skips it, where it would have
 * been (`duration_s` 0). A scene the edit list returns to later has a block
 * for each run of its shots.
 */
export interface TimelineScene {
  scene_id: string;
  number: number;
  name: string;
  start_s: number;
  duration_s: number;
  skipped: boolean;
  shots: number;
}

/**
 * The cut's subtitle layer: an .srt in the project, timed on the film's clock.
 * `lines` are the cues that fall inside the film, cut at its end.
 */
export interface TimelineSubtitles {
  path: string;
  /** The lines that fall inside the film, cut at its end; `index` is the line's place in the file, which the subtitle ops name. */
  lines: Array<Cue & { index: number }>;
  /** Cues that start after the film ends; they are not shown. */
  past_end: number;
  /** How they look, defaults filled in (`font` absent means the platform's CJK font). */
  style: ResolvedSubtitleStyle;
  burn: boolean;
  soft: boolean;
  /** How many Chinese characters fit on one burned-in line at the film's frame and this size (a Latin letter is about half of one); a wider line is wrapped by the renderer wherever it likes. */
  line_fits: number;
  /** What is wrong with a line: overlapping the next, after the film's end, too long or wide for the picture, too fast to read, up too briefly or too long, a flash over a cut, or words the cut says at another time or not at all. Reported, never fixed. */
  issues: Array<{ index: number; message: string }>;
}

export type ResolvedSubtitleStyle = SubtitleStyle & {
  size: number;
  color: string;
  outline: number;
  position: "bottom" | "top";
  margin_v: number;
};

/** cut.json's subtitles as one shape, whether it names a path or a path with style. */
export function subtitlesOf(
  given: CutSubtitles | null | undefined,
): { path: string; style: ResolvedSubtitleStyle; burn: boolean; soft: boolean; timed_on: Record<string, string> } | null {
  if (!given) return null;
  const entry = typeof given === "string" ? { path: given } : given;
  return {
    path: entry.path,
    style: { ...SUBTITLE_STYLE_DEFAULTS, ...(typeof given === "string" ? {} : given.style) },
    burn: (typeof given === "string" ? undefined : given.burn) ?? true,
    soft: (typeof given === "string" ? undefined : given.soft) ?? false,
    timed_on: (typeof given === "string" ? undefined : given.timed_on) ?? {},
  };
}

/** The film's languages, the main one first; none when cut.json names none. */
export function cutLanguages(cut: Pick<CutFile, "language" | "versions">): string[] {
  return cut.language ? [cut.language, ...(cut.versions ?? []).map((version) => version.language)] : [];
}

/** The language of the version asked for: the main one without `language`; null when the cut names none. A language it does not have is refused. */
export function cutLanguage(cut: Pick<CutFile, "language" | "versions">, language?: string | null): string | null {
  const languages = cutLanguages(cut);
  if (!language) return languages[0] ?? null;
  if (!languages.includes(language))
    throw Object.assign(
      new Error(
        languages.length
          ? `The cut has no ${language} version; its languages are ${languages.join(", ")}. Add one with set_languages.`
          : `The cut names no languages, so it has no ${language} version. Name them with set_languages.`,
      ),
      { status: 400 },
    );
  return language;
}

/** One version's subtitles as cut.json has them. */
export function versionSubtitles(cut: Pick<CutFile, "language" | "versions" | "subtitles">, language: string | null): CutSubtitles | null {
  return (
    (language && language !== cut.language ? cut.versions?.find((version) => version.language === language)?.subtitles : cut.subtitles) ??
    null
  );
}

/** The .srt of every version, each once. */
export function subtitlePaths(cut: Pick<CutFile, "language" | "versions" | "subtitles">): string[] {
  const named = [cut.subtitles, ...(cut.versions ?? []).map((version) => version.subtitles)].flatMap(
    (given) => subtitlesOf(given)?.path ?? [],
  );
  return [...new Set(named)];
}

/** The languages each .srt is the subtitles of; null is a film without languages. */
export function srtLanguages(cut: Pick<CutFile, "language" | "versions" | "subtitles">): Map<string, Array<string | null>> {
  const found = new Map<string, Array<string | null>>();
  const languages = cutLanguages(cut);
  for (const language of languages.length ? languages : [null]) {
    const relative = subtitlesOf(versionSubtitles(cut, language))?.path;
    if (relative) found.set(relative, [...(found.get(relative) ?? []), language]);
  }
  return found;
}

/** Whether two cues are ever heard together: in one language, or one of them in all. */
export const heardTogether = (a: Pick<CutCue, "language">, b: Pick<CutCue, "language">) =>
  !a.language || !b.language || a.language === b.language;

export interface Timeline {
  /** The version this timeline is, and every language the cut has (the main one first); null and empty when it names none. */
  language: string | null;
  languages: string[];
  has_cut_file: boolean;
  /** The film's frame rate; edits and renders snap to its frames. */
  fps: number;
  total_s: number;
  items: TimelineItem[];
  scenes: TimelineScene[];
  cues: TimelineCue[];
  /** Pictures laid over the film, bottom layer first; clips that cannot be placed are in `issues`. */
  layers: TimelineLayer[];
  /** Shots left out because they have no take yet (only when the cut has no edit list). */
  missing_shots: Array<{ shot_id: string; label: string }>;
  /** Cues and layer clips that cannot be placed, and sound that cannot play as asked, and why. */
  issues: Array<{ cue_id?: string; clip_id?: string; item_id?: string; message: string }>;
  /** Takes in the cut with no review_media score (null) or one under REVIEW_PASS: the film agent's own gate, never applied by the render. */
  takes_not_passed: Array<{ item_id: string; label: string; path: string; score: number | null }>;
  mix: TimelineMix;
  /** The film's grade, as cut.json has it. */
  grade: CutGrade | null;
  /** The built-in looks a grade can name, in order. */
  looks: Array<{ id: string; label: string }>;
  /** The film's camera finish, as cut.json has it. */
  camera: CutCamera | null;
  /** The camera finishes a cut can name, in order. */
  cameras: Array<{ id: string; label: string }>;
  /** The subtitle layer, when cut.json names one that reads. */
  subtitles: TimelineSubtitles | null;
  /** Why cut.json's subtitles are not shown: a missing or unreadable file. Nothing is burned in then. */
  subtitle_issue: string | null;
}

export async function mediaLength(
  root: string,
  relative: string,
  kind: "video" | "audio",
  resolve: PathResolver = (file) => resolveProjectPath(root, file),
): Promise<number | null> {
  return cachedProbe(`length:${kind}`, await resolve(relative), async (absolute) => {
    const probe = kind === "video" ? await probeVideoAsync(absolute) : await probeAudioAsync(absolute);
    return probe.duration_s && probe.duration_s > 0 ? probe.duration_s : null;
  });
}

/**
 * The id of an edit item that has none yet: made from its place in the edit
 * list and what it shows, so the timeline can name it before cut.json has ids,
 * and the first write of the file stores the same id (`withIds` in cut-edit.ts).
 * Every item of the default cut, and of a hand-written list, has one this way.
 */
export function derivedItemId(index: number, item: object): string {
  const { id: _id, ...rest } = item as { id?: string };
  const hex = createHash("sha256")
    .update(`cut-item:${index}:${JSON.stringify(rest)}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** cut.json as written, or the default cut (every current take, no cues) when there is none. */
export function readCut(root: string): Promise<{ cut: CutFile; exists: boolean }> {
  return once(`cut:${root}`, () => readCutFile(root));
}

async function readCutFile(root: string): Promise<{ cut: CutFile; exists: boolean }> {
  const file = path.join(root, CUT_FILE);
  let text: string;
  try {
    text = readTextSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { cut: cutSchema.parse({}), exists: false };
    throw error;
  }
  const parsed = cutSchema.safeParse(parseProjectJson(text));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw Object.assign(new Error(`${CUT_FILE}: ${issue.path.join(".") || "file"} ${issue.message}`), { status: 400 });
  }
  return { cut: parsed.data, exists: true };
}

function shotSceneId(scan: ScannedProject, shotId: string): string | null {
  return scan.scenes.find((scene) => scene.shots.some((shot) => shot.data.id === shotId))?.data.id ?? null;
}

function shotLabel(scan: ScannedProject, shotId: string): { label: string; scene_id: string | null } {
  for (const [sceneIndex, scene] of scan.scenes.entries()) {
    const index = scene.shots.findIndex((shot) => shot.data.id === shotId);
    if (index >= 0) {
      const shot = scene.shots[index];
      const number = `${sceneIndex + 1}-${String(index + 1).padStart(2, "0")}`;
      return { label: shot.data.description ? `${number} ${shot.data.description}` : number, scene_id: scene.data.id };
    }
  }
  return { label: "Missing shot", scene_id: null };
}

/** Files checked at once while a cut is read. One at a time, each waits its turn on a busy server, and a long cut has hundreds. */
const FILES_AT_ONCE = 8;

/**
 * A cut as its takes play now: when a shot's current take is not as long as
 * the one the cut was placed against, everything after it moved with the
 * picture (cut-follow.ts). `lines` are the subtitle files that moved with it,
 * null when nothing did. `lengths` are the takes' lengths now. `was` gives the
 * earlier lengths; without it they are the ones kept for this very cut.
 */
export async function settleCut(
  root: string,
  cut: CutFile,
  scan: ScannedProject,
  was?: TakeLengths,
): Promise<{ cut: CutFile; lines: Map<string, Cue[]> | null; lengths: TakeLengths; fingerprint: string; kept: boolean }> {
  const srts: Array<[string, string]> = [];
  for (const relative of subtitlePaths(cut)) {
    try {
      srts.push([relative, readTextSync(await resolveProjectPath(root, relative))]);
    } catch {
      /* readSubtitles reports it */
    }
  }
  const fingerprint = cutFingerprint(
    cut,
    srts.map(([, text]) => text),
  );
  const edit = (cut.edit ??
    scan.scenes.flatMap((scene) => scene.shots.filter((shot) => currentTake(shot)).map((shot) => ({ shot: shot.data.id })))) as EditItem[];
  const skipped = new Set(cut.skip_scenes);
  const lengths: TakeLengths = {};
  const placed = await inParallel([...edit.entries()], FILES_AT_ONCE, async ([index, item]): Promise<FollowItem | null> => {
    const item_id = (item as { id?: string }).id ?? derivedItemId(index, item);
    const base = { item_id, shot_id: null, follows: null, edit: item as FollowItem["edit"] };
    if ("title" in item) return { ...base, kind: "title", path: null, length_s: item.duration_s };
    if ("image" in item) return { ...base, kind: "image", path: item.image, length_s: item.duration_s };
    let found: ReturnType<typeof findTake>;
    try {
      found = findTake(scan, item, CUT_FILE);
    } catch {
      return null;
    }
    const shot_id = found.shot.data.id;
    const probed = await mediaLength(root, found.take.path, "video").catch(() => null);
    // A take that cannot be measured now has not changed length: its fallback must move nothing.
    const follows = item.take || probed === null ? null : shot_id;
    if (follows && probed !== null) lengths[follows] = probed;
    if (skipped.has(shotSceneId(scan, shot_id) ?? "")) return null;
    return { ...base, kind: "shot", shot_id, path: found.take.path, follows, length_s: probed ?? found.shot.data.duration_s };
  });
  const items = placed.filter((item): item is FollowItem => !!item);
  const kept = await readTakeLengths(root, fingerprint);
  const before = was ?? kept;
  const same = { cut, lines: null, lengths, fingerprint, kept: !!kept };
  if (!before || !lengthsChanged(items, before)) return same;
  const seconds = new Map<string, number>();
  await inParallel([...new Set(cut.cues.map((cue) => cue.path))], FILES_AT_ONCE, async (file) => {
    seconds.set(file, (await mediaLength(root, file, "audio").catch(() => null)) ?? 0);
  });
  const languages = srtLanguages(cut);
  const files = new Map<string, { lines: Cue[]; languages: Array<string | null> }>();
  for (const [relative, text] of srts) {
    try {
      files.set(relative, { lines: parseSrt(text), languages: languages.get(relative) ?? [null] });
    } catch {
      /* A file that does not read is left as it is. */
    }
  }
  const speech = cutSpeech(scan, { items: items as unknown as TimelineItem[] });
  return {
    ...same,
    ...followTakes(cut, { items, was: before }, { files, speech, cueSeconds: (file) => seconds.get(file) ?? 0 }),
  };
}

/**
 * The cut as times. `language` is the version (the main one without it); `all`
 * keeps the cues of every version, for edits and for what the project uses.
 * `scan` is the folder already read by the caller, else it is read here.
 * `settled` is a cut being edited, whose times already stand (settleCut).
 */
export async function resolveCut(
  root: string,
  given?: { cut: CutFile; exists: boolean },
  which: { language?: string | null; all?: boolean; scan?: ScannedProject; settled?: boolean } = {},
): Promise<Timeline> {
  const scan = which.scan ?? (await scanProject(root));
  if (!scan.project) throw new Error("Invalid project folder.");
  const { cut: written, exists } = given ?? (await readCut(root));
  // Without anything laid on the picture there is nothing to keep in step with it.
  const laid = written.cues.length > 0 || layerTracks(written).some(([, clips]) => clips.length) || subtitlePaths(written).length > 0;
  const settled = laid && exists && !which.settled ? await settleCut(root, written, scan) : null;
  // The first reading of a cut keeps its takes' lengths; a folder that cannot be written only goes without.
  if (settled && !settled.kept) await keepTakeLengths(root, settled.fingerprint, settled.lengths).catch(() => undefined);
  const cut = settled?.cut ?? written;
  const languages = cutLanguages(cut);
  const language = cutLanguage(cut, which.language);
  const ownSubtitles = subtitlesOf(versionSubtitles(cut, language));
  /** Whether this timeline plays a cue: every one with `all`, else its version's and those in every language. */
  const plays = (cue: Pick<CutCue, "language">) => !!which.all || !language || !cue.language || cue.language === language;
  const shots = scan.scenes.flatMap((scene) => scene.shots);

  const missing_shots: Timeline["missing_shots"] = [];
  let edit: EditItem[];
  if (cut.edit) edit = cut.edit as EditItem[];
  else {
    edit = [];
    for (const shot of shots) {
      if (currentTake(shot)) edit.push({ shot: shot.data.id });
      else missing_shots.push({ shot_id: shot.data.id, label: shotLabel(scan, shot.data.id).label });
    }
  }

  const skipped = new Set(cut.skip_scenes);
  const sceneOf = (item: EditItem) => ("shot" in item && item.shot ? shotLabel(scan, item.shot).scene_id : null);
  const scenes: TimelineScene[] = [];
  const sceneBlock = (sceneId: string, at: number, isSkipped: boolean) => {
    const sceneIndex = scan.scenes.findIndex((scene) => scene.data.id === sceneId);
    const last = scenes[scenes.length - 1];
    if (last && last.scene_id === sceneId && last.skipped === isSkipped) return last;
    const block: TimelineScene = {
      scene_id: sceneId,
      number: sceneIndex + 1,
      name: scan.scenes[sceneIndex]?.data.name ?? "Scene",
      start_s: at,
      duration_s: 0,
      skipped: isSkipped,
      shots: 0,
    };
    scenes.push(block);
    return block;
  };

  const issues: Timeline["issues"] = [];
  const takes_not_passed: Timeline["takes_not_passed"] = [];
  const mix = timelineMix(cut.mix);
  const resolve = projectPathResolver(root);
  const level = soundLevels(resolve, scan, mix, issues);

  const items: TimelineItem[] = [];
  const itemSounds: Array<Promise<ClipSound> | null> = [];
  const itemLuts: Array<Promise<string | null>> = [];
  const lutOf = gradeLuts(root, cut.grade ?? null, issues);
  if (cut.camera?.preset && !findCamera(cut.camera.preset))
    issues.push({ message: `The film's camera finish ${cut.camera.preset} does not exist, so no item gets it.` });
  const cutoutOf = cutouts(scan);
  const mediaByPath = new Map(allMedia(scan).map((item) => [item.path, item]));
  const sameAudioTake = (take: ProjectMedia, recordedPath: string): boolean => {
    if (take.path === recordedPath) return true;
    const isFaceFixAncestor = (start: ProjectMedia | undefined, targetPath: string) => {
      let at = start;
      for (let hops = 0; at && hops < 50; hops++) {
        const sidecar = at.sidecar as { prompt_mode?: string; parent?: string } | null;
        if (sidecar?.prompt_mode !== "face_fix" || !sidecar.parent) return false;
        if (sidecar.parent === targetPath) return true;
        at = mediaByPath.get(sidecar.parent);
      }
      return false;
    };
    return isFaceFixAncestor(take, recordedPath) || isFaceFixAncestor(mediaByPath.get(recordedPath), take.path);
  };
  // Every take and cue is measured first, several at once; placing them below then waits on no file.
  const takes = new Map<EditItem, ReturnType<typeof findTake>>();
  for (const item of edit) {
    if ("title" in item || "image" in item || skipped.has(sceneOf(item) ?? "")) continue;
    try {
      takes.set(item, findTake(scan, item, CUT_FILE));
    } catch {
      /* Reported below, by its place in the edit. */
    }
  }
  const lengths = new Map<string, Promise<number | null>>();
  const lengthOf = (relative: string, kind: "video" | "audio") => {
    const key = `${kind}:${relative}`;
    let length = lengths.get(key);
    if (!length) lengths.set(key, (length = mediaLength(root, relative, kind, resolve)));
    return length;
  };
  await inParallel(
    [
      ...[...takes.values()].map(({ take }) => ({ path: take.path, kind: "video" as const })),
      ...cut.cues.filter(plays).map((cue) => ({ path: cue.path, kind: "audio" as const })),
    ],
    FILES_AT_ONCE,
    // A file that cannot be measured is dealt with where it is placed.
    ({ path: file, kind }) => lengthOf(file, kind).catch(() => null),
  );
  let clock = 0;
  for (const [editIndex, item] of edit.entries()) {
    const sceneId = sceneOf(item);
    if (sceneId && skipped.has(sceneId)) {
      sceneBlock(sceneId, frameAt(clock) / FILM_FPS, true).shots++;
      continue;
    }
    const index = items.length;
    const dissolve = index ? Math.max(0, item.dissolve_s ?? 0) : 0;
    const item_id = (item as { id?: string }).id ?? derivedItemId(editIndex, item);
    let sound: Promise<ClipSound> | null = null;
    let entry: Omit<TimelineItem, "start_s" | "dissolve_s" | "index" | "edit" | "item_id" | "sound" | "lut" | "camera" | "cutout">;
    if ("title" in item)
      entry = { kind: "title", label: item.title, shot_id: null, scene_id: null, path: null, duration_s: item.duration_s, source_s: null };
    else if ("image" in item)
      entry = {
        kind: "image",
        label: path.posix.basename(item.image),
        shot_id: null,
        scene_id: null,
        path: item.image,
        duration_s: item.duration_s,
        source_s: null,
      };
    else {
      let found: ReturnType<typeof findTake>;
      try {
        found = takes.get(item) ?? findTake(scan, item, `${CUT_FILE}: edit item ${index + 1}`);
      } catch (error) {
        throw Object.assign(error as Error, { status: 400 });
      }
      const { shot, take } = found;
      // A take that cannot be probed keeps the shot's planned length rather than breaking the whole cut.
      const length = (await lengthOf(take.path, "video").catch(() => null)) ?? shot.data.duration_s;
      const start = item.in_s ?? 0;
      const end = Math.min(item.out_s ?? length, length);
      const { label, scene_id } = shotLabel(scan, shot.data.id);
      // A retimed item plays its span at its speed, then holds for freeze_s.
      entry = {
        kind: "shot",
        label,
        shot_id: shot.data.id,
        scene_id,
        path: take.path,
        duration_s: Math.max(0, end - start) / (item.speed ?? 1) + (item.freeze_s ?? 0),
        source_s: length,
      };
      // A matched grade or a mute was decided on one take; a retake that became current leaves it to be decided again.
      if (item.grade?.match && item.grade.matched_on && item.grade.matched_on !== take.path)
        issues.push({
          item_id,
          message: `${label}: its matched grade was measured on ${item.grade.matched_on}, but it now plays ${take.path}. Run match_clips for its scene again.`,
        });
      // Subtitles timed on one take run late or early over a retake; a muted item's take is not heard, so no line is timed on it.
      // A face_fix copies its parent's audio untouched, so mutes and subtitle timings stay valid across a face_fix chain.
      const timedOn = ownSubtitles?.timed_on[item_id];
      if (timedOn && !sameAudioTake(take, timedOn) && !item.mute)
        issues.push({
          item_id,
          message: `${label}: the cut's subtitles were timed on ${timedOn}, but it now plays ${take.path}. Transcribe the new take and run retime_subtitles, or write the subtitles again with export_srt({cut: true, use_in_cut: true}).`,
        });
      if (item.mute && item.muted_on && !sameAudioTake(take, item.muted_on))
        issues.push({
          item_id,
          message: `${label}: it was muted while it played ${item.muted_on}, but it now plays ${take.path}. Listen to the new take, then keep the mute or clear it with update_item.`,
        });
      // The agent's review gates its own process, not the cut: a take not passed is named, never left out.
      const review = take.sidecar?.review;
      if (!review || !reviewPassed(review.score)) takes_not_passed.push({ item_id, label, path: take.path, score: review?.score ?? null });
      // A take with a spoken line is dialogue; any other take's sound is effects and atmosphere.
      sound = level({
        path: take.path,
        voice: item.voice,
        bus: shot.data.dialogue?.length ? "dialogue" : "effects",
        from_s: start,
        duration_s: entry.duration_s,
        gain_db: item.gain_db,
        issue: { item_id },
      });
    }
    clock -= dissolve;
    // An item is reported on the film frames the render cuts it to (itemFrame, the render's own rounding of its place on the clock), so a layer
    // clip, cue or edit placed at its start_s or end lands on its frames, and ripples move things by whole frames.
    const [first, last] = [frameAt(clock), frameAt(clock + entry.duration_s)];
    const ownCamera = "title" in item ? undefined : (item as { camera?: CutCamera }).camera;
    if (ownCamera?.preset && !findCamera(ownCamera.preset))
      issues.push({ item_id, message: `${entry.label}: its camera finish ${ownCamera.preset} does not exist, so it gets none.` });
    const camera = entry.kind === "title" ? null : resolveCamera(cut.camera, ownCamera);
    items.push({
      ...entry,
      duration_s: (last - first) / FILM_FPS,
      sound: null,
      lut: null,
      camera,
      cutout: entry.kind === "shot" && entry.path ? (cutoutOf.get(entry.path) ?? null) : null,
      index,
      item_id,
      start_s: first / FILM_FPS,
      dissolve_s: dissolve,
      edit: index ? item : { ...item, dissolve_s: undefined },
    });
    itemSounds.push(sound);
    itemLuts.push(entry.kind === "title" ? Promise.resolve(null) : lutOf((item as { grade?: CutGrade }).grade ?? null, item_id));
    if (entry.scene_id) {
      const block = sceneBlock(entry.scene_id, first / FILM_FPS, false);
      block.shots++;
      block.duration_s = (last - frameAt(block.start_s)) / FILM_FPS;
    }
    clock += entry.duration_s;
  }
  const total_s = frameAt(clock) / FILM_FPS;

  const placedCues: Array<Omit<TimelineCue, "sound" | "mix">> = [];
  const cueSounds: Array<Promise<ClipSound>> = [];
  const music = cut.cues.filter((cue) => cue.kind === "music" && plays(cue)).sort((x, y) => x.start_s - y.start_s);
  for (const cue of cut.cues) {
    if (cue.language && languages.length && !languages.includes(cue.language))
      issues.push({
        cue_id: cue.id,
        message: `Its language is ${cue.language}, which the cut does not have (${languages.join(", ")}), so no version plays it.`,
      });
    if (!plays(cue)) continue;
    if (cue.start_s >= total_s) {
      issues.push({ cue_id: cue.id, message: `It starts at ${cue.start_s} s, after the film ends at ${total_s.toFixed(1)} s.` });
      continue;
    }
    let file_duration_s: number | null;
    try {
      file_duration_s = await lengthOf(cue.path, "audio");
    } catch {
      issues.push({ cue_id: cue.id, message: `${cue.path} is not an audio file in this project.` });
      continue;
    }
    // A music cue gives way to the next one, overlapping by the next one's fade-in so they cross.
    const next = cue.kind === "music" ? music.find((other) => other.start_s > cue.start_s && heardTogether(cue, other)) : undefined;
    const until = next ? next.start_s + cueFades(next).fade_in_s : total_s;
    const play_s = Math.min(
      (file_duration_s ?? 0) - (cue.in_s ?? 0),
      until - cue.start_s,
      total_s - cue.start_s,
      cue.duration_s ?? Infinity,
    );
    if (!(play_s > 0)) {
      issues.push({
        cue_id: cue.id,
        message:
          cue.in_s && file_duration_s !== null && cue.in_s >= file_duration_s
            ? `in_s ${cue.in_s} s is past the end of its ${file_duration_s.toFixed(1)} s file.`
            : "It would play for no time.",
      });
      continue;
    }
    placedCues.push({ ...cue, play_s, file_duration_s });
    cueSounds.push(
      level({
        path: cue.path,
        voice: cue.voice,
        bus: CUE_RULES[cue.kind].bus,
        from_s: cue.in_s ?? 0,
        duration_s: play_s,
        gain_db: cue.gain_db,
        issue: { cue_id: cue.id },
      }),
    );
  }
  // Every clip is measured at once; each measurement is cached by file version and range.
  const [measuredItems, measuredCues, luts] = await Promise.all([Promise.all(itemSounds), Promise.all(cueSounds), Promise.all(itemLuts)]);
  for (const [index, sound] of measuredItems.entries()) items[index].sound = sound;
  for (const [index, lut] of luts.entries()) items[index].lut = lut;
  const cues: TimelineCue[] = placedCues.map((cue, index) => ({
    ...cue,
    sound: measuredCues[index],
    mix: { gain_db: measuredCues[index].gain_db, ...cueFades(cue) },
  }));

  const layers: TimelineLayer[] = [];
  for (const [track, given] of layerTracks(cut)) {
    const clips: TimelineLayerClip[] = [];
    const placements = await inParallel(given, FILES_AT_ONCE, (clip) => placeLayerClip(root, clip, total_s, resolve));
    for (const [index, clip] of given.entries()) {
      const placed = placements[index];
      if ("message" in placed) issues.push({ clip_id: clip.id, message: placed.message });
      else clips.push({ ...clip, track, ...placed });
    }
    layers.push({ id: track, name: TRACK_NAMES[track], clips });
  }

  const { subtitles, subtitle_issue } = which.all
    ? { subtitles: null, subtitle_issue: null }
    : await readSubtitles(root, ownSubtitles, { items, cues, total_s }, scan, settled?.lines);
  return {
    language,
    languages,
    has_cut_file: exists,
    fps: FILM_FPS,
    total_s,
    items,
    scenes,
    cues,
    layers,
    mix,
    grade: cut.grade ?? null,
    looks: lookList(),
    camera: cut.camera ?? null,
    cameras: cameraList(),
    missing_shots: missing_shots.filter((shot) => !skipped.has(shotSceneId(scan, shot.shot_id) ?? "")),
    issues,
    takes_not_passed,
    subtitles,
    subtitle_issue,
  };
}

/**
 * Each picture item's LUT: the film's grade, then its own, compiled once and
 * cached by what went into it. A .cube look that cannot be read is reported
 * and that grade applies without it; a built-in look that no longer exists
 * applies as none.
 */
function gradeLuts(root: string, film: CutGrade | null, issues: Timeline["issues"]) {
  const readLook = async (relative: string) => readFile(await resolveProjectPath(root, relative), "utf8");
  const withoutBadLook = async (grade: CutGrade | null, item_id?: string): Promise<CutGrade | null> => {
    // A look no longer built in applies as no look; the panel shows None and choosing again replaces it.
    if (grade?.look && !findLook(grade.look)) grade = { ...grade, look: null };
    if (!grade?.lut) return grade;
    try {
      parseCube(await readLook(grade.lut));
      return grade;
    } catch (error) {
      issues.push({ ...(item_id ? { item_id } : {}), message: `The grade's look ${grade.lut} is not used: ${(error as Error).message}` });
      return { ...grade, lut: null };
    }
  };
  const filmGrade = withoutBadLook(film);
  return async (own: CutGrade | null, item_id: string): Promise<string | null> => {
    const grades = [await filmGrade, await withoutBadLook(own, item_id)];
    if (grades.every((grade) => isIdentity(grade))) return null;
    return (await gradeLut(grades, readLook))?.hash ?? null;
  };
}

function timelineMix(given: CutMix | undefined): TimelineMix {
  const lufs = given?.lufs ?? DELIVERY_TARGETS[DEFAULT_DELIVERY].lufs;
  return {
    lufs,
    profile: deliveryProfile(lufs),
    lufs_range: { ...LUFS_RANGE },
    true_peak_dbtp: TRUE_PEAK_CEILING_DBTP,
    buses: Object.fromEntries(BUSES.map((bus) => [bus, given?.buses?.[bus] ?? 0])) as Record<Bus, number>,
    profiles: (Object.keys(DELIVERY_TARGETS) as DeliveryTarget[]).map((name) => ({
      name,
      label: DELIVERY_TARGETS[name].label,
      lufs: DELIVERY_TARGETS[name].lufs,
    })),
    bus_targets: { ...BUS_TARGETS_LUFS },
  };
}

/**
 * The newest `clean` version of each project file, by its sidecar's `parent`.
 * A clip set to `voice: "clean"` plays it; the source file never changes.
 */
export function cleanVersions(scan: ScannedProject): Map<string, string> {
  return newestByParent(scan, (sidecar) => sidecar.role === "clean");
}

/** The newest effects version (a source less its clean voice, from enhance_voice) of each project file, by its sidecar's `parent`. */
export function effectsVersions(scan: ScannedProject): Map<string, string> {
  return newestByParent(scan, (sidecar) => sidecar.role === "effects");
}

/** The newest cutout (remove_background) of each project video, by its sidecar's `parent`. */
export function cutouts(scan: ScannedProject): Map<string, string> {
  return newestByParent(scan, (sidecar, media) => media.kind === "video" && sidecar.prompt_mode === "remove_bg");
}

/** The newest file made from each source, of the kind `test` picks, by its sidecar's `parent`. */
function newestByParent(
  scan: ScannedProject,
  test: (sidecar: Record<string, unknown>, media: { kind: string }) => boolean,
): Map<string, string> {
  const newest = new Map<string, { path: string; at: number }>();
  for (const media of allMedia(scan)) {
    const sidecar = media.sidecar as { role?: string; parent?: string | null; created_at?: string; prompt_mode?: string } | null;
    if (!sidecar?.parent || !test(sidecar as Record<string, unknown>, media)) continue;
    const at = sidecar.created_at ? Date.parse(sidecar.created_at) : media.modifiedMs;
    const known = newest.get(sidecar.parent);
    if (!known || at > known.at) newest.set(sidecar.parent, { path: media.path, at });
  }
  return new Map([...newest].map(([parent, entry]) => [parent, entry.path]));
}

/**
 * Measures one clip's sound and works out its gain. A clip asking for its
 * clean or effects version that has none plays the source, and the issue
 * names the op that makes one.
 */
function soundLevels(resolve: PathResolver, scan: ScannedProject, mix: TimelineMix, issues: Timeline["issues"]) {
  const clean = cleanVersions(scan);
  const effects = effectsVersions(scan);
  return async (clip: {
    path: string;
    voice?: "original" | "clean" | "effects";
    bus: Bus;
    from_s: number;
    duration_s: number;
    gain_db?: number;
    issue: { item_id?: string; cue_id?: string };
  }): Promise<ClipSound> => {
    let played = clip.path;
    if (clip.voice === "clean" || clip.voice === "effects") {
      const version = (clip.voice === "clean" ? clean : effects).get(clip.path);
      if (version) played = version;
      else
        issues.push({
          ...clip.issue,
          message: `voice is "${clip.voice}", but ${clip.path} has no ${clip.voice} version yet, so the original plays. Make one with enhance_voice({media: "${clip.path}"}).`,
        });
    }
    let measured: number | null = null;
    if (clip.duration_s > 0) {
      // A take with no sound has nothing to measure, so it is not levelled.
      try {
        measured = (await measureLoudness(await resolve(played), { from_s: clip.from_s, duration_s: clip.duration_s })).integrated_lufs;
      } catch {
        measured = null;
      }
    }
    const level_db = levelGain(clip.bus, measured);
    // A quiet voice levelling could not lift all the way: what its own gain_db has not yet made up.
    const short =
      measured !== null && LEVEL_MAX_BOOST_DB[clip.bus] > 0 && level_db >= LEVEL_MAX_BOOST_DB[clip.bus]
        ? Math.round((BUS_TARGETS_LUFS[clip.bus] - measured - level_db - (clip.gain_db ?? 0)) * 10) / 10
        : 0;
    return {
      bus: clip.bus,
      path: played,
      clean_path: clean.get(clip.path) ?? null,
      effects_path: effects.get(clip.path) ?? null,
      measured_lufs: measured,
      level_db,
      gain_db: Math.round((level_db + (clip.gain_db ?? 0) + mix.buses[clip.bus]) * 10) / 10,
      short_by_db: short > 0 ? short : null,
    };
  };
}

const LAYER_IMAGE = /\.(png|jpe?g|webp)$/i;

/**
 * Where a layer clip plays, or why it cannot: an image plays its `duration_s`;
 * a video from `in_s` for `duration_s`, else to the end of its file; neither
 * past the film's end.
 */
/*
  A layer file's probe, cached by its version: checking a track for overlaps
  and resolving the cut both place every clip on it, and one ffprobe per clip
  made each layer edit of a long cut take seconds. A file that did not probe
  may be half written: it is probed again next time.
*/
function layerProbe(absolute: string): Promise<VideoProbe> {
  return cachedProbe("video", absolute, probeVideoAsync, (probe) => !!probe.duration_s);
}

export async function placeLayerClip(
  root: string,
  clip: CutLayerClip,
  total: number,
  resolve: PathResolver = (file) => resolveProjectPath(root, file),
): Promise<{ kind: "video" | "image"; play_s: number; file_duration_s: number | null; has_alpha: boolean } | { message: string }> {
  if (clip.start_s >= total) return { message: `It starts at ${clip.start_s} s, after the film ends at ${total.toFixed(1)} s.` };
  let absolute: string;
  try {
    absolute = await resolve(clip.path);
    await stat(absolute);
  } catch {
    return { message: `${clip.path} is not a file in this project.` };
  }
  if (LAYER_IMAGE.test(clip.path)) {
    if (!clip.duration_s) return { message: `${clip.path} is an image, so it needs duration_s.` };
    return {
      kind: "image",
      play_s: Math.min(clip.duration_s, total - clip.start_s),
      file_duration_s: null,
      has_alpha: /\.(png|webp)$/i.test(clip.path),
    };
  }
  const probe = await layerProbe(absolute);
  if (!probe.duration_s || !probe.width) return { message: `${clip.path} is not a video or image in this project.` };
  const from = clip.in_s ?? 0;
  if (from >= probe.duration_s) return { message: `in_s ${from} s is past the end of its ${probe.duration_s.toFixed(1)} s file.` };
  const play_s = Math.min(clip.duration_s ?? probe.duration_s - from, probe.duration_s - from, total - clip.start_s);
  return { kind: "video", play_s, file_duration_s: probe.duration_s, has_alpha: probe.has_alpha };
}

/** Read an .srt in the project as cues; an error names the file and what is wrong. */
export async function readSrt(root: string, relative: string): Promise<Cue[]> {
  let text: string;
  try {
    text = readTextSync(await resolveProjectPath(root, relative));
  } catch {
    throw Object.assign(new Error(`${relative} is not a file in this project.`), { status: 400 });
  }
  let lines: Cue[];
  try {
    lines = parseSrt(text);
  } catch (error) {
    throw Object.assign(new Error(`${relative}: ${(error as Error).message}`), { status: 400 });
  }
  if (!lines.length) throw Object.assign(new Error(`${relative} has no subtitles in it.`), { status: 400 });
  return lines;
}

/** The frame a cut renders at: the project's aspect and the export target (default preview, 720p). */
export const filmFrame = (scan: ScannedProject, target: ExportTarget = "preview") =>
  resolveExportDimensions(scan.project!.aspect_ratio, target);

/** How far from its measured words a line may start. */
const SUBTITLE_DRIFT_S = 0.6;

const editOf = (item: TimelineItem) => item.edit as { in_s?: number; speed?: number; freeze_s?: number; mute?: boolean };
const inOf = (item: TimelineItem) => editOf(item).in_s ?? 0;
const speedOf = (item: TimelineItem) => editOf(item).speed ?? 1;
const freezeOf = (item: TimelineItem) => editOf(item).freeze_s ?? 0;

/** The words of each file a cue may play: a speech's own prompt, or the dialogue of the shot whose take it is. */
function fileWords(scan: ScannedProject): Map<string, string> {
  const words = new Map<string, string>();
  for (const shot of scan.scenes.flatMap((scene) => scene.shots)) {
    const text = (shot.data.dialogue ?? [])
      .map((line) => line.text.trim())
      .filter(Boolean)
      .join(" ");
    if (text) for (const take of shot.media) if (take.kind === "video") words.set(take.path, text);
  }
  for (const { path: relative, sidecar } of allMedia(scan)) {
    const text = writtenWords(sidecar);
    if (text) words.set(relative, text);
  }
  return words;
}

/** What is said in the cut: by each shot item whose own sound plays, and by a cue. */
export function cutSpeech(scan: ScannedProject, timeline: Pick<Timeline, "items">): Speech {
  const files = fileWords(scan);
  const items = new Map<string, string>();
  for (const item of spokenItems(timeline, scan)) {
    const text = item.path && !editOf(item).mute ? files.get(item.path) : undefined;
    if (text && item.item_id) items.set(item.item_id, text);
  }
  return { items, cue: (cue: SpokenCue) => cue.text ?? files.get(cue.path) };
}

/** Everything said in one version of the cut, unit by unit on the film's clock: measured where the file it plays was transcribed. */
export async function cutSpokenUnits(
  root: string,
  scan: ScannedProject,
  timeline: Pick<Timeline, "items" | "cues">,
): Promise<SpokenUnit[]> {
  const speech = cutSpeech(scan, timeline);
  const media = new Map(allMedia(scan).map((entry) => [entry.path, entry]));
  const shots = scan.scenes.flatMap((scene) => scene.shots);
  const units: SpokenUnit[] = [];
  const add = (said: SpokenUnit[], from: number, to: number) => {
    for (const unit of said)
      if (unit.to > from && unit.from < to) units.push({ ...unit, from: Math.max(from, unit.from), to: Math.min(to, unit.to) });
  };
  for (const item of timeline.items) {
    const text = item.item_id && speech.items.get(item.item_id);
    const shot = shots.find((entry) => entry.data.id === item.shot_id);
    if (!text || !item.path || !shot) continue;
    const film = (file: number) => item.start_s + (file - inOf(item)) / speedOf(item);
    const heard = heardIn(media.get(item.path));
    const lines = heard.length
      ? [{ text, start: heard[0].start_s, end: heard[heard.length - 1].end_s }]
      : await shotCues(root, shot, item.source_s ?? shot.data.duration_s, media.get(item.path));
    for (const line of lines) {
      add(
        spokenUnits(line.text, { start: film(line.start), end: film(line.end) }, heardOnFilm(heard, film), item.item_id!),
        item.start_s,
        item.start_s + item.duration_s - freezeOf(item),
      );
    }
  }
  for (const cue of timeline.cues) {
    const text = isSpoken(cue) && speech.cue(cue);
    if (!text) continue;
    const head = cue.start_s - (cue.in_s ?? 0);
    const ends = cue.start_s + cue.play_s;
    const heard = heardOnFilm(heardIn(media.get(cue.path)), (file) => head + file);
    // A cue's own text is what it plays; a file's spans the whole recording.
    add(
      cue.text
        ? spokenUnits(
            text,
            { start: cue.start_s, end: ends },
            heard.filter((segment) => segment.end > cue.start_s && segment.start < ends),
            cue.id,
          )
        : spokenUnits(text, { start: head, end: head + (cue.file_duration_s ?? cue.play_s) }, heard, cue.id),
      cue.start_s,
      ends,
    );
  }
  return units;
}

/** Whether speech whose written words are not known plays under a line: a cue without text, or a take heard to speak whose shot has no dialogue. */
function unknownSpeech(scan: ScannedProject, film: Pick<Timeline, "items" | "cues">): (line: Cue) => boolean {
  const speech = cutSpeech(scan, film);
  const media = new Map(allMedia(scan).map((entry) => [entry.path, entry]));
  const spans = [
    ...film.cues.filter((cue) => isSpoken(cue) && !speech.cue(cue)).map((cue) => [cue.start_s, cue.start_s + cue.play_s]),
    ...film.items
      .filter(
        (item) =>
          item.kind === "shot" &&
          item.path &&
          !editOf(item).mute &&
          !speech.items.has(item.item_id ?? "") &&
          heardIn(media.get(item.path)).length,
      )
      .map((item) => [item.start_s, item.start_s + item.duration_s]),
  ];
  return (line) => spans.some(([from, to]) => line.start < to && line.end > from);
}

/** The transcript kept in a file's sidecar, as its segments with speech. */
export function heardIn(entry: { sidecar: unknown } | undefined) {
  return heardSegments((entry?.sidecar as { transcript?: Transcript } | null | undefined)?.transcript);
}

/** Heard segments on the film's clock (`at` maps the file's clock to it), their words with them. */
export function heardOnFilm(segments: TranscriptSegment[], at: (file: number) => number): Heard[] {
  return segments.map((segment) => ({
    start: at(segment.start_s),
    end: at(segment.end_s),
    text: segment.text,
    ...(segment.words?.length
      ? { words: segment.words.map((word) => ({ start: at(word.start_s), end: at(word.end_s), text: word.word })) }
      : {}),
  }));
}

/** A hard cut on the film: where the picture changes, the item that ends there and the item that starts. */
export interface PictureCut {
  at_s: number;
  before: TimelineItem;
  after: TimelineItem;
}

/** Where the picture changes, in film order: a split that plays straight on, or a dissolve, is not a cut. */
export function pictureCuts(items: TimelineItem[]): PictureCut[] {
  return items.slice(1).flatMap((item, index) => {
    const before = items[index];
    const playsOn =
      item.path !== null &&
      item.path === before.path &&
      Math.abs(inOf(before) + (before.duration_s - freezeOf(before)) * speedOf(before) - inOf(item)) < 1e-3;
    return !item.dissolve_s && !playsOn ? [{ at_s: item.start_s, before, after: item }] : [];
  });
}

async function readSubtitles(
  root: string,
  given: ReturnType<typeof subtitlesOf>,
  film: Pick<Timeline, "items" | "cues" | "total_s">,
  scan: ScannedProject,
  moved?: Map<string, Cue[]> | null,
): Promise<{ subtitles: TimelineSubtitles | null; subtitle_issue: string | null }> {
  if (!given) return { subtitles: null, subtitle_issue: null };
  const fits = lineFits(filmFrame(scan), given.style.size);
  const total = film.total_s;
  try {
    const all = (moved?.get(given.path) ?? (await readSrt(root, given.path))).map((cue, index) => ({ ...cue, index }));
    const lines = all.filter((cue) => cue.start < total).map((cue) => ({ ...cue, end: Math.min(cue.end, total) }));
    const issues: TimelineSubtitles["issues"] = [];
    const at = (seconds: number) => `${seconds.toFixed(2)} s`;
    const cuts = pictureCuts(film.items).map((cut) => cut.at_s);
    // Speech that cannot be read (a take that will not probe) leaves only this check out.
    const said = whenSaid(all, await cutSpokenUnits(root, scan, film).catch(() => []));
    const unknown = unknownSpeech(scan, film);
    for (const [position, cue] of all.entries()) {
      const seconds = cue.end - cue.start;
      const rate = lineWidth(cue.text.replace(/\s+/g, " ")) / seconds;
      // Latin script is counted in characters, twice the width units it measures (a letter or space is half a Chinese character).
      const wideText = hasWideText(cue.text);
      const reads = wideText
        ? `${rate.toFixed(1)} Chinese characters a second (a Latin letter is half of one); ${FASTEST_READ}`
        : `${(rate * 2).toFixed(1)} characters a second; ${FASTEST_READ * 2}`;
      if (rate > FASTEST_READ + 0.05)
        issues.push({
          index: cue.index,
          message: `Line ${cue.index + 1} is ${reads} is about as fast as subtitles read. Shorten it, or give it more time.`,
        });
      if (seconds < SHORTEST_SUBTITLE_S - 1e-3)
        issues.push({
          index: cue.index,
          message: `Line ${cue.index + 1} is up for ${seconds.toFixed(2)} s, under ${SHORTEST_SUBTITLE_S.toFixed(2)} s: merge it, or let it run longer.`,
        });
      if (seconds > LONGEST_SUBTITLE_S + 1e-3)
        issues.push({
          index: cue.index,
          message: `Line ${cue.index + 1} is up for ${seconds.toFixed(2)} s, over ${LONGEST_SUBTITLE_S} s: split it, or end it sooner.`,
        });
      // A line that ends or starts within a frame of the cut changes with it.
      const flash = cuts.find(
        (cut) =>
          cue.start < cut - 1 / FILM_FPS - 1e-3 &&
          cue.end > cut + 1 / FILM_FPS + 1e-3 &&
          Math.min(cut - cue.start, cue.end - cut) < CUT_OVERHANG_S,
      );
      if (flash !== undefined)
        issues.push({
          index: cue.index,
          message: `Line ${cue.index + 1} ${cue.end - flash < CUT_OVERHANG_S ? `runs ${(cue.end - flash).toFixed(2)} s past the cut at ${at(flash)}` : `starts ${(flash - cue.start).toFixed(2)} s before the cut at ${at(flash)}`}, which flashes: move it to the cut.`,
        });
      if (said && lineUnits(cue.text).length) {
        const spoken = said.find((line) => line.index === position);
        if (!spoken && !unknown(cue))
          issues.push({
            index: cue.index,
            message: `Nothing the cut is known to say is line ${cue.index + 1} ("${cue.text.replace(/\n/g, " ")}"): what it was written for is gone, muted or says other words.`,
          });
        else if (
          spoken &&
          (spoken.measured ? Math.abs(spoken.from - cue.start) > SUBTITLE_DRIFT_S : cue.end <= spoken.from || cue.start >= spoken.to)
        ) {
          issues.push({
            index: cue.index,
            message: `Line ${cue.index + 1} starts at ${at(cue.start)}, but its words are ${spoken.measured ? "heard" : "placed"} at ${at(spoken.from)}. retime_subtitles times the lines from what is said.`,
          });
        }
      }
      const next = all[position + 1];
      if (next && cue.end > next.start + 1e-3)
        issues.push({
          index: cue.index,
          message: `Line ${cue.index + 1} runs to ${at(cue.end)}, past the start of line ${next.index + 1} at ${at(next.start)}.`,
        });
      if (cue.start >= total)
        issues.push({
          index: cue.index,
          message: `Line ${cue.index + 1} starts at ${at(cue.start)}, after the film ends at ${at(total)}.`,
        });
      const longest = Math.max(...cue.text.split("\n").map((text) => [...text].length));
      if (given.style.max_chars && longest > given.style.max_chars)
        issues.push({
          index: cue.index,
          message: `Line ${cue.index + 1} has ${longest} characters on a line; the style allows ${given.style.max_chars}.`,
        });
      const wide = cue.text.split("\n").find((text) => lineWidth(text.trim()) > fits);
      if (given.burn && wide)
        issues.push({
          index: cue.index,
          message: `Line ${cue.index + 1} is wider than the picture at this size ("${wide.trim()}"; about ${wideText ? `${fits} Chinese characters` : `${fits * 2} letters`} fit), so the renderer will wrap it wherever it likes. Put a line break in it with update_subtitle_line, split it, or lower the size.`,
        });
    }
    return {
      subtitles: {
        path: given.path,
        lines,
        past_end: all.length - lines.length,
        style: given.style,
        burn: given.burn,
        soft: given.soft,
        line_fits: fits,
        issues,
      },
      subtitle_issue: null,
    };
  } catch (error) {
    return { subtitles: null, subtitle_issue: (error as Error).message };
  }
}

/**
 * Render the cut into exports/: the picture as resolved, each placed cue mixed
 * at its film time. Cues with an issue are left out and reported, never moved.
 */
export async function assembleCut(
  root: string,
  upscale?: EditOptions["upscale"],
  which: CutVersions = {},
  scenes?: string[],
  frame?: { width: number; height: number },
) {
  const { timeline, result, scene_renders } = await renderCut(root, false, upscale, which, scenes, frame);
  if (!result.sidecar_path) throw new Error("The cut did not assemble.");
  return {
    ...result,
    path: result.path,
    sidecar_path: result.sidecar_path,
    missing_shots: timeline.missing_shots,
    cue_issues: timeline.issues,
    scene_renders,
  };
}

/**
 * The same cut as `assembleCut`, as a zip for another editor
 * (`exports/assembly[-NN].zip`): the silent picture, a WAV stem for the takes'
 * sound and each kind of cue, the dialogue as SRT, and a README. With
 * `upscale`, the picture is upscaled as `assembleCut` upscales it. One version.
 */
export async function exportCutStems(
  root: string,
  upscale?: EditOptions["upscale"],
  which: CutVersions = {},
  frame?: { width: number; height: number },
) {
  const { timeline, result } = await renderCut(root, true, upscale, { language: which.language }, undefined, frame);
  return { ...result, path: result.path, missing_shots: timeline.missing_shots, cue_issues: timeline.issues };
}

/**
 * Which versions an export holds: one `language` (the main one without it), or
 * every one: `separate` as a file each, `tracks` as one file with a sound and a
 * subtitle track each. The picture is rendered once either way.
 */
export interface CutVersions {
  language?: string;
  versions?: "separate" | "tracks";
}

/** The languages an export renders, checked; [null] when the cut names none. */
export function exportLanguages(cut: Pick<CutFile, "language" | "versions">, which: CutVersions): Array<string | null> {
  if (!which.versions) return [cutLanguage(cut, which.language)];
  if (which.language) throw Object.assign(new Error("Choose one language, or versions for all of them, not both."), { status: 400 });
  const languages = cutLanguages(cut);
  if (languages.length < 2)
    throw Object.assign(new Error("The cut has one version, so there are no others to export. Add languages with set_languages."), {
      status: 400,
    });
  return languages;
}

/**
 * The cut in stretches that render on their own: each scene's run of items
 * (a title or still belongs to the scene before it, or after it at the
 * start), joined to the next where the picture does not cut cleanly between
 * them: a dissolve, a take playing straight on, or a layer clip over the
 * join. Music may run across a join: the film mixes its sound as one.
 */
export interface SceneChunk {
  first: number;
  last: number;
  scenes: string[];
  from_s: number;
  to_s: number;
}

export function sceneChunks(timeline: Pick<Timeline, "items" | "layers">): SceneChunk[] {
  const { items } = timeline;
  if (!items.length) return [];
  const owner: Array<string | null> = items.map((item) => item.scene_id);
  for (let index = 1; index < owner.length; index++) owner[index] ??= owner[index - 1];
  for (let index = owner.length - 2; index >= 0; index--) owner[index] ??= owner[index + 1];
  const clean = new Set(pictureCuts(items).map((cut) => cut.after.index));
  const clips = timeline.layers.flatMap((layer) => layer.clips);
  const joined = (index: number) => {
    const at = items[index].start_s;
    return !clean.has(items[index].index) || clips.some((clip) => clip.start_s < at - 1e-3 && clip.start_s + clip.play_s > at + 1e-3);
  };
  const chunks: Array<{ first: number; last: number; scenes: string[] }> = [];
  for (const [index] of items.entries()) {
    const scene = owner[index] ?? "film";
    const last = chunks[chunks.length - 1];
    if (last && (owner[index - 1] === owner[index] || joined(index))) {
      last.last = index;
      if (!last.scenes.includes(scene)) last.scenes.push(scene);
    } else chunks.push({ first: index, last: index, scenes: [scene] });
  }
  return chunks.map((chunk) => ({
    ...chunk,
    from_s: items[chunk.first].start_s,
    to_s: items[chunk.last].start_s + items[chunk.last].duration_s,
  }));
}

/** A scene render's file name part: its scene's folder, or the first and last scenes' folders. */
function windowName(scan: ScannedProject, scenes: string[]): string {
  const folder = (id: string) => path.posix.basename(scan.scenes.find((scene) => scene.data.id === id)?.path ?? id);
  return scenes.length === 1 ? folder(scenes[0]) : `${folder(scenes[0])}-to-${folder(scenes[scenes.length - 1])}`;
}

/** The stretch a scene render of `wanted` scenes covers: every chunk from the first holding one of them to the last, so scenes between come too. */
export function sceneWindow(timeline: Timeline, wanted: string[]): SceneChunk {
  const chunks = sceneChunks(timeline);
  for (const id of wanted)
    if (!chunks.some((chunk) => chunk.scenes.includes(id))) {
      const block = timeline.scenes.find((entry) => entry.scene_id === id);
      throw Object.assign(
        new Error(
          block?.skipped
            ? `Scene ${id} is skipped in the cut (skip_scenes): nothing of it plays.`
            : `No scene ${id} plays in the cut. Pass the \`id\` from its scene.json, as get_cut lists scenes.`,
        ),
        { status: 400 },
      );
    }
  const held = chunks.filter((chunk) => chunk.scenes.some((id) => wanted.includes(id)));
  const [first, last] = [held[0], held[held.length - 1]];
  const covered = chunks.filter((chunk) => chunk.first >= first.first && chunk.last <= last.last);
  return {
    first: first.first,
    last: last.last,
    scenes: [...new Set(covered.flatMap((chunk) => chunk.scenes))],
    from_s: first.from_s,
    to_s: last.to_s,
  };
}

/** A scene render already in exports/scenes/: its stretch by its first and last item, and its keys. */
type SceneRenderSettings = {
  key: string;
  scenes: string[];
  first_item_id: string | null;
  last_item_id: string | null;
  picture_key: string;
  whole_key: string;
};
export const sceneRenderOf = (media: ProjectMedia) =>
  media.sidecar?.role === "export" && media.kind === "video"
    ? ((media.sidecar.settings as { scene_render?: SceneRenderSettings } | undefined)?.scene_render ?? null)
    : null;
const languageOf = (media: ProjectMedia) => (media.sidecar?.settings as { language?: string } | undefined)?.language ?? null;

/** Where a scene render's stretch lies in the cut as it is now, by its first and last item; null when either is gone. */
export function renderWindow(timeline: Timeline, render: Pick<SceneRenderSettings, "first_item_id" | "last_item_id">) {
  const first = timeline.items.findIndex((item) => item.item_id === render.first_item_id);
  const last = timeline.items.findIndex((item) => item.item_id === render.last_item_id);
  return first >= 0 && last >= first
    ? { first, last, from_s: timeline.items[first].start_s, to_s: timeline.items[last].start_s + timeline.items[last].duration_s }
    : null;
}

/**
 * The scene renders in exports/scenes/ for this version of the cut, each with
 * where it lies in the cut now and whether it is `current` (its whole key
 * matches: what a review sees is what the cut plays) and `joinable` (its
 * picture key matches and its take sound is kept: a film can join it).
 */
export async function sceneRenders(root: string, timeline: Timeline, language: string | null = timeline.language) {
  const scan = await scanProject(root);
  const found = scan.exports.flatMap((media) => {
    const render = sceneRenderOf(media);
    if (!render || languageOf(media) !== language) return [];
    const window = renderWindow(timeline, render);
    return [{ media, render, window }];
  });
  const placed = found.filter((entry) => entry.window);
  const keys = placed.length
    ? await sceneWindowKeys(
        root,
        editOptions([timeline]),
        placed.map((entry) => ({ first: entry.window!.first, last: entry.window!.last })),
      ).catch(() => null)
    : null;
  return Promise.all(
    found.map(async (entry) => {
      const key = entry.window && keys ? keys[placed.indexOf(entry)] : null;
      const encoder = (entry.media.sidecar?.settings as { encoder?: string } | undefined)?.encoder;
      const sound =
        key && key.picture === entry.render.picture_key && encoder === key.encoder ? await keptSound(entry.render.picture_key) : null;
      return {
        path: entry.media.path,
        made_at: entry.media.sidecar?.created_at ?? new Date(entry.media.modifiedMs).toISOString(),
        modifiedMs: entry.media.modifiedMs,
        key: entry.render.key,
        scenes: entry.render.scenes,
        window: entry.window,
        current: !!key && key.whole === entry.render.whole_key,
        joinable: !!sound,
        sound,
      };
    }),
  );
}

/** What renderCut hands the render: the cut's items, sounds, grades, cues, layers and subtitles, for each version. */
function editOptions(timelines: Timeline[], which: CutVersions = {}): EditOptions {
  const [timeline] = timelines;
  return {
    edit: timeline.items.map((item) => item.edit),
    placed: timeline.items.map((item) => ({
      item_id: item.item_id,
      path: item.path,
      start_s: Math.round(item.start_s * 1e4) / 1e4,
      duration_s: Math.round(item.duration_s * 1e4) / 1e4,
    })),
    // Each shot item's sound as levelled: its file (the take, or its clean version) and its gain.
    item_sounds: timeline.items.map((item) => item.sound && { path: item.sound.path, gain_db: item.sound.gain_db }),
    item_luts: timeline.items.map((item) => (item.lut ? lutFile(item.lut) : null)),
    item_cameras: timeline.items.map((item) => item.camera),
    versions: timelines.map((version) => ({
      language: version.language,
      cues: version.cues.map((cue) => ({
        kind: cue.kind,
        path: cue.sound.path,
        start_s: cue.start_s,
        play_s: cue.play_s,
        trim_in_s: cue.in_s ?? 0,
        ...cue.mix,
      })),
      ...(version.subtitles
        ? {
            subtitle_file: {
              path: version.subtitles.path,
              cues: version.subtitles.lines.map(({ index: _index, ...cue }) => cue),
              style: version.subtitles.style,
              burn: version.subtitles.burn,
              soft: version.subtitles.soft,
            },
          }
        : {}),
    })),
    tracks: which.versions === "tracks",
    layers: timeline.layers.flatMap((layer) =>
      layer.clips.map((clip) => ({
        path: clip.path,
        kind: clip.kind,
        has_alpha: clip.has_alpha,
        start_s: clip.start_s,
        play_s: clip.play_s,
        in_s: clip.in_s,
        x: clip.x,
        y: clip.y,
        scale: clip.scale,
        fit: clip.fit,
        opacity: clip.opacity,
        fade_in_s: clip.fade_in_s,
        fade_out_s: clip.fade_out_s,
      })),
    ),
    duck: true,
    // Where the takes' own sound is a spoken line, for the export's voice-against-music measurement.
    speech_spans: timeline.items
      .filter((item) => item.sound?.bus === "dialogue" && !(item.edit as { mute?: boolean }).mute)
      .map((item) => ({ from_s: item.start_s, to_s: item.start_s + item.duration_s })),
    loudness_lufs: timeline.mix.lufs,
    true_peak_dbtp: timeline.mix.true_peak_dbtp,
  };
}

/** A scene render made or joined by an export: its file, its scenes, and whether an earlier one was used as it was. */
export type UsedSceneRender = { path: string; key: string; scenes: string[]; reused: boolean };

/**
 * The film from scene renders: every stretch of the cut (`sceneChunks`) is
 * covered by a scene render still joinable, the longest first where several
 * start at one place, and each stretch with none is rendered now as its own
 * scene render. Their pictures are joined without encoding again and the film
 * is mixed as one. Null when they do not share one encoder (NVENC failed part
 * way), for a whole render instead.
 */
async function joinSceneRenders(root: string, timeline: Timeline, options: EditOptions) {
  const scan = await scanProject(root);
  const chunks = sceneChunks(timeline);
  const existing = (await sceneRenders(root, timeline))
    .filter((entry) => entry.joinable && entry.window)
    .sort((a, b) => b.window!.last - a.window!.last || b.modifiedMs - a.modifiedMs);
  const parts: Array<{ video: string; sound: string; encoder: string }> = [];
  const used: UsedSceneRender[] = [];
  for (let at = 0; at < chunks.length;) {
    const chunk = chunks[at];
    const reuse = existing.find(
      (entry) => entry.window!.first === chunk.first && chunks.some((other) => other.last === entry.window!.last),
    );
    if (reuse) {
      const media = scan.exports.find((entry) => entry.path === reuse.path)!;
      parts.push({
        video: await resolveProjectPath(root, reuse.path),
        sound: reuse.sound!,
        encoder: String((media.sidecar?.settings as { encoder?: string }).encoder),
      });
      used.push({ path: reuse.path, key: reuse.key, scenes: reuse.scenes, reused: true });
      at = chunks.findIndex((other) => other.last === reuse.window!.last) + 1;
      continue;
    }
    const key = chunk.scenes.join("+");
    const made = await assembleEdit(root, {
      ...options,
      window: { first: chunk.first, last: chunk.last, key, scenes: chunk.scenes, name: windowName(scan, chunk.scenes) },
    });
    const render = (made as { scene_render?: { picture_key: string; encoder: string } }).scene_render;
    const sound = render ? await keptSound(render.picture_key) : null;
    if (!made.path || !render || !sound) throw new Error(`The scene render of ${key} did not finish.`);
    parts.push({ video: await resolveProjectPath(root, made.path), sound, encoder: render.encoder });
    used.push({ path: made.path, key, scenes: chunk.scenes, reused: false });
    at++;
  }
  if (new Set(parts.map((part) => part.encoder)).size > 1) return null;
  const result = await assembleEdit(root, { ...options, scene_parts: parts.map(({ video, sound }) => ({ video, sound })) });
  return { result, used };
}

async function renderCut(
  root: string,
  stems: boolean,
  upscale?: EditOptions["upscale"],
  which: CutVersions = {},
  scenes?: string[],
  frame?: { width: number; height: number },
) {
  const given = await readCut(root);
  const timelines: Timeline[] = [];
  for (const language of exportLanguages(given.cut, which)) timelines.push(await resolveCut(root, given, { language }));
  // What any version could not place is reported once.
  const issues = [...new Map(timelines.flatMap((entry) => entry.issues).map((issue) => [JSON.stringify(issue), issue])).values()];
  const timeline = { ...timelines[0], issues };
  if (!timeline.items.length) throw Object.assign(new Error("Nothing to assemble yet: no shot has a take."), { status: 400 });
  const options: EditOptions = { ...editOptions(timelines, which), ...(frame ? { frame } : {}) };
  if (scenes?.length) {
    if (stems || upscale || which.versions)
      throw Object.assign(new Error("A scene render is one version of the mixed film: no zip, upscale or versions."), { status: 400 });
    const window = sceneWindow(timeline, scenes);
    const key = window.scenes.join("+");
    const result = await assembleEdit(root, {
      ...options,
      window: {
        first: window.first,
        last: window.last,
        key,
        scenes: window.scenes,
        name: windowName(await scanProject(root), window.scenes),
      },
    });
    if (!result.assembled || !result.path) throw new Error("The scene render did not assemble.");
    return {
      timeline,
      result: { ...result, path: result.path },
      scene_renders: [{ path: result.path, key, scenes: window.scenes, reused: false }] as UsedSceneRender[],
    };
  }
  // One mixed film of one version is joined from scene renders (preview frame); an upscale, explicit non-preview frame, zip or several versions render whole.
  if (!stems && !upscale && !which.versions && !frame) {
    const joined = await joinSceneRenders(root, timeline, options);
    if (joined) {
      if (!joined.result.assembled || !joined.result.path) throw new Error("The cut did not assemble.");
      return { timeline, result: { ...joined.result, path: joined.result.path }, scene_renders: joined.used };
    }
  }
  const result = await assembleEdit(root, {
    ...options,
    ...(upscale ? { upscale } : {}),
    stems,
  });
  // An explicit edit list always assembles; only a partial default cut can stop short.
  if (!result.assembled || !result.path) throw new Error("The cut did not assemble.");
  return { timeline, result: { ...result, path: result.path }, scene_renders: [] as UsedSceneRender[] };
}

/** The .srt files in the project, newest first, for choosing the cut's subtitles. Dot-folders are skipped. */
export async function listSubtitleFiles(root: string) {
  const found: Array<{ path: string; modified: number }> = [];
  const walk = async (relative: string) => {
    const entries = await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile() && /\.srt$/i.test(entry.name))
        found.push({ path: child, modified: (await stat(path.join(root, child))).mtimeMs });
    }
  };
  await walk("");
  return found.sort((x, y) => y.modified - x.modified).map((file) => file.path);
}

/** A subtitle line before it is broken into cards: where it came from, and when each of its spoken units is said, when that was measured. */
type SubtitleLine = Cue & { source: "dialogue" | "narration"; measured?: boolean; units?: Array<{ from: number; to: number }> };

/**
 * A spoken text as subtitle lines over `play_s` seconds from `start`: one line
 * per sentence (a Latin full stop ends one, as a Chinese mark does), timed
 * from the voice's transcript (`measured`): the script's words are aligned to
 * the words heard (Whisper's word times where it has them, else its segments),
 * so each line runs from its first word to its last and carries each word's
 * time (`units`) for its cards. Without a transcript each line lasts its share
 * of the speech by text length.
 */
function spokenLines(
  text: string,
  start: number,
  play_s: number,
  heard: Heard[],
): Array<Cue & { measured: boolean; units?: Array<{ from: number; to: number }> }> {
  const parts = sentences(text);
  const units = heard.length ? spokenUnits(text, { start, end: start + play_s }, heard, "") : [];
  if (units.length && units.every((unit) => unit.measured)) {
    let from = 0;
    return parts.flatMap((sentence) => {
      const said = units.slice(from, (from += lineUnits(sentence).length));
      return said.length
        ? [
            {
              start: said[0].from,
              end: Math.max(...said.map((unit) => unit.to)),
              text: sentence,
              measured: true,
              units: said.map((unit) => ({ from: unit.from, to: unit.to })),
            },
          ]
        : [];
    });
  }
  const total = parts.reduce((sum, sentence) => sum + sentence.length, 0);
  const lines: Array<Cue & { measured: boolean }> = [];
  let at = start;
  for (const sentence of parts) {
    const span = (play_s * sentence.length) / total;
    lines.push({ start: at, end: at + span, text: sentence, measured: false });
    at += span;
  }
  return lines;
}

/** A subtitle line cut to a window of the film: its words outside the window lose their time, so its cards are timed by length. */
function clipLine<T extends SubtitleLine>(line: T, from: number, to: number): T {
  const start = Math.max(line.start, from),
    end = Math.min(line.end, to);
  if (start === line.start && end === line.end) return line;
  const { units: _units, ...rest } = line;
  return { ...rest, start, end } as T;
}

/**
 * A measured line split where a picture cut falls inside it, so no subtitle
 * runs over a cut: at the break between words nearest the cut (a clause mark
 * wins a tie), each side keeping at least two words and SHORTEST_SUBTITLE_S.
 * A cut within CUT_SNAP_S of an end is left to `fitToCuts`.
 */
export function splitAtCuts<T extends Cue & { units?: Array<{ from: number; to: number }> }>(line: T, cuts: number[]): T[] {
  const units = line.units;
  const cut = cuts.find((at) => at > line.start + CUT_SNAP_S && at < line.end - CUT_SNAP_S);
  if (!units || cut === undefined || units.length < 4) return [line];
  let best: { at: number; parts: [string, string]; score: number } | null = null;
  for (let at = 2; at <= units.length - 2; at++) {
    // A side too short to read is worse than a line over the cut, which the sync lint names instead.
    if (units[at - 1].to - line.start < SHORTEST_SUBTITLE_S || line.end - units[at].from < SHORTEST_SUBTITLE_S) continue;
    const parts = splitAtUnit(line.text, at);
    if (!parts) continue;
    const gapFrom = units[at - 1].to,
      gapTo = Math.max(gapFrom, units[at].from);
    const distance = cut < gapFrom ? gapFrom - cut : cut > gapTo ? cut - gapTo : 0;
    const score = distance - (/[\p{P}]$/u.test(parts[0]) ? 0.05 : 0);
    if (!best || score < best.score) best = { at, parts, score };
  }
  if (!best) return [line];
  const first = { ...line, end: units[best.at - 1].to, text: best.parts[0], units: units.slice(0, best.at) };
  const second = { ...line, start: units[best.at].from, text: best.parts[1], units: units.slice(best.at) };
  return [...splitAtCuts(first, cuts), ...splitAtCuts(second, cuts)];
}

/**
 * Subtitle cards fitted to the picture, in place, in time order: an edge
 * within CUT_SNAP_S of a cut moves onto it (a card starts with its shot and
 * ends with it, never a few frames over), each card keeping at least
 * SHORTEST_SUBTITLE_S / 2 and never running into the next.
 */
export function fitToCuts(cards: Cue[], cuts: number[]): Cue[] {
  const hold = SHORTEST_SUBTITLE_S / 2;
  const near = (time: number, test: (cut: number) => boolean) =>
    cuts.filter((cut) => Math.abs(cut - time) <= CUT_SNAP_S + 1e-6 && test(cut)).sort((x, y) => Math.abs(x - time) - Math.abs(y - time))[0];
  for (const [index, card] of cards.entries()) {
    const next = cards[index + 1];
    const end = near(
      card.end,
      (cut) => cut > card.start + hold && (!next || (cut <= next.start + CUT_SNAP_S + 1e-6 && cut < next.end - hold)),
    );
    if (end !== undefined) card.end = end;
    if (next && card.end > next.start) next.start = Math.min(next.start + CUT_SNAP_S, card.end);
  }
  for (const [index, card] of cards.entries()) {
    const before = cards[index - 1];
    const start = near(card.start, (cut) => cut < card.end - hold && (!before || cut >= before.start + hold));
    if (start !== undefined) {
      card.start = start;
      if (before && before.end > start) before.end = start;
    }
  }
  return cards;
}

/**
 * Subtitles for the cut, on its own clock, into
 * `exports/<project>-subtitles-cut[-NN].srt`: each shot's dialogue as
 * `export_srt` times it (from the take's transcript when it has one), cut with
 * the item's trim, and each narration cue's spoken text (the speech's sidecar
 * `prompt`), a line per sentence, from the voice file's transcript or over the
 * time it plays. A subtitle longer
 * than a line becomes cards of up to two lines of `max_chars`, by default as
 * many as fit on a burned-in line at the film's frame and the cut's subtitle
 * size. Nothing is laid over the cut until cut.json names the file as its
 * `subtitles`.
 */
export async function exportCutSrt(root: string, options: { max_chars?: number; language?: string } = {}) {
  const timeline = await resolveCut(root, undefined, { language: options.language });
  const scan = await scanProject(root);
  const lines: SubtitleLine[] = [];
  const shots = scan.scenes.flatMap((scene) => scene.shots);
  const media = new Map(allMedia(scan).map((entry) => [entry.path, entry]));
  // A version's own dialogue cue is the line spoken in that language, in place of the muted take's.
  const replaced = timeline.cues.filter((cue) => cue.kind === "dialogue" && cue.language);
  for (const item of timeline.items) {
    if (item.kind !== "shot" || !item.path) continue;
    const shot = shots.find((entry) => entry.data.id === item.shot_id);
    if (!shot) continue;
    const ends = item.start_s + item.duration_s;
    if ("mute" in item.edit && item.edit.mute && replaced.some((cue) => cue.start_s < ends && cue.start_s + cue.play_s > item.start_s))
      continue;
    const trim = "in_s" in item.edit ? (item.edit.in_s ?? 0) : 0;
    const speed = "speed" in item.edit ? (item.edit.speed ?? 1) : 1;
    const moving = item.duration_s - ("freeze_s" in item.edit ? (item.edit.freeze_s ?? 0) : 0);
    const length = await probeVideoAsync(await resolveProjectPath(root, item.path)).then(
      (probe) => probe.duration_s || shot.data.duration_s,
    );
    for (const cue of await shotCues(root, shot, length, media.get(item.path))) {
      const start = Math.max(0, (cue.start - trim) / speed);
      const end = Math.min(moving, (cue.end - trim) / speed);
      if (end > start)
        lines.push({ start: item.start_s + start, end: item.start_s + end, text: cue.text, source: "dialogue", measured: cue.measured });
    }
  }
  const unspoken: string[] = [];
  for (const cue of timeline.cues) {
    if (cue.kind !== "narration" && !replaced.includes(cue)) continue;
    const source = cue.kind === "narration" ? ("narration" as const) : ("dialogue" as const);
    const head = cue.start_s - (cue.in_s ?? 0);
    const heard = heardOnFilm(heardIn(media.get(cue.path)), (file) => head + file);
    // The cue's own text is what it plays; it is laid over the cue alone.
    if (cue.text) {
      for (const line of spokenLines(
        cue.text,
        cue.start_s,
        cue.play_s,
        heard.filter((segment) => segment.end > cue.start_s && segment.start < cue.start_s + cue.play_s),
      ))
        lines.push({ ...line, source });
      continue;
    }
    const sidecar = media.get(cue.path)?.sidecar;
    const text = writtenWords(sidecar);
    if (!text) {
      unspoken.push(cue.path);
      continue;
    }
    /*
      The text spans the whole recording; a cue that starts into its file
      (in_s) or is cut short plays only part of it, so only the lines over
      that window are shown, cut to it.
    */
    const into = cue.in_s ?? 0;
    const end = cue.start_s + cue.play_s;
    for (const line of spokenLines(text, head, cue.file_duration_s ?? into + cue.play_s, heard)) {
      if (line.end > cue.start_s && line.start < end) lines.push(clipLine({ ...line, source }, cue.start_s, end));
    }
  }
  if (!lines.length) throw Object.assign(new Error("The cut has no dialogue and no narration with known text."), { status: 400 });
  lines.sort((x, y) => x.start - y.start);
  const { cut } = await readCut(root);
  const fits = lineFits(filmFrame(scan), subtitlesOf(versionSubtitles(cut, timeline.language))?.style.size ?? SUBTITLE_STYLE_DEFAULTS.size);
  // Latin lines are held to LATIN_LINE_WIDTH by default; the result reports the widest any line was allowed.
  const max = options.max_chars ?? Math.max(...lines.map((line) => readableWidth(line.text, fits)));
  // A line never runs over a picture cut: measured lines split at the word nearest it, and every card's edges near one snap to it.
  const cuts = pictureCuts(timeline.items).map((entry) => entry.at_s);
  const written = lines
    .flatMap((line) => splitAtCuts(line, cuts))
    .flatMap((line) =>
      breakCue(line, options.max_chars ?? readableWidth(line.text, fits), line.units).map((part) => ({
        ...part,
        source: line.source,
        measured: line.measured,
      })),
    );
  written.sort((x, y) => x.start - y.start);
  /*
    One line shows at a time: a line that would run into the next ends where
    the next begins. Narration a few frames into a spoken shot would otherwise
    write a file the cut's own subtitle checks report as overlapping.
  */
  for (const [index, line] of written.entries()) {
    const next = written[index + 1];
    if (next && line.end > next.start && next.start > line.start) line.end = next.start;
  }
  fitToCuts(written, cuts);

  const relative = await writeUnderFreeName(
    root,
    "exports",
    `${fileSafe(scan.project!.name)}-subtitles-cut${timeline.languages.length > 1 ? `-${timeline.language}` : ""}`,
    "srt",
    srtText(written),
  );
  const dialogue = written.filter((line) => line.source === "dialogue");
  return {
    path: relative,
    language: timeline.language,
    lines: written.length,
    max_chars: max,
    dialogue_lines: dialogue.length,
    measured_dialogue_lines: dialogue.filter((line) => line.measured).length,
    narration_lines: written.filter((line) => line.source === "narration").length,
    measured_narration_lines: written.filter((line) => line.source === "narration" && line.measured).length,
    // Narration whose file has no speech text (an imported recording) has no lines; it is named so it can be written by hand.
    narration_without_text: unspoken,
    timing:
      "Dialogue in a transcribed take is timed from what was heard in it (measured_dialogue_lines); narration from its transcript, word by word, a subtitle running from its first word to its last (measured_narration_lines); other dialogue is placed as export_srt places it, and narration whose file was not transcribed is split by sentence across its cue by text length. No subtitle runs over a picture cut: one crossing it is split at the word nearest it, and an edge near a cut is moved onto it.",
  };
}

/** Narration keeps at least this far from other narration and from a shot with a spoken line. */
export const NARRATION_CLEARANCE_S = 0.3;

export interface CueOverlap {
  cue_id: string;
  /** The other narration cue, or the shot whose line it plays over. */
  with: { cue_id: string } | { shot_id: string; label: string };
  /** Seconds the two share; negative when they do not touch but sit closer than the clearance. */
  overlap_s: number;
  message: string;
}

/**
 * Narration that plays over other narration or over a shot with a spoken
 * line, or comes within NARRATION_CLEARANCE_S of one. A shot's dialogue is
 * not timed inside the shot, so the whole shot counts as its line.
 */
/** The picture items whose shot has a spoken line: narration stays clear of each, start to end. */
export function spokenItems(timeline: Pick<Timeline, "items">, scan: ScannedProject): TimelineItem[] {
  const spoken = new Set(
    scan.scenes
      .flatMap((scene) => scene.shots)
      .filter((shot) => shot.data.dialogue?.length)
      .map((shot) => shot.data.id),
  );
  return timeline.items.filter((item) => item.kind === "shot" && !!item.shot_id && spoken.has(item.shot_id));
}

function narrationOverlaps(timeline: Timeline, scan: ScannedProject): CueOverlap[] {
  const narration = timeline.cues.filter((cue) => cue.kind === "narration").sort((x, y) => x.start_s - y.start_s);
  const lines = spokenItems(timeline, scan);
  // A gap of exactly the clearance is clear, whatever the arithmetic leaves in its last digit.
  const crowded = (overlap_s: number) => overlap_s > -NARRATION_CLEARANCE_S + 1e-6;
  const shared = (aStart: number, aEnd: number, bStart: number, bEnd: number) => Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
  const found: CueOverlap[] = [];
  const at = (seconds: number) => `${seconds.toFixed(1)} s`;
  // Cue starts are kept to 0.1 s, so a gap asked for just over the clearance can land under it.
  const needed = `it needs ${NARRATION_CLEARANCE_S} s, and cue starts are kept to 0.1 s. place_narration finds the place.`;
  for (const [index, cue] of narration.entries()) {
    const end = cue.start_s + cue.play_s;
    for (const other of narration.slice(index + 1)) {
      const overlap_s = shared(cue.start_s, end, other.start_s, other.start_s + other.play_s);
      if (crowded(overlap_s))
        found.push({
          cue_id: cue.id,
          with: { cue_id: other.id },
          overlap_s,
          message:
            overlap_s > 0
              ? `Narration at ${at(cue.start_s)} runs ${overlap_s.toFixed(2)} s into the narration at ${at(other.start_s)}.`
              : `Narration at ${at(cue.start_s)} ends ${(-overlap_s).toFixed(2)} s before the narration at ${at(other.start_s)}; ${needed}`,
        });
    }
    for (const item of lines) {
      const overlap_s = shared(cue.start_s, end, item.start_s, item.start_s + item.duration_s);
      if (crowded(overlap_s))
        found.push({
          cue_id: cue.id,
          with: { shot_id: item.shot_id!, label: item.label },
          overlap_s,
          message:
            overlap_s > 0
              ? `Narration at ${at(cue.start_s)} plays ${overlap_s.toFixed(2)} s over ${item.label}, which has a spoken line.`
              : `Narration at ${at(cue.start_s)} sits ${(-overlap_s).toFixed(2)} s from ${item.label}, which has a spoken line; ${needed}`,
        });
    }
  }
  return found;
}

export interface NarrationPastScene {
  cue_id: string;
  scene_id: string;
  /** Seconds the narration plays after its scene's last shot ends. */
  overrun_s: number;
  message: string;
}

/**
 * Narration that starts in a scene and plays on after the scene's last shot
 * ends, into the next scene or a closing card. A retake longer or shorter
 * than the one before never moves a cue, so this is where a change of length
 * shows. Reported, never moved.
 */
function narrationPastScene(timeline: Pick<Timeline, "items" | "scenes" | "cues">): NarrationPastScene[] {
  const blocks = timeline.scenes.filter((scene) => !scene.skipped && scene.duration_s > 0);
  const found: NarrationPastScene[] = [];
  const at = (seconds: number) => `${seconds.toFixed(1)} s`;
  for (const cue of timeline.cues) {
    if (cue.kind !== "narration") continue;
    // A cue that starts in a dissolve between scenes belongs to the scene coming in, the last block that has begun.
    const block = blocks.filter((scene) => cue.start_s >= scene.start_s - 1e-6 && cue.start_s < scene.start_s + scene.duration_s).at(-1);
    if (!block) continue;
    const ends = block.start_s + block.duration_s;
    const overrun_s = cue.start_s + cue.play_s - ends;
    // A frame's overrun is the dissolve's arithmetic, not narration in the next scene.
    if (overrun_s <= 1 / FILM_FPS + 1e-6) continue;
    const next = timeline.items.find((item) => item.start_s <= ends + 1e-6 && item.start_s + item.duration_s > ends + 1e-6);
    found.push({
      cue_id: cue.id,
      scene_id: block.scene_id,
      overrun_s: Math.round(overrun_s * 100) / 100,
      message: `Narration at ${at(cue.start_s)} plays ${overrun_s.toFixed(2)} s past the end of scene ${block.number} (${block.name}) at ${at(ends)}${next ? `, over ${next.label}` : ""}.`,
    });
  }
  return found;
}

/**
 * The timeline for the agent: every item and cue with its times, without the
 * edit objects that only repeat cut.json, the subtitle layer as a count,
 * narration that crowds other narration or a spoken shot, and narration that
 * plays on past the end of its scene.
 */
export async function planCut(
  root: string,
  language?: string,
  exportOpts: { target?: ExportTarget; upscaler?: UpscalerChoice; detail?: boolean | DetailChoice | Detailer } = {},
) {
  const { subtitles, ...timeline } = await resolveCut(root, undefined, { language });
  const scan = await scanProject(root);
  const target = exportOpts.target ?? "preview";
  const export_plan = await planExport(root, { items: timeline.items }, scan, exportOpts);
  return {
    ...timeline,
    export_plan,
    // Each share preset's frame and bitrate for this cut (assemble's delivery), or why it does not fit.
    share: timeline.total_s > 0 ? planShares(timeline.total_s, filmFrame(scan, target)) : [],
    narration_overlaps: narrationOverlaps({ ...timeline, subtitles }, scan),
    narration_past_scene: narrationPastScene(timeline),
    // The stretches the film renders in, each a scene render of its own: assemble({cut: true, scenes}) makes one.
    scene_chunks: sceneChunks(timeline).map((chunk) => ({
      scenes: chunk.scenes,
      from_s: chunk.from_s,
      to_s: chunk.to_s,
      items: chunk.last - chunk.first + 1,
    })),
    items: timeline.items.map(({ edit: _edit, ...item }) => item),
    subtitles: subtitles && {
      path: subtitles.path,
      lines: subtitles.lines.length,
      first_s: subtitles.lines[0]?.start ?? null,
      last_s: subtitles.lines[subtitles.lines.length - 1]?.end ?? null,
      past_end: subtitles.past_end,
      line_fits: subtitles.line_fits,
      issues: subtitles.issues,
    },
  };
}
