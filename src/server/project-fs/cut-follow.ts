import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { itemFrame as frameAt } from "./assembly/clock";
import { readTextSync, writeJsonAtomicSync } from "./atomic-write";
import type { TimelineCue, TimelineItem } from "./cut";
import { FILM_FPS } from "./film-fps";
import { layerTracks, type CutFile } from "./format";
import type { Cue } from "./media-helpers";
import { resolveNewProjectPath } from "./paths";
import { followEdit, type Speech } from "./subtitle-follow";

/*
  The film's sound, layers and subtitles follow the picture when a shot's
  current take changes. An item that names no take plays whichever is current,
  so a longer retake, a pin or a deleted take moves the picture after it with
  no edit of cut.json. The lengths the cut was last placed against are kept in
  .valryn/cut-lengths.json with a fingerprint of that cut: while they differ
  from the takes' own, reading the cut moves what comes later with the
  picture, and the next edit writes the moved times. A cut whose times
  were changed by hand has another fingerprint, so they stand as written.
*/

const LENGTHS_FILE = ".valryn/cut-lengths.json";

/** Seconds of the take each shot plays, by shot id, for the shots whose items name no take. */
export type TakeLengths = Record<string, number>;

/**
 * Where a cut puts things: its picture's order and trims, and the times of its
 * cues, clips and subtitle lines. Not the files it names, so renaming one
 * leaves the cut standing on the same lengths.
 */
export function cutFingerprint(cut: CutFile, srts: string[]): string {
  const items = ((cut.edit ?? []) as Array<FollowItem["edit"] & { shot?: string; take?: string; duration_s?: number }>).map((item) => [
    item.shot,
    !!item.take,
    item.duration_s,
    item.in_s,
    item.out_s,
    item.speed,
    item.freeze_s,
    item.dissolve_s,
  ]);
  const cues = cut.cues.map((cue) => [cue.id, cue.start_s, cue.in_s, cue.duration_s]);
  const clips = layerTracks(cut).map(([track, given]) => [track, given.map((clip) => [clip.start_s, clip.duration_s])]);
  return createHash("sha256")
    .update(JSON.stringify([!!cut.edit, items, cut.skip_scenes, cues, clips, srts]))
    .digest("hex");
}

export async function readTakeLengths(root: string, fingerprint: string): Promise<TakeLengths | null> {
  try {
    const kept = JSON.parse(readTextSync(path.join(root, LENGTHS_FILE))) as { cut?: string; lengths?: TakeLengths };
    return kept.cut === fingerprint && kept.lengths ? kept.lengths : null;
  } catch {
    return null;
  }
}

export async function keepTakeLengths(root: string, fingerprint: string, lengths: TakeLengths): Promise<void> {
  const file = await resolveNewProjectPath(root, LENGTHS_FILE);
  await mkdir(path.dirname(file), { recursive: true });
  writeJsonAtomicSync(file, { cut: fingerprint, lengths });
}

/** A picture item as far as its place goes. `follows` is the shot whose current take it plays, when it names none. */
export interface FollowItem {
  item_id: string;
  kind: TimelineItem["kind"];
  shot_id: string | null;
  path: string | null;
  follows: string | null;
  /** The take's length now, or a still's or title's own. */
  length_s: number;
  edit: { in_s?: number; out_s?: number; speed?: number; freeze_s?: number; dissolve_s?: number; mute?: boolean };
}

type Placed = Pick<TimelineItem, "item_id" | "kind" | "shot_id" | "path" | "start_s" | "duration_s" | "edit">;

/** The items one after another, on the frames resolveCut puts them on. */
function place(items: FollowItem[], was?: TakeLengths): { items: Placed[]; total_s: number } {
  let clock = 0;
  const placed = items.map((item, index): Placed => {
    const { edit } = item;
    const before = item.follows ? was?.[item.follows] : undefined;
    const length = before ?? item.length_s;
    const plays =
      item.kind === "shot"
        ? Math.max(0, Math.min(edit.out_s ?? length, length) - (edit.in_s ?? 0)) / (edit.speed ?? 1) + (edit.freeze_s ?? 0)
        : length;
    if (index) clock -= Math.max(0, edit.dissolve_s ?? 0);
    const [first, last] = [frameAt(clock), frameAt(clock + plays)];
    clock += plays;
    return {
      item_id: item.item_id,
      kind: item.kind,
      shot_id: item.shot_id,
      // Another take played there: a line over it is on the picture, not at a place in this file.
      path: before !== undefined && before !== item.length_s ? `${item.path} (earlier take)` : item.path,
      start_s: first / FILM_FPS,
      duration_s: (last - first) / FILM_FPS,
      edit: edit as TimelineItem["edit"],
    };
  });
  return { items: placed, total_s: frameAt(clock) / FILM_FPS };
}

/** Whether any followed take is not as long as it was. */
export const lengthsChanged = (items: FollowItem[], was: TakeLengths) =>
  items.some((item) => item.follows && was[item.follows] !== undefined && Math.abs(was[item.follows] - item.length_s) > 1e-3);

/**
 * The cut with its cues and layer clips moved as far as the picture under
 * them moved, and its subtitle lines with what they belong to. `cueSeconds`
 * is how long a cue's file is.
 */
export function followTakes(
  cut: CutFile,
  picture: { items: FollowItem[]; was: TakeLengths },
  subtitles: {
    files: Map<string, { lines: Cue[]; languages: Array<string | null> }>;
    speech: Speech;
    cueSeconds: (path: string) => number;
  },
): { cut: CutFile; lines: Map<string, Cue[]> } {
  const before = place(picture.items, picture.was);
  const after = place(picture.items);
  const moved = (at: number) => {
    let shift = 0;
    if (at >= before.total_s - 1e-6) shift = after.total_s - before.total_s;
    else
      for (const [index, item] of before.items.entries()) {
        if (item.start_s > at + 1e-6) break;
        shift = after.items[index].start_s - item.start_s;
      }
    return Math.abs(shift) < 1e-6 ? at : Math.max(0, Math.round((at + shift) * FILM_FPS) / FILM_FPS);
  };
  const next = structuredClone(cut);
  for (const cue of next.cues) cue.start_s = moved(cue.start_s);
  for (const [, clips] of layerTracks(next)) for (const clip of clips) clip.start_s = moved(clip.start_s);
  const cues = (from: CutFile) =>
    from.cues.map((cue) => ({
      ...cue,
      play_s: Math.min(cue.duration_s ?? Infinity, Math.max(0, subtitles.cueSeconds(cue.path) - (cue.in_s ?? 0))),
    })) as unknown as TimelineCue[];
  const lines = new Map<string, Cue[]>();
  for (const [file, entry] of subtitles.files) {
    const { lines: kept, removed } = followEdit(entry.lines, {
      before: { ...before, items: before.items as TimelineItem[], cues: cues(cut) },
      after: { ...after, items: after.items as TimelineItem[], cues: cues(next) },
      languages: entry.languages,
      speech: subtitles.speech,
    });
    // No edit was asked for, so no line is dropped: one that lost its place stays where it was.
    lines.set(
      file,
      [...kept, ...removed].sort((a, b) => a.start - b.start || a.end - b.end),
    );
  }
  return { cut: next, lines };
}
