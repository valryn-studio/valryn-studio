import path from "node:path";
import { resolveExportDimensions } from "../../../media/dims";
import { probeVideoAsync } from "../../media/probe";
import { cachedProbe } from "../../media/probe-cache";
import { mediaId } from "../model";
import { resolveProjectPath } from "../paths";
import { currentTake, findScannedShot, type ScannedProject, scanProject, SHOT_NOT_FOUND } from "../scan";
import { FPS, itemFrame } from "./clock";
import type { EditItem, EditOptions } from "./types";

/* What an edit resolves to: each item with its take, and the frames it holds on the film. */

/**
 * The shot and take an edit item names: a shot alone is its current take; a
 * take is its media id, its project-relative path, or its path inside the
 * shot (`takes/take-02.mp4`), with or without the shot beside it, or, beside
 * its shot, its file name with or without the extension (`take-02`). Errors say
 * which of these failed, so a cut can be fixed from the message.
 */
export function findTake(scan: ScannedProject, item: { shot?: string; take?: string }, label: string) {
  if (!scan.project) throw new Error("Invalid project folder.");
  const projectId = scan.project.id;
  const shots = scan.scenes.flatMap((entry) => entry.shots);
  if (!item.shot && !item.take) throw new Error(`${label} names a shot, a take, an image or a title.`);
  const shot = item.shot ? findScannedShot(scan, item.shot)?.shot : undefined;
  if (item.shot && !shot)
    throw new Error(`${label}: shot ${item.shot} is not in this project. ${SHOT_NOT_FOUND.slice(SHOT_NOT_FOUND.indexOf("Name"))}`);
  if (!item.take) {
    const take = currentTake(shot!);
    if (!take) throw new Error(`${label}: the shot has no take.`);
    return { shot: shot!, take };
  }
  const named = item.take;
  // A path inside a shot, or a file name, names a take only beside its shot; alone it would match the first shot with that file.
  const fileName = (media: { path: string }) => media.path.slice(media.path.lastIndexOf("/") + 1);
  const matches = (owner: (typeof shots)[number], media: (typeof shots)[number]["media"][number]) =>
    media.kind === "video" &&
    (media.path === named ||
      mediaId(projectId, media) === named ||
      (!!shot &&
        (media.path === `${owner.path}/${named}` || fileName(media) === named || fileName(media).replace(/\.[^.]+$/, "") === named)));
  for (const owner of shot ? [shot] : shots) {
    const take = owner.media.find((media) => matches(owner, media));
    if (take) return { shot: owner, take };
  }
  throw new Error(
    shot
      ? `${label}: ${named} is not a take of this shot (give its id, its path in the project, its path in the shot such as takes/take-01.mp4, or its file name such as take-01).`
      : `${label}: ${named} is not a take in this project (give its id or its path in the project, or name its shot to use a path in the shot).`,
  );
}

/**
 * Every item's place on the film, before anything is encoded: its length, its
 * first and last frame on the film's clock, the dissolves, and which items
 * play on from the sample the one before stopped at.
 */
export async function planEdit(root: string, options: EditOptions) {
  const scan = await scanProject(root);
  if (!scan.project) throw new Error("Invalid project folder.");
  const projectName = scan.project.name;
  const scene = options.scene_id ? scan.scenes.find((entry) => entry.data.id === options.scene_id) : undefined;
  if (options.scene_id && !scene) throw new Error("Scene not found in this project.");
  const frame = options.frame ?? resolveExportDimensions(scan.project.aspect_ratio, "preview");

  // Without an edit list, the edit is every current take in story order, as assemble has always cut it.
  const missingShots: Array<{ scene_name: string; shot_name: string; shot_id: string }> = [];
  let items: EditItem[] = options.edit ?? [];
  if (!options.edit) {
    for (const entry of scan.scenes) {
      if (scene && entry !== scene) continue;
      for (const shot of entry.shots) {
        if (currentTake(shot)) items.push({ shot: shot.data.id });
        else
          missingShots.push({
            scene_name: entry.data.name,
            shot_name: shot.data.description || path.basename(shot.path),
            shot_id: shot.data.id,
          });
      }
    }
    if (missingShots.length && !options.allow_partial) return { missing: missingShots } as const;
  }
  if (!items.length) throw new Error("No takes available to assemble.");

  const resolveTake = (item: { shot?: string; take?: string }, index: number) => findTake(scan, item, `Item ${index + 1}`);

  // Every item's length first, so each is cut to whole frames on the film's own clock.
  type Planned = {
    item: EditItem;
    duration: number;
    dissolve: number;
    take?: ReturnType<typeof resolveTake> & {
      source: string;
      start: number;
      length: number;
      hasAudio: boolean;
      span: number;
      speed: number;
      sourceFps: number | null;
    };
  };
  const planned: Planned[] = [];
  for (const [index, item] of items.entries()) {
    const dissolve = Math.max(0, item.dissolve_s ?? 0);
    if ("title" in item || "image" in item) {
      if (!(item.duration_s > 0 && item.duration_s <= 60))
        throw new Error(`Item ${index + 1}: duration_s must be more than 0 and at most 60.`);
      if ("image" in item && !/\.(png|jpe?g|webp)$/i.test(await resolveProjectPath(root, item.image)))
        throw new Error(`Item ${index + 1}: ${item.image} is not an image.`);
      planned.push({ item, duration: item.duration_s, dissolve });
      continue;
    }
    const resolved = resolveTake(item, index);
    const source = await resolveProjectPath(root, resolved.take.path);
    const probe = await cachedProbe("video", source, probeVideoAsync, (answer) => !!answer.duration_s);
    const length = probe.duration_s || resolved.shot.data.duration_s;
    const start = item.in_s ?? 0;
    const end = item.out_s ?? length;
    if (!(start >= 0 && end > start && end <= length + 0.05)) {
      throw new Error(`Item ${index + 1}: in_s and out_s must lie within the take's ${length.toFixed(2)} s, with out_s after in_s.`);
    }
    // A retimed item plays its span at its speed, then holds its last frame for freeze_s.
    const speed = item.speed ?? 1;
    planned.push({
      item,
      duration: (end - start) / speed + (item.freeze_s ?? 0),
      dissolve,
      take: { ...resolved, source, start, length, hasAudio: !!probe.has_audio, span: end - start, speed, sourceFps: probe.fps },
    });
  }
  if (planned[0].dissolve) throw new Error("The first item has nothing to dissolve from.");
  for (const [index, entry] of planned.entries()) {
    if (index && entry.dissolve >= Math.min(entry.duration, planned[index - 1].duration)) {
      throw new Error(`Item ${index + 1}: dissolve_s must be shorter than it and the item before it.`);
    }
  }

  // Where each item starts on the film's clock, after the dissolves before it.
  const starts: number[] = [];
  let clock = 0;
  for (const [index, entry] of planned.entries()) {
    clock -= entry.dissolve;
    starts[index] = clock;
    clock += entry.duration;
  }
  /*
    Each item's first and last frame are rounded from its place on that clock,
    never from its own length, so rounding cannot build up along a long film:
    the picture ends within half a frame of the plan however many items it has.
  */
  const bounds = planned.map((entry, index) => ({ first: itemFrame(starts[index]), last: itemFrame(starts[index] + entry.duration) }));
  const frames = bounds.map((bound) => bound.last - bound.first);
  const overlap = bounds.map((bound, index) => (index ? bounds[index - 1].last - bound.first : 0));
  for (const [index, count] of frames.entries()) {
    if (overlap[index] + (overlap[index + 1] ?? 0) > count)
      throw new Error(`Item ${index + 1} is shorter than the dissolves into and out of it.`);
  }
  const totalFrames = bounds[bounds.length - 1].last;
  const total = totalFrames / FPS;
  /*
    Where an item plays on from the very sample the item before it stopped at
    (a split take), its sound runs on unbroken; every other edge is faded.
  */
  const soundOf = (index: number) =>
    JSON.stringify([
      options.item_sounds?.[index] ?? null,
      (items[index] as { gain_db?: number; mute?: boolean }).gain_db,
      (items[index] as { mute?: boolean }).mute,
    ]);
  const runsOn = (index: number) => {
    const [before, after] = [planned[index - 1]?.take, planned[index]?.take];
    return (
      !!before &&
      !!after &&
      !planned[index].dissolve &&
      !(items[index - 1] as { freeze_s?: number }).freeze_s &&
      before.source === after.source &&
      before.speed === after.speed &&
      Math.abs(before.start + before.span - after.start) < 0.001 &&
      soundOf(index - 1) === soundOf(index)
    );
  };
  return {
    scan,
    projectName,
    scene,
    frame,
    missingShots,
    items,
    planned,
    starts,
    bounds,
    frames,
    overlap,
    totalFrames,
    total,
    runsOn,
  } as const;
}

export type EditPlan = Exclude<Awaited<ReturnType<typeof planEdit>>, { missing: unknown }>;
