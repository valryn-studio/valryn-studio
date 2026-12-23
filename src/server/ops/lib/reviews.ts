import type Database from "better-sqlite3";
import path from "node:path";
import { registeredRoot } from "./projects";
import { pinTake, setFavorite } from "./selections";
import {
  currentTake,
  effectiveFavorite,
  findScannedShot,
  scanProject,
  type ProjectMedia,
  type ScannedEntity,
  type ScannedProject,
} from "../../project-fs/scan";
import type { ShotFile } from "../../project-fs/format";
import { allMedia, mediaId } from "../../project-fs/model";
import { editProject } from "../../project-fs/edit";
import { REVIEW_PASS, reviewPassed, reviewScore, type ReviewBlocker, type ReviewParts } from "../../../media/review";
import { notFound, refused } from "../../errors";

/*
  The film agent's reviews of stills and takes. Valryn judges nothing: it
  checks the parts' shape, weighs them and applies the blocker's cap
  (src/media/review.ts), keeps the review in the file's sidecar, and reports the
  reviews back ranked. A selection (a pinned take, a favorite) changes only
  when the review call asks for it with `select`; never because of a score.
*/

type ReviewInput = Omit<ReviewParts, "blocker"> & { blocker?: ReviewBlocker | null; note: string; select?: boolean };

const isTake = (shot: ScannedEntity<ShotFile>, media: ProjectMedia) =>
  media.kind === "video" && media.path.startsWith(`${shot.path}/takes/`);

/** Whether a file is its owner's selection now: a shot's current take, an asset's favorite, or a file marked favorite. */
function isSelected(scan: ScannedProject, media: ProjectMedia): boolean {
  const shot = scan.scenes.flatMap((scene) => scene.shots).find((entry) => entry.media.includes(media));
  if (shot && isTake(shot, media)) return currentTake(shot)?.path === media.path;
  const asset = [...scan.characters, ...scan.locations, ...scan.objects].find((entry) => entry.media.includes(media));
  if (asset)
    return media.kind === "image"
      ? effectiveFavorite(asset)?.path === media.path
      : asset.data.favorite === path.posix.relative(asset.path, media.path);
  return (media.sidecar as { favorite?: boolean } | null)?.favorite === true;
}

export async function reviewMedia(project: string, id: string, input: ReviewInput, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const projectId = scan.project.id;
  const media = allMedia(scan).find((item) => mediaId(projectId, item) === id || item.path === id);
  if (!media || media.kind === "audio")
    throw notFound("Choose a still or video in this project by its id from list_media or its project-relative path.");
  if (media.kind === "video" && input.motion === undefined)
    throw refused("A video is reviewed with motion as well as faithfulness and look.");
  if (media.kind === "image" && input.motion !== undefined) throw refused("A still has no motion; review it with faithfulness and look.");
  const note = input.note.trim();
  if (!note) throw refused("Write the note: what you saw and why it scored so.");
  const blocker = input.blocker ?? null;
  const score = reviewScore(media.kind, { ...input, blocker });
  // Refused whole, before anything is written, so a failing file is never selected through a review.
  if (input.select === true && !reviewPassed(score)) {
    throw refused(`select: true needs a passing review; this scores ${score}, under ${REVIEW_PASS}. Record it without select.`);
  }
  const review = {
    faithfulness: input.faithfulness,
    look: input.look,
    ...(media.kind === "video" ? { motion: input.motion } : {}),
    blocker,
    score,
    note,
    reviewed_at: new Date().toISOString(),
  };
  const fileId = mediaId(projectId, media);
  editProject(projectId, db).updateSidecar(fileId, { review });
  const result = { media_id: fileId, path: media.path, review: { ...review, passed: reviewPassed(score) } };
  if (input.select === undefined) return result;

  const before = isSelected(scan, media);
  const shot = scan.scenes.flatMap((scene) => scene.shots).find((entry) => entry.media.includes(media));
  if (shot && isTake(shot, media)) {
    const pinned = shot.data.pinned_take === path.posix.relative(shot.path, media.path);
    if (input.select) await pinTake(project, shot.data.id, fileId, db);
    // Unpinning a take hands the shot back to its newest take; a take that is current only by being newest stays so.
    else if (pinned) await pinTake(project, shot.data.id, null, db);
  } else {
    await setFavorite(project, fileId, input.select, db);
  }
  const after = await scanProject(root);
  const now = allMedia(after).find((item) => item.path === media.path);
  const selected = now ? isSelected(after, now) : false;
  return { ...result, selection: { selected, changed: selected !== before } };
}

interface ReviewedFile {
  media_id: string;
  path: string;
  kind: "image" | "video";
  score: number | null;
  passed: boolean | null;
  faithfulness?: number;
  look?: number;
  motion?: number;
  blocker?: string | null;
  note?: string;
  reviewed_at?: string;
  selected: boolean;
}

interface ReviewGroup {
  owner_kind: "character" | "location" | "object" | "shot";
  owner_id: string;
  owner_name: string;
  /** stills and videos of an asset; takes and storyboards of a shot. */
  group: "stills" | "videos" | "takes" | "storyboards";
  /** The files selected now: an asset's favorite, a shot's current take, favorite storyboards. */
  selected: string[];
  selected_score: number | null;
  /** The highest-scoring file that passed, or null. */
  best: string | null;
  unreviewed: number;
  /** A selected file with no review, or one under the pass mark. */
  flag: "selected_unreviewed" | "selected_under_pass" | null;
  files: ReviewedFile[];
}

function fileRow(scan: ScannedProject, projectId: string, media: ProjectMedia): ReviewedFile {
  const review = media.sidecar?.review;
  return {
    media_id: mediaId(projectId, media),
    path: media.path,
    kind: media.kind as "image" | "video",
    score: review?.score ?? null,
    passed: review ? reviewPassed(review.score) : null,
    ...(review
      ? {
          faithfulness: review.faithfulness,
          look: review.look,
          ...(review.motion !== undefined ? { motion: review.motion } : {}),
          blocker: review.blocker,
          note: review.note,
          reviewed_at: review.reviewed_at,
        }
      : {}),
    selected: isSelected(scan, media),
  };
}

function group(
  scan: ScannedProject,
  projectId: string,
  head: Pick<ReviewGroup, "owner_kind" | "owner_id" | "owner_name" | "group">,
  media: ProjectMedia[],
): ReviewGroup | null {
  if (!media.length) return null;
  // Best score first; unreviewed files after, newest first.
  const time = (item: ProjectMedia) => (item.sidecar?.created_at ? Date.parse(item.sidecar.created_at) : item.modifiedMs);
  const files = [...media]
    .sort(
      (a, b) => (b.sidecar?.review?.score ?? -1) - (a.sidecar?.review?.score ?? -1) || time(b) - time(a) || a.path.localeCompare(b.path),
    )
    .map((item) => fileRow(scan, projectId, item));
  const selected = files.filter((file) => file.selected);
  const flag = selected.some((file) => file.score === null)
    ? ("selected_unreviewed" as const)
    : selected.some((file) => file.passed === false)
      ? ("selected_under_pass" as const)
      : null;
  return {
    ...head,
    selected: selected.map((file) => file.media_id),
    selected_score: selected[0]?.score ?? null,
    best: files.find((file) => file.passed)?.media_id ?? null,
    unreviewed: files.filter((file) => file.score === null).length,
    flag,
    files,
  };
}

/** Every still and take grouped by what owns it, each group ranked by score, with what is selected and whether it passed. */
export async function listReviews(
  project: string,
  db: Database.Database,
  options: { owner?: string; kind?: "image" | "video"; passed?: boolean } = {},
) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const projectId = scan.project.id;
  const groups: ReviewGroup[] = [];
  const owner = options.owner;
  const scene = owner ? scan.scenes.find((entry) => entry.data.id === owner) : undefined;
  const ownerShot = owner && !scene ? findScannedShot(scan, owner)?.shot : undefined;
  let found = !owner;
  for (const [kind, assets] of [
    ["character", scan.characters],
    ["location", scan.locations],
    ["object", scan.objects],
  ] as const) {
    for (const asset of assets) {
      if (owner && asset.data.id !== owner) continue;
      found = true;
      const head = { owner_kind: kind, owner_id: asset.data.id, owner_name: asset.data.name };
      groups.push(
        ...[
          group(
            scan,
            projectId,
            { ...head, group: "stills" },
            asset.media.filter((item) => item.kind === "image"),
          ),
          group(
            scan,
            projectId,
            { ...head, group: "videos" },
            asset.media.filter((item) => item.kind === "video"),
          ),
        ].filter((entry): entry is ReviewGroup => entry !== null),
      );
    }
  }
  for (const entry of scan.scenes) {
    for (const shot of entry.shots) {
      if (owner && entry !== scene && shot !== ownerShot) continue;
      found = true;
      const head = {
        owner_kind: "shot" as const,
        owner_id: shot.data.id,
        owner_name: shot.data.description ?? path.posix.basename(shot.path),
      };
      groups.push(
        ...[
          group(
            scan,
            projectId,
            { ...head, group: "takes" },
            shot.media.filter((item) => isTake(shot, item)),
          ),
          group(
            scan,
            projectId,
            { ...head, group: "storyboards" },
            shot.media.filter((item) => item.kind === "image" && item.path.startsWith(`${shot.path}/storyboards/`)),
          ),
        ].filter((item): item is ReviewGroup => item !== null),
      );
    }
  }
  if (!found) throw notFound("Name an asset, scene or shot of this project by its id (a shot also by its folder).");
  // Filters narrow the files listed; each group's selected, best and flag are over all its files.
  const listed = groups
    .filter((item) => !options.kind || item.files[0].kind === options.kind)
    .map((item) =>
      options.passed === undefined ? item : { ...item, files: item.files.filter((file) => (file.passed === true) === options.passed) },
    )
    .filter((item) => item.files.length > 0);
  const files = groups.flatMap((item) => item.files);
  return {
    pass_mark: REVIEW_PASS,
    totals: {
      files: files.length,
      reviewed: files.filter((file) => file.score !== null).length,
      passed: files.filter((file) => file.passed).length,
      flagged_groups: groups.filter((item) => item.flag).length,
    },
    groups: listed,
  };
}
