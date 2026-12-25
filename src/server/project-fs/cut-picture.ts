import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { probeVideoAsync } from "../media/probe";
import { layerTracks, SPEED_RANGE, type CutCue, type CutFile, type CutItem, type CutLayerClip, type LayerTrack } from "./format";
import { resolveProjectPath } from "./paths";
import { editCut, requireCleanVersion, type CutEditContext } from "./cut-edit";
import { placeLayerClip, resolveCut, TRACK_NAMES, type Timeline, type TimelineItem } from "./cut";
import { findTake } from "./assembly/plan";
import { filmFrame } from "./assembly/clock";
import { FILM_FPS } from "./film-fps";
import { currentTake, scanProject } from "./scan";

/*
  Picture edits of cut.json in film time, as an editor makes them: split at a
  time, trim an item's ends, delete items or a range and close the gap, insert,
  move, and lay pictures on layers above the picture.

  Edits ripple: an item that gets shorter or longer, or is removed or inserted,
  moves the cues and layer clips after it by the same amount, so sound and
  overlays stay with the picture they were placed on. Times are snapped to the
  film's 24 fps frames, as the renderer cuts them.
*/

const FPS = FILM_FPS;
const FRAME = 1 / FPS;
const snap = (seconds: number) => Math.round(seconds * FPS) / FPS;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

type Item = CutItem & { id: string };
const items = (cut: CutFile) => (cut.edit ?? []) as Item[];

function indexOf(cut: CutFile, itemId: string): number {
  const index = items(cut).findIndex((item) => item.id === itemId);
  if (index < 0) throw fail(404, `Item ${itemId} is not in the cut.`);
  return index;
}

/** An item's place on the film, or null when its scene is skipped and it is not on the film. */
function placed(timeline: Timeline, itemId: string): TimelineItem | null {
  return timeline.items.find((item) => item.item_id === itemId) ?? null;
}

/** An item's take length, read with skipped scenes included, for trims of items the film does not show. */
async function sourceLength(ctx: CutEditContext, cut: CutFile, itemId: string): Promise<number | null> {
  const shown = placed(await ctx.timeline(), itemId);
  if (shown) return shown.source_s;
  const all = await resolveCut(ctx.root, { cut: { ...cut, skip_scenes: [] }, exists: true }, { settled: true });
  return placed(all, itemId)?.source_s ?? null;
}

/**
 * Move every cue and layer clip that starts at or after `from` by `delta`
 * seconds. With `collapse`, those inside [collapse, from) move to `collapse`
 * (their stretch of film was removed). Subtitle lines follow on their own
 * (subtitle-follow.ts). Cues named in `hold` stay where they are.
 */
function shiftAfter(cut: CutFile, from: number, delta: number, collapse?: number, hold?: Set<string>) {
  if (!delta) return;
  const move = (start: number) => {
    if (start >= from - 1e-6) return Math.max(0, snap(start + delta));
    if (collapse !== undefined && start >= collapse) return snap(collapse);
    return start;
  };
  for (const cue of cut.cues) if (!hold?.has(cue.id)) cue.start_s = move(cue.start_s);
  for (const [, clips] of layerTracks(cut)) for (const clip of clips) clip.start_s = move(clip.start_s);
}

/** The first item never dissolves: there is nothing before it. */
function firstWithoutDissolve(cut: CutFile) {
  const first = items(cut)[0];
  if (first?.dissolve_s) delete first.dissolve_s;
}

/**
 * Split the item playing at `at` into two items showing the same source, the
 * second starting where the first ends. Refused inside a dissolve or within a
 * frame of a cut. Returns the two ids, or null when `at` already is a cut.
 */
async function splitInPlace(cut: CutFile, ctx: CutEditContext, at: number): Promise<{ first: string; second: string } | null> {
  const time = snap(at);
  const timeline = await ctx.timeline();
  if (
    timeline.items.some((item) => Math.abs(item.start_s - time) < FRAME / 2 || Math.abs(item.start_s + item.duration_s - time) < FRAME / 2)
  )
    return null;
  const hit = timeline.items.find((item) => item.start_s < time && time < item.start_s + item.duration_s);
  if (!hit || !hit.item_id) throw fail(400, `Nothing plays at ${time.toFixed(3)} s to split.`);
  const next = timeline.items[hit.index + 1];
  if (time < hit.start_s + hit.dissolve_s + FRAME || (next && time > next.start_s - FRAME))
    throw fail(400, "A split cannot fall inside a dissolve.");
  const index = indexOf(cut, hit.item_id);
  const item = items(cut)[index];
  const offset = snap(time - hit.start_s);
  let first: Item;
  let second: Item;
  if ("title" in item || "image" in item) {
    first = { ...item, duration_s: offset };
    second = { ...item, id: randomUUID(), duration_s: snap(item.duration_s - offset) };
  } else {
    // Film time inside a retimed item is source time at its speed; a freeze stays with the second part.
    const start = item.in_s ?? 0;
    const speed = item.speed ?? 1;
    if (offset > hit.duration_s - (item.freeze_s ?? 0) - FRAME / 2)
      throw fail(400, "A split cannot fall inside a freeze; shorten freeze_s with update_item instead.");
    const { freeze_s: _freeze, ...head } = item;
    first = { ...head, out_s: snap(start + offset * speed) };
    second = { ...item, id: randomUUID(), in_s: snap(start + offset * speed) };
  }
  delete second.dissolve_s;
  cut.edit!.splice(index, 1, first, second);
  return { first: first.id, second: second.id };
}

export async function splitItem(root: string, projectId: string, at_s: number, base?: string) {
  return editCut(root, projectId, { base, needsEdit: true }, async (cut, ctx) => {
    const made = await splitInPlace(cut, ctx, at_s);
    if (!made) throw fail(400, `${snap(at_s).toFixed(3)} s is already a cut.`);
    return made;
  });
}

/**
 * Split sound clips (cues) and layer clips at a film time, each into two
 * back to back that play on from where the first stopped in the file. The
 * first keeps its fade in, the second its fade out, so the cut itself is
 * seamless. A named clip not playing at that time is refused.
 */
export async function splitClips(
  root: string,
  projectId: string,
  input: { at_s: number; cue_ids?: string[]; clip_ids?: string[] },
  base?: string,
) {
  return editCut(root, projectId, { base }, async (cut, ctx) => {
    const at = snap(input.at_s);
    const timeline = await ctx.timeline();
    const made: Array<{ id: string; from: string }> = [];
    /** The two halves of a clip playing from start for play seconds, or a refusal when at is not inside it. */
    const halves = <T extends { id: string; start_s: number; in_s?: number; duration_s?: number; fade_in_s?: number; fade_out_s?: number }>(
      clip: T,
      play: number,
      still: boolean,
      name: string,
    ): [T, T] => {
      const into = at - clip.start_s;
      if (!(into >= FRAME - 1e-6 && play - into >= FRAME - 1e-6))
        throw fail(400, `${name} is not playing at ${at.toFixed(2)} s, so it cannot be split there.`);
      const first: T = { ...clip, duration_s: into, fade_out_s: 0 };
      const second: T = { ...clip, id: randomUUID(), start_s: at, duration_s: snap(play - into), fade_in_s: 0 };
      // A narration cue's words cannot be split by time; the first part keeps them, and update_cue sets the second's.
      delete (second as { text?: string }).text;
      if (!still) second.in_s = snap((clip.in_s ?? 0) + into);
      made.push({ id: second.id, from: clip.id });
      return [first, second];
    };
    for (const id of input.cue_ids ?? []) {
      const index = cut.cues.findIndex((cue) => cue.id === id);
      const placedCue = timeline.cues.find((cue) => cue.id === id);
      if (index < 0 || !placedCue) throw fail(404, `Cue ${id} is not on the film.`);
      cut.cues.splice(index, 1, ...halves(cut.cues[index], placedCue.play_s, false, `Cue ${placedCue.note || id}`));
    }
    for (const id of input.clip_ids ?? []) {
      const { track, index } = findClip(cut, id);
      const placedClip = timeline.layers.flatMap((layer) => layer.clips).find((clip) => clip.id === id);
      if (!placedClip) throw fail(404, `Layer clip ${id} is not on the film.`);
      cut.layers[track].splice(
        index,
        1,
        ...halves(cut.layers[track][index], placedClip.play_s, placedClip.kind === "image", `Layer clip ${placedClip.note || id}`),
      );
    }
    return { at_s: at, made };
  });
}

/**
 * Set where a shot item starts and ends in its take (`in_s`, `out_s`; null
 * plays to the take's end), or how long a still or title lasts (`duration_s`).
 * The film after it moves with it.
 */
export async function trimItem(
  root: string,
  projectId: string,
  input: { item_id: string; in_s?: number | null; out_s?: number | null; duration_s?: number },
  base?: string,
) {
  return editCut(root, projectId, { base, needsEdit: true }, async (cut, ctx) => {
    const index = indexOf(cut, input.item_id);
    const item = items(cut)[index];
    const was = await ctx.timeline();
    const before = placed(was, input.item_id);
    if ("title" in item || "image" in item) {
      if (input.in_s !== undefined || input.out_s !== undefined)
        throw fail(400, "A still or title has no in_s or out_s; set its duration_s.");
      if (input.duration_s === undefined) throw fail(400, "Send duration_s.");
      item.duration_s = snap(input.duration_s);
    } else {
      if (input.duration_s !== undefined) throw fail(400, "A shot item is trimmed with in_s and out_s.");
      const length = await sourceLength(ctx, cut, input.item_id);
      if (input.in_s !== undefined) {
        if (input.in_s === null || input.in_s === 0) delete item.in_s;
        else item.in_s = snap(input.in_s);
      }
      if (input.out_s !== undefined) {
        if (input.out_s === null) delete item.out_s;
        else item.out_s = snap(input.out_s);
      }
      const start = item.in_s ?? 0;
      const end = item.out_s ?? length ?? Infinity;
      if (length !== null && end > length + FRAME / 2) throw fail(400, `out_s is past the end of the take's ${length.toFixed(2)} s.`);
      if (!(end - start >= FRAME)) throw fail(400, "An item must last at least one frame: out_s after in_s.");
    }
    if (before) {
      // The film after it moves by what the picture after it moved, so cues stay over the pictures they were laid on.
      const now = await ctx.timeline();
      const next = was.items[was.items.indexOf(before) + 1];
      const nextNow = next && placed(now, next.item_id!);
      const delta = next && nextNow ? nextNow.start_s - next.start_s : now.total_s - was.total_s;
      shiftAfter(cut, before.start_s + before.duration_s, delta);
    }
    return { item };
  });
}

/** One cut to move: the item whose end makes it, and where on a cue's file (its own clock) the cut belongs, or a film time. */
export interface CutSnap {
  item_id: string;
  cue_id?: string;
  file_s?: number;
  at_s?: number;
  offset_s?: number;
  fit?: "trim" | "speed";
}

/**
 * Move picture cuts onto beats in one edit: each named item's end goes where
 * its target is on the film (a time on a cue's file, through where that cue
 * plays, or a film time), plus `offset_s` (negative cuts before the word: a
 * J-cut lead). Targets are read before anything moves, and every cue named
 * as a target is held where it is, so a later snap still lands on its word
 * after an earlier one moved the film. `fit: "trim"` moves a shot item's
 * out_s (a still or title its duration_s); `fit: "speed"` keeps its in_s and
 * out_s and plays them faster or slower to fill the new length. The film
 * after each item moves with it; `ripple: false` leaves the cues after it
 * where they are, as for narration laid once over a run of pictures. A snap's
 * own `fit` overrides the call's for that item.
 */
export async function snapCuts(
  root: string,
  projectId: string,
  input: { snaps: CutSnap[]; fit: "trim" | "speed"; ripple: boolean },
  base?: string,
) {
  return editCut(root, projectId, { base, needsEdit: true }, async (cut, ctx) => {
    const first = await ctx.timeline();
    const hold = new Set(input.snaps.flatMap((entry) => (entry.cue_id ? [entry.cue_id] : [])));
    if (new Set(input.snaps.map((entry) => entry.item_id)).size !== input.snaps.length) throw fail(400, "Name each item once.");
    const targets = input.snaps
      .map((entry) => {
        const item = placed(first, entry.item_id);
        if (!item) throw fail(404, `Item ${entry.item_id} is not on the film.`);
        let target: number;
        if (entry.cue_id !== undefined) {
          const cue = first.cues.find((placedCue) => placedCue.id === entry.cue_id);
          if (!cue) throw fail(404, `Cue ${entry.cue_id} is not on the film.`);
          target = cue.start_s - (cue.in_s ?? 0) + (entry.file_s ?? 0);
        } else if (entry.at_s !== undefined) target = entry.at_s;
        else throw fail(400, `Give item ${entry.item_id} a cue_id or an at_s.`);
        return { entry, index: item.index, target: snap(target + (entry.offset_s ?? 0)) };
      })
      .sort((x, y) => x.index - y.index);
    const snapped: Array<Record<string, unknown>> = [];
    for (const { entry, target } of targets) {
      const was = await ctx.timeline();
      const before = placed(was, entry.item_id)!;
      const next = was.items[was.items.indexOf(before) + 1];
      const cutAt = next ? next.start_s : before.start_s + before.duration_s;
      const delta = snap(target - cutAt);
      const length = snap(before.duration_s + delta);
      if (length < FRAME - 1e-6)
        throw fail(400, `${before.label} starts at ${before.start_s.toFixed(2)} s, so its cut cannot move to ${target.toFixed(2)} s.`);
      const item = items(cut)[indexOf(cut, entry.item_id)];
      if (Math.abs(delta) >= FRAME / 2) {
        if ("title" in item || "image" in item) item.duration_s = length;
        else {
          const from = item.in_s ?? 0;
          const speed = item.speed ?? 1;
          const moving = length - (item.freeze_s ?? 0);
          if (moving < FRAME - 1e-6)
            throw fail(
              400,
              `${before.label} holds its last frame for ${item.freeze_s} s, longer than the ${length.toFixed(2)} s it would last; shorten freeze_s with update_item first.`,
            );
          if ((entry.fit ?? input.fit) === "speed") {
            const source = (item.out_s ?? before.source_s ?? from + (before.duration_s - (item.freeze_s ?? 0)) * speed) - from;
            const retimed = Math.round((source / moving) * 10000) / 10000;
            if (retimed < SPEED_RANGE.min || retimed > SPEED_RANGE.max)
              throw fail(
                400,
                `${before.label} would play at ${retimed}x to end at ${target.toFixed(2)} s; speed is ${SPEED_RANGE.min}x to ${SPEED_RANGE.max}x. Trim it instead (fit: "trim").`,
              );
            if (Math.abs(retimed - 1) < 1e-4) delete item.speed;
            else item.speed = retimed;
          } else {
            const out = snap(from + moving * speed);
            if (before.source_s !== null && out > before.source_s + FRAME / 2) {
              throw fail(
                400,
                `${before.label}'s take is ${before.source_s.toFixed(2)} s long, so it cannot run to ${target.toFixed(2)} s from in_s ${from}; fit: "speed" slows it to fill the time, or start it earlier in its take.`,
              );
            }
            item.out_s = out;
          }
        }
      }
      const now = await ctx.timeline();
      const nextNow = next && placed(now, next.item_id!);
      const moved = next && nextNow ? nextNow.start_s - next.start_s : now.total_s - was.total_s;
      if (input.ripple) shiftAfter(cut, before.start_s + before.duration_s, moved, undefined, hold);
      snapped.push({
        item_id: entry.item_id,
        label: before.label,
        cut_was_s: snap(cutAt),
        cut_s: snap(cutAt + moved),
        moved_s: snap(moved),
        ...("title" in item || "image" in item
          ? { duration_s: item.duration_s }
          : (entry.fit ?? input.fit) === "speed"
            ? { speed: item.speed ?? 1 }
            : { out_s: item.out_s }),
      });
    }
    return { snapped, held_cue_ids: [...hold] };
  });
}

/**
 * Remove items, or the stretch of film from `from_s` to `to_s` (split at both
 * ends first), and close the gap. Cues and layer clips after it move up; those
 * that started inside it move to where it began. `cue_ids` and `clip_ids` are
 * taken out in the same step (a selection of several kinds deletes as one
 * undo); they leave no gap, since only the picture is magnetic.
 */
export async function rippleDelete(
  root: string,
  projectId: string,
  input: { item_ids?: string[]; from_s?: number; to_s?: number; cue_ids?: string[]; clip_ids?: string[] },
  base?: string,
) {
  const byRange = input.from_s !== undefined || input.to_s !== undefined;
  const others = !!(input.cue_ids?.length || input.clip_ids?.length);
  if (byRange ? !!input.item_ids?.length : !input.item_ids?.length && !others)
    throw fail(400, "Send item_ids, cue_ids or clip_ids, or from_s and to_s.");
  return editCut(root, projectId, { base, needsEdit: !!input.item_ids?.length || byRange }, async (cut, ctx) => {
    for (const id of input.cue_ids ?? []) if (!cut.cues.some((cue) => cue.id === id)) throw fail(404, `Cue ${id} is not in the cut.`);
    for (const id of input.clip_ids ?? [])
      if (!layerTracks(cut).some(([, clips]) => clips.some((clip) => clip.id === id)))
        throw fail(404, `Layer clip ${id} is not in the cut.`);
    cut.cues = cut.cues.filter((cue) => !input.cue_ids?.includes(cue.id));
    for (const [track, clips] of layerTracks(cut)) cut.layers[track] = clips.filter((clip) => !input.clip_ids?.includes(clip.id));
    const removedOthers = { cues: input.cue_ids ?? [], clips: input.clip_ids ?? [] };
    if (!byRange && !input.item_ids?.length) return { removed: [], ...removedOthers };
    let ids = input.item_ids ?? [];
    if (byRange) {
      if (input.from_s === undefined || input.to_s === undefined || !(input.to_s - input.from_s >= FRAME))
        throw fail(400, "to_s must be at least a frame after from_s.");
      await splitInPlace(cut, ctx, input.from_s);
      await splitInPlace(cut, ctx, input.to_s);
      const timeline = await ctx.timeline();
      const from = snap(input.from_s),
        to = snap(input.to_s);
      ids = timeline.items
        .filter((item) => item.start_s >= from - FRAME / 2 && item.start_s + item.duration_s <= to + FRAME / 2)
        .map((item) => item.item_id!);
      if (!ids.length) throw fail(400, "Nothing plays between those times.");
    }
    for (const id of ids) indexOf(cut, id);
    // From the latest to the earliest, so each removal's place on the film is still as it was read.
    const timeline = await ctx.timeline();
    const order = [...ids].sort((x, y) => (placed(timeline, y)?.start_s ?? -1) - (placed(timeline, x)?.start_s ?? -1));
    for (const id of order) {
      const before = await ctx.timeline();
      const shown = placed(before, id);
      cut.edit!.splice(indexOf(cut, id), 1);
      if (!cut.edit!.length) throw fail(400, "That would leave the cut with nothing in it.");
      firstWithoutDissolve(cut);
      if (shown) {
        const after = await ctx.timeline();
        shiftAfter(cut, shown.start_s + shown.duration_s, after.total_s - before.total_s, shown.start_s);
      }
    }
    return { removed: ids, ...removedOthers };
  });
}

/**
 * Separate shot items' sound from their picture, as CapCut's Separate audio
 * does: each item is muted and its take's sound, over the same stretch, laid
 * on the film as a cue of its bus (dialogue for a shot with a spoken line,
 * else effects) that then moves, trims and levels on its own. With `stems`,
 * the sound is split instead: its clean voice as a dialogue cue and the rest
 * as an effects cue; both need the take's enhance_voice versions first.
 */
export async function separateAudio(root: string, projectId: string, input: { item_ids: string[]; stems?: boolean }, base?: string) {
  return editCut(root, projectId, { base, needsEdit: true }, async (cut, ctx) => {
    const timeline = await ctx.timeline();
    const added: CutCue[] = [];
    for (const id of input.item_ids) {
      const item = items(cut)[indexOf(cut, id)] as Item & { mute?: boolean; voice?: string; gain_db?: number; in_s?: number };
      const shown = placed(timeline, id);
      if (!shown || shown.kind !== "shot" || !shown.path)
        throw fail(400, `Item ${id} is not a shot on the film, so it has no sound to separate.`);
      if ((item as { speed?: number }).speed && (item as { speed?: number }).speed !== 1)
        throw fail(
          400,
          `${shown.label} plays at speed ${(item as { speed?: number }).speed}; a cue plays its file at normal speed, so its sound would drift from the picture. Set speed back to 1 first.`,
        );
      if (item.mute)
        throw fail(
          400,
          `${shown.label} is muted, so its sound is already off the picture and there is nothing to separate. Unmute it with update_item({mute: false}) first, or lay its sound as a cue with add_cue.`,
        );
      if (input.stems) {
        await requireCleanVersion(root, shown.path, "clean");
        await requireCleanVersion(root, shown.path, "effects");
      }
      const placeCue = (kind: CutCue["kind"], voice?: "clean" | "effects"): CutCue => ({
        id: randomUUID(),
        kind,
        path: shown.path!,
        start_s: snap(shown.start_s),
        duration_s: snap(shown.duration_s),
        ...(item.in_s ? { in_s: item.in_s } : {}),
        ...(item.gain_db ? { gain_db: item.gain_db } : {}),
        ...(voice ? { voice } : item.voice && item.voice !== "original" ? { voice: item.voice as "clean" | "effects" } : {}),
        note: `${shown.label}${voice === "clean" ? " · voice" : voice === "effects" ? " · effects" : ""}`,
      });
      if (input.stems) added.push(placeCue("dialogue", "clean"), placeCue("effects", "effects"));
      else added.push(placeCue(shown.sound?.bus === "dialogue" ? "dialogue" : "effects"));
      item.mute = true;
      delete item.voice;
    }
    cut.cues = [...cut.cues, ...added];
    return { cues: added };
  });
}

/**
 * Put new items into the cut before `at_index`, or at the film time `at_s`
 * (splitting the item playing there), else at the end. The film after them
 * moves later by their length.
 */
export async function insertItems(
  root: string,
  projectId: string,
  input: { items: CutItem[]; at_index?: number; at_s?: number },
  base?: string,
) {
  if (input.at_index !== undefined && input.at_s !== undefined) throw fail(400, "Send at_index or at_s, not both.");
  return editCut(root, projectId, { base, needsEdit: true }, async (cut, ctx) => {
    let index = cut.edit!.length;
    let at: number | null = null;
    if (input.at_s !== undefined) {
      await splitInPlace(cut, ctx, input.at_s);
      const timeline = await ctx.timeline();
      at = snap(input.at_s);
      const next = timeline.items.find((item) => item.start_s >= at! - FRAME / 2);
      if (next) index = indexOf(cut, next.item_id!);
    } else if (input.at_index !== undefined) {
      if (input.at_index < 0 || input.at_index > cut.edit!.length) throw fail(400, `at_index must be 0 to ${cut.edit!.length}.`);
      index = input.at_index;
      const timeline = await ctx.timeline();
      const following = cut.edit![index] as Item | undefined;
      at = following ? (placed(timeline, following.id)?.start_s ?? null) : timeline.total_s;
    }
    const before = (await ctx.timeline()).total_s;
    const added = input.items.map((item) => ({ ...item, id: randomUUID() }) as Item);
    cut.edit!.splice(index, 0, ...added);
    firstWithoutDissolve(cut);
    if (at !== null) shiftAfter(cut, at, (await ctx.timeline()).total_s - before);
    return { inserted: added.map((item) => item.id) };
  });
}

/** Move items, in the order given, so the first of them sits at `to_index` in the new order (0 is the start). */
export async function moveItems(root: string, projectId: string, input: { item_ids: string[]; to_index: number }, base?: string) {
  return editCut(root, projectId, { base, needsEdit: true }, (cut) => {
    const moving = input.item_ids.map((id) => items(cut)[indexOf(cut, id)]);
    const rest = items(cut).filter((item) => !input.item_ids.includes(item.id));
    if (input.to_index < 0 || input.to_index > rest.length) throw fail(400, `to_index must be 0 to ${rest.length}.`);
    rest.splice(input.to_index, 0, ...moving);
    cut.edit = rest;
    firstWithoutDissolve(cut);
    return { order: rest.map((item) => item.id) };
  });
}

/**
 * Change an item's sound (`gain_db`, `mute`), its dissolve from the item before, or a title's words. null clears,
 * and so does a dissolve of 0. A dissolve overlaps two items, so changing it moves the film after it like a trim.
 * Several items take the same change as one edit, so one undo takes it back; any item that cannot take it refuses the whole edit.
 */
export async function updateItem(
  root: string,
  projectId: string,
  input: {
    item_ids: string[];
    gain_db?: number | null;
    mute?: boolean | null;
    dissolve_s?: number | null;
    title?: string;
    subtitle?: string | null;
    voice?: "original" | "clean" | "effects" | null;
    speed?: number | null;
    freeze_s?: number | null;
    backdrop?: { color: string } | { image: string } | null;
    fit?: "cover" | "letterbox" | null;
    take?: string | null;
  },
  base?: string,
) {
  return editCut(root, projectId, { base, needsEdit: true }, async (cut, ctx) => {
    const changed: Array<Record<string, unknown>> = [];
    const swaps: Array<Record<string, unknown>> = [];
    for (const itemId of new Set(input.item_ids)) {
      const index = indexOf(cut, itemId);
      const item = items(cut)[index] as Record<string, unknown>;
      const isShot = !("title" in item) && !("image" in item);
      const before = input.dissolve_s !== undefined ? placed(await ctx.timeline(), itemId) : null;
      const named = input.item_ids.length > 1 ? `Item ${itemId}: ` : "";
      const retimed = input.speed !== undefined || input.freeze_s !== undefined || input.take !== undefined;
      if (input.take !== undefined && !isShot) throw fail(400, `${named}Only a shot item plays a take.`);
      if (retimed && !isShot)
        throw fail(400, `${named}Only a shot item plays at a speed or freezes; a still or title is as long as its duration_s.`);
      const was = retimed ? placed(await ctx.timeline(), itemId) : null;
      if ((input.gain_db !== undefined || input.mute !== undefined || input.voice !== undefined) && !isShot)
        throw fail(400, `${named}Only a shot item has its own sound.`);
      if (input.backdrop !== undefined && !isShot) throw fail(400, `${named}Only a shot item can show a backdrop in place of its take.`);
      if (input.fit !== undefined && "title" in item) throw fail(400, `${named}Only a shot or still item has a framing fit.`);
      if ((input.title !== undefined || input.subtitle !== undefined) && !("title" in item))
        throw fail(400, `${named}Only a title item has words.`);
      if (input.dissolve_s && index === 0) throw fail(400, `${named}The first item has nothing to dissolve from.`);
      // Another take of the item's own shot, in place: its in_s, out_s, speed, freeze, sound and grade stay as they are.
      // The swap comes first, so a mute or voice given with it is set on the take the item now plays.
      if (input.take !== undefined) {
        const scan = await scanProject(root);
        let playing: ReturnType<typeof findTake>;
        try {
          playing = findTake(scan, item as { shot?: string; take?: string }, "The item");
        } catch (error) {
          throw fail(400, `${named}${(error as Error).message}`);
        }
        let next: ReturnType<typeof findTake>;
        try {
          next = findTake(scan, { shot: playing.shot.data.id, take: input.take ?? undefined }, "The item");
        } catch (error) {
          throw fail(400, `${named}${(error as Error).message}`);
        }
        item.shot = playing.shot.data.id;
        if (input.take === null) delete item.take;
        else item.take = next.take.path;
        // The mute was set by hand on this item, so it carries to the take it now plays.
        if (item.mute) item.muted_on = next.take.path;
        swaps.push({
          item_id: itemId,
          shot_id: playing.shot.data.id,
          take_was: playing.take.path,
          take: next.take.path,
          current_take: currentTake(playing.shot)?.path === next.take.path,
        });
      }
      // Only a voice or a mute needs the take; a gain, dissolve or backdrop applies to an item whose take is missing too.
      const needsTake = isShot && (input.voice === "clean" || input.voice === "effects" || input.mute === true);
      let take: string | null = null;
      if (needsTake) {
        try {
          take = findTake(await scanProject(root), item as { shot?: string; take?: string }, "The item").take.path;
        } catch (error) {
          throw fail(400, `${named}${(error as Error).message}`);
        }
      }
      if (input.voice === "clean" || input.voice === "effects") await requireCleanVersion(root, take!, input.voice);
      for (const key of ["gain_db", "mute", "dissolve_s", "title", "subtitle", "voice", "backdrop", "fit", "speed", "freeze_s"] as const) {
        const value = input[key];
        if (value === undefined) continue;
        if (
          value === null ||
          value === false ||
          (key === "voice" && value === "original") ||
          (key === "fit" && value === "cover") ||
          (key === "speed" && value === 1) ||
          ((key === "dissolve_s" || key === "freeze_s") && !snap(value as number))
        )
          delete item[key];
        else item[key] = key === "dissolve_s" ? snap(value as number) : value;
      }
      // A mute belongs to the take it was set on: get_cut reports it once the item plays another.
      if (input.mute) item.muted_on = take;
      else if (input.mute !== undefined) delete item.muted_on;
      // A dissolve moves the item's own start and everything after it; a change of length then moves only what follows the item.
      const slid = before ? placed(await ctx.timeline(), itemId)!.start_s - before.start_s : 0;
      if (before) shiftAfter(cut, before.start_s, slid);
      if (was) {
        const now = placed(await ctx.timeline(), itemId)!;
        if (input.take !== undefined && now.source_s !== null && ((item.out_s as number | undefined) ?? 0) > now.source_s + FRAME / 2) {
          throw fail(
            400,
            `${named}${swaps.at(-1)!.take} is ${now.source_s.toFixed(2)} s long, shorter than the item's out_s ${item.out_s}; trim the item first, or pick a longer take.`,
          );
        }
        if (now.duration_s < FRAME)
          throw fail(
            400,
            input.take !== undefined
              ? `${named}The item's in_s is past the end of ${swaps.at(-1)!.take}.`
              : `${named}That speed leaves the item shorter than a frame.`,
          );
        const moved = snap(now.start_s + now.duration_s - was.start_s - was.duration_s);
        shiftAfter(cut, was.start_s + was.duration_s + slid, snap(moved - slid));
        // A swap names how far the film after it moved: nothing when the item keeps its out_s.
        if (input.take !== undefined) swaps.at(-1)!.film_after_moved_s = moved;
      }
      changed.push(item);
    }
    const out = input.item_ids.length === 1 ? { item: changed[0] } : { items: changed };
    return swaps.length ? { ...out, swapped: swaps } : out;
  });
}

// Layers ---------------------------------------------------------------------

type ClipFields = Partial<Omit<CutLayerClip, "id">>;
const CLIP_FIELDS = [
  "path",
  "start_s",
  "in_s",
  "duration_s",
  "x",
  "y",
  "scale",
  "fit",
  "opacity",
  "fade_in_s",
  "fade_out_s",
  "note",
] as const;

/** A layer clip's file must be a video or image in the project. */
async function checkClipFile(root: string, relative: string) {
  let absolute: string;
  try {
    absolute = await resolveProjectPath(root, relative);
    await stat(absolute);
  } catch {
    throw fail(400, `${relative} is not a file in this project.`);
  }
  if (/\.(png|jpe?g|webp)$/i.test(relative)) return;
  const probe = await probeVideoAsync(absolute);
  // An audio file probes with a length too; a picture needs a frame size.
  if (!probe.duration_s || !probe.width) throw fail(400, `${relative} is not a video or image in this project.`);
}

function findClip(cut: CutFile, clipId: string): { track: LayerTrack; index: number } {
  for (const [track, clips] of layerTracks(cut)) {
    const index = clips.findIndex((clip) => clip.id === clipId);
    if (index >= 0) return { track, index };
  }
  throw fail(404, `Layer clip ${clipId} is not in the cut.`);
}

/** The track a clip goes on when none is named: a motion render is a graphic, anything else an overlay. */
export function defaultTrack(relative: string): LayerTrack {
  return relative.startsWith("cut/overlays/") ? "graphics" : "overlay";
}

/**
 * Refuse a clip that would overlap another on its track: one track shows one
 * picture at a time. Lengths are as the timeline places them; a clip that
 * cannot be placed (an image with no duration) is the timeline's issue, not this.
 */
export async function checkTrackFree(root: string, cut: CutFile, track: LayerTrack, clip: CutLayerClip) {
  const span = async (entry: CutLayerClip) => {
    const placed = await placeLayerClip(root, entry, Infinity);
    return "message" in placed ? null : ([entry.start_s, entry.start_s + placed.play_s] as const);
  };
  // Two clips overlap when they share a film frame, as the export shows them; meeting at a rounded time is not overlapping.
  const frames = (times: readonly [number, number]) => times.map(filmFrame);
  const mine = await span(clip);
  if (!mine) return;
  for (const other of cut.layers[track]) {
    if (other.id === clip.id) continue;
    const theirs = await span(other);
    if (theirs && frames(mine)[0] < frames(theirs)[1] && frames(theirs)[0] < frames(mine)[1]) {
      throw fail(
        409,
        `The ${TRACK_NAMES[track]} track already has ${other.path} from ${theirs[0].toFixed(2)} s to ${theirs[1].toFixed(2)} s; one track shows one picture at a time. Move it, shorten it, or use the other track.`,
      );
    }
  }
}

/** Lay a project video or image on a track (by default from what it is, defaultTrack). */
export async function addLayerClip(
  root: string,
  projectId: string,
  input: ClipFields & { path: string; start_s: number; track?: LayerTrack },
  base?: string,
) {
  await checkClipFile(root, input.path);
  return editCut(root, projectId, { base, layersOnly: true }, async (cut) => {
    const track = input.track ?? defaultTrack(input.path);
    const clip: CutLayerClip = { id: randomUUID(), path: input.path, start_s: snap(input.start_s) };
    for (const key of CLIP_FIELDS)
      if (input[key] !== undefined && key !== "path" && key !== "start_s") (clip as Record<string, unknown>)[key] = input[key];
    await checkTrackFree(root, cut, track, clip);
    cut.layers[track].push(clip);
    return { track, clip };
  });
}

/** Change a layer clip's file, times, place, size, opacity or fades, or move it to the other track. null clears an optional field. */
export async function updateLayerClip(
  root: string,
  projectId: string,
  input: { clip_id: string; track?: LayerTrack } & { [K in keyof ClipFields]?: ClipFields[K] | null },
  base?: string,
) {
  if (input.path) await checkClipFile(root, input.path);
  return editCut(root, projectId, { base, layersOnly: true }, async (cut) => {
    const { track, index } = findClip(cut, input.clip_id);
    const clip = cut.layers[track][index] as Record<string, unknown>;
    for (const key of CLIP_FIELDS) {
      const value = input[key];
      if (value === undefined) continue;
      if (value === null) {
        if (key === "path" || key === "start_s") throw fail(400, `${key} cannot be cleared.`);
        delete clip[key];
      } else clip[key] = key === "start_s" ? snap(value as number) : value;
    }
    const target = input.track ?? track;
    await checkTrackFree(root, cut, target, clip as CutLayerClip);
    if (target !== track) {
      cut.layers[track].splice(index, 1);
      cut.layers[target].push(clip as CutLayerClip);
    }
    return { track: target, clip };
  });
}

/** Take a clip off its layer. Its file stays where it is. */
export async function removeLayerClip(root: string, projectId: string, input: { clip_id: string }, base?: string) {
  return editCut(root, projectId, { base, layersOnly: true }, (cut) => {
    const { track, index } = findClip(cut, input.clip_id);
    cut.layers[track].splice(index, 1);
    return { removed: input.clip_id };
  });
}
