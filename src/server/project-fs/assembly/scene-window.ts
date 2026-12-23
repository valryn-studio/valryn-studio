import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { exportEncoder, type ExportEncoder } from "../../media/encoder";
import { resolveProjectPath } from "../paths";
import { FPS, showsAFrame, within } from "./clock";
import { type EditPlan, planEdit } from "./plan";
import type { EditOptions, SoundCue } from "./types";

/* A stretch of the film rendered on its own, and the keys that say when an earlier render of it still holds. */

/** Raised when a scene render is made differently, so no render made the old way is joined into a film. */
const SCENE_RENDER_VERSION = 3;

/** Fades where a scene render cuts a sound short: long enough not to click, short enough to hear where it was cut. */
const SCENE_EDGE_FADE_S = 0.25;

/** The options on a scene render's own clock: cues, layers, subtitles and spans cut to `from`..`to` and moved to start at 0. */
export function windowed(options: EditOptions, from: number, to: number): EditOptions {
  const cue = (sound: SoundCue): SoundCue[] => {
    const span = within(sound.start_s, sound.play_s, from, to);
    if (!span) return [];
    return [
      {
        ...sound,
        start_s: span.a - from,
        play_s: span.b - span.a,
        trim_in_s: (sound.trim_in_s ?? 0) + span.head,
        fade_in_s: span.head > 1e-6 ? SCENE_EDGE_FADE_S : sound.fade_in_s,
        fade_out_s: span.tail > 1e-6 ? SCENE_EDGE_FADE_S : sound.fade_out_s,
      },
    ];
  };
  const lines = (file: EditOptions["subtitle_file"]) =>
    file && {
      ...file,
      cues: file.cues
        .filter((line) => line.end > from && line.start < to)
        .map((line) => ({ ...line, start: Math.max(line.start, from) - from, end: Math.min(line.end, to) - from })),
    };
  return {
    ...options,
    cues: options.cues?.flatMap(cue),
    subtitle_file: lines(options.subtitle_file),
    versions: options.versions?.map((version) => ({
      ...version,
      cues: version.cues?.flatMap(cue),
      subtitle_file: lines(version.subtitle_file),
    })),
    layers: options.layers?.flatMap((clip) => {
      const span = within(clip.start_s, clip.play_s, from, to);
      if (!span || !showsAFrame({ start_s: span.a - from, play_s: span.b - span.a })) return [];
      return [
        {
          ...clip,
          start_s: span.a - from,
          play_s: span.b - span.a,
          ...(clip.kind === "video" ? { in_s: (clip.in_s ?? 0) + span.head } : {}),
          fade_in_s: span.head > 1e-6 ? 0 : clip.fade_in_s,
          fade_out_s: span.tail > 1e-6 ? 0 : clip.fade_out_s,
        },
      ];
    }),
    speech_spans: options.speech_spans?.flatMap((span) =>
      span.to_s > from && span.from_s < to ? [{ from_s: Math.max(span.from_s, from) - from, to_s: Math.min(span.to_s, to) - from }] : [],
    ),
  };
}

/** A file's version (size, modification time), or null when it is not there. */
async function versionOf(file: string): Promise<[string, number, number] | [string, null]> {
  const info = await stat(file).catch(() => null);
  return info?.isFile() ? [file, info.size, info.mtimeMs] : [file, null];
}

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * What a scene render of items `first`..`last` is made of, as two keys:
 * `picture`, everything its picture and take sound come from (the items, their
 * frames, files and grades, the layers and burned subtitles over them, the
 * encoder), which a film joining it must match; and `whole`, that and its own
 * mix (cues, levels), which says whether the render is current for review.
 * Places are on the render's own clock, so an edit elsewhere in the film
 * leaves them alone.
 */
export async function windowKeys(root: string, plan: EditPlan, options: EditOptions, encoder: ExportEncoder, first: number, last: number) {
  const offset = plan.bounds[first].first;
  const from = offset / FPS,
    to = plan.bounds[last].last / FPS;
  const own = windowed(options, from, to);
  const resolved = async (relative: string | undefined) => (relative ? versionOf(await resolveProjectPath(root, relative)) : null);
  const items = [];
  for (let index = first; index <= last; index++) {
    const item = plan.items[index] as { image?: string; backdrop?: { image?: string } };
    const sound = options.item_sounds?.[index] ?? null;
    const lut = options.item_luts?.[index] ?? null;
    const camera = options.item_cameras?.[index] ?? null;
    items.push({
      // An item's id names it, and is written into cut.json on its first edit; it makes no picture.
      edit: { ...plan.items[index], id: undefined },
      frames: [plan.bounds[index].first - offset, plan.bounds[index].last - offset],
      into: index > first ? plan.overlap[index] : 0,
      runs_on: [index > first && plan.runsOn(index), index < last && plan.runsOn(index + 1)],
      take: plan.planned[index].take ? await versionOf(plan.planned[index].take!.source) : null,
      length: plan.planned[index].take?.length ?? null,
      // A compiled grade is named by the hash of what it holds.
      sound,
      sound_file: sound ? await resolved(sound.path) : null,
      lut: lut ? path.basename(lut) : null,
      ...(camera ? { camera } : {}),
      image: await resolved(item.image),
      backdrop: await resolved(item.backdrop?.image),
    });
  }
  const layers = [];
  for (const clip of own.layers ?? []) layers.push({ ...clip, file: await resolved(clip.path) });
  const versions = own.versions ?? [{ language: null, cues: own.cues, subtitle_file: own.subtitle_file }];
  // Only one file of one version burns its subtitles with the picture; others burn theirs when each is delivered.
  const burned =
    versions.length === 1 && !options.tracks && versions[0].subtitle_file?.burn !== false ? (versions[0].subtitle_file ?? null) : null;
  const picture = hashOf([SCENE_RENDER_VERSION, encoder, plan.frame, items, layers, burned && { cues: burned.cues, style: burned.style }]);
  const sounds = [];
  for (const version of versions)
    for (const cue of version.cues ?? []) sounds.push({ ...cue, language: version.language, file: await resolved(cue.path) });
  const whole = hashOf([
    picture,
    sounds,
    versions.map((version) => [version.language, version.subtitle_file?.cues ?? null, version.subtitle_file?.soft ?? false]),
    options.duck !== false,
    options.loudness_lufs ?? null,
    options.true_peak_dbtp ?? null,
    own.speech_spans ?? null,
  ]);
  return { picture, whole, from_s: from, to_s: to };
}

/**
 * The keys of scene renders of these stretches (`windowKeys`), as the film is
 * now, without rendering anything: a film joins a scene render whose picture
 * key still matches, and QA reviews one whose whole key does. A stretch a
 * dissolve now crosses has no keys (null): no render of it can be joined.
 */
export async function sceneWindowKeys(root: string, options: EditOptions, windows: Array<{ first: number; last: number }>) {
  const plan = await planEdit(root, options);
  if ("missing" in plan) throw new Error("The cut did not assemble.");
  const encoder = await exportEncoder();
  const keys = [];
  for (const window of windows) {
    try {
      checkWindow(plan, window);
    } catch {
      keys.push(null);
      continue;
    }
    keys.push({ ...window, encoder, ...(await windowKeys(root, plan, options, encoder, window.first, window.last)) });
  }
  return keys;
}

/** A window is a run of whole items, and no dissolve crosses either edge. */
export function checkWindow(plan: EditPlan, window: { first: number; last: number }) {
  if (!(
    Number.isInteger(window.first) &&
    Number.isInteger(window.last) &&
    window.first >= 0 &&
    window.last >= window.first &&
    window.last < plan.planned.length
  )) {
    throw new Error(`Items ${window.first + 1} to ${window.last + 1} are not a stretch of this cut.`);
  }
  if (plan.overlap[window.first] || plan.overlap[window.last + 1])
    throw new Error("A dissolve crosses the edge of this stretch: render the scenes it joins together.");
}
