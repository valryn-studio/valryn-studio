import type Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { redactProviderMessage } from "../../providers/redact";
import {
  assetDependencies,
  collectMedia,
  conditioningPaths,
  cutSoundPaths,
  downstreamOf,
  externalDependencies,
  keptBy,
  playedByCut,
  registeredRoot,
  takePlayedByEdit,
} from "./projects";
import { effectiveFavorite, findScannedShot, scanProject, SHOT_NOT_FOUND, type ProjectMedia } from "../../project-fs/scan";
import { allMedia, mediaId } from "../../project-fs/model";
import { deferTrash, editProject, TrashRefusedError } from "../../project-fs/edit";
import { readCut, subtitlePaths } from "../../project-fs/cut";
import { findTake } from "../../project-fs/assembly/plan";
import { exportCompanions } from "../../project-fs/export-series";
import { clearNotesOf } from "../../project-fs/review-notes";
import { resolveProjectPath } from "../../project-fs/paths";
import { MEDIA_EXTENSIONS } from "../../project-fs/format";
import { readOnce } from "../../project-fs/read-once";
import { deleteShot, setPinnedTake } from "../../project/shots";
import { assignCutAudio, unassignGenerations } from "../../project/filing";
import { deleteScene, getSceneDeletionImpact } from "../../project/scenes";
import { deleteAsset, deleteAssetImage, setAssetFavoriteMedia, unassignImageFromAsset } from "../../project/assets";
import { conflict, notFound, refused } from "../../errors";

export async function deleteTake(project: string, shotId: string, takeId: string, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const shot = findScannedShot(scan, shotId)?.shot;
  if (!shot) throw notFound(SHOT_NOT_FOUND);
  shotId = shot.data.id;
  const take = shot.media.find(
    (media) =>
      media.kind === "video" &&
      media.path.startsWith(`${shot.path}/takes/`) &&
      (mediaId(scan.project!.id, media) === takeId || media.path === takeId),
  );
  if (!take) throw notFound("Take does not belong to this shot.");
  const relative = take.path.slice(shot.path.length + 1);
  if (shot.data.pinned_take === relative) throw conflict("Unpin this take before deleting it.");
  assertNotInUse(scan.project.id, db, shotId, take.path);
  editProject(scan.project.id, db).trashMedia([mediaId(scan.project.id, take)]);
  return { deleted: true, shot_id: shotId, take_id: mediaId(scan.project.id, take), path: take.path, destination: "system_trash" };
}

/*
  One storyboard and its sidecar to the OS Trash. Refused while any shot's
  conditioning names it or its shot has queued or running jobs, so no
  selection or pending render is changed by the deletion.
*/
export async function deleteStoryboardImage(project: string, shotId: string, storyboardId: string, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const shots = scan.scenes.flatMap((scene) => scene.shots);
  const shot = findScannedShot(scan, shotId)?.shot;
  if (!shot) throw notFound(SHOT_NOT_FOUND);
  shotId = shot.data.id;
  const storyboard = shot.media.find(
    (media) =>
      media.kind === "image" &&
      media.path.startsWith(`${shot.path}/storyboards/`) &&
      (mediaId(scan.project!.id, media) === storyboardId || media.path === storyboardId),
  );
  if (!storyboard) throw notFound("Storyboard does not belong to this shot.");
  const user = shots.find((entry) => conditioningPaths(entry).includes(storyboard.path));
  if (user) throw conflict(`This storyboard is in the conditioning of ${user.path}. Change that conditioning first.`);
  if (activeJobTargets(scan.project.id, db).has(shotId))
    throw conflict("This shot has queued or running jobs. Cancel or finish them first.");
  assertNotInUse(scan.project.id, db, null, storyboard.path);
  editProject(scan.project.id, db).trashMedia([mediaId(scan.project.id, storyboard)]);
  return {
    deleted: true,
    shot_id: shotId,
    storyboard_id: mediaId(scan.project.id, storyboard),
    path: storyboard.path,
    destination: "system_trash",
  };
}

/** Sound jobs (speech, music, effects, a clean voice, a transcript) never read a shot's conditioning. */
const SOUND_JOBS = new Set(["audio_tts", "audio_generate", "audio_enhance", "audio_transcribe"]);

/** Ids of shots, scenes, and assets that queued or running jobs will write into; with `pictureOnly`, sound jobs are left out. */
function activeJobTargets(projectId: string, db: Database.Database, options: { pictureOnly?: boolean } = {}): Set<string> {
  const rows = db
    .prepare(`SELECT type, params_json FROM jobs WHERE project_id = ? AND status IN ('queued', 'running')`)
    .all(projectId) as Array<{ type: string; params_json: string }>;
  const targets = new Set<string>();
  for (const row of rows) {
    if (options.pictureOnly && SOUND_JOBS.has(row.type)) continue;
    try {
      const params = JSON.parse(row.params_json);
      for (const id of [params?.folder?.target_id, params?.shot_id, params?.scene_id]) if (typeof id === "string") targets.add(id);
    } catch {
      /* A malformed row names no target. */
    }
  }
  return targets;
}

/**
 * Refuse deleting a file a queued or running job still needs: one whose owner
 * (shot, scene or asset) a job writes into, or one a job names among its
 * inputs (a take being upscaled or cut out, a shot's guide speech, an SFX's
 * source). Deleting it would fail that job at dispatch.
 */
function assertNotInUse(projectId: string, db: Database.Database, ownerId: string | null | undefined, relativePath: string): void {
  if (ownerId && activeJobTargets(projectId, db).has(ownerId))
    throw conflict("Its shot, scene or asset has queued or running jobs. Cancel or finish them first.");
  const rows = db.prepare(`SELECT params_json FROM jobs WHERE project_id = ? AND status IN ('queued', 'running')`).all(projectId) as Array<{
    params_json: string;
  }>;
  // A job names a file by its project-relative path, alone or at the end of a stored media path.
  if (rows.some((row) => row.params_json.includes(`"${relativePath}"`) || row.params_json.includes(`/${relativePath}"`))) {
    throw conflict("A queued or running job uses this file. Cancel or finish it first.");
  }
}

/* Same path as Delete in the app: the shot's folder goes to the OS Trash. Refused when something outside depends on it. */
export async function deleteShotFolder(project: string, shotId: string, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const shot = findScannedShot(scan, shotId)?.shot;
  if (!shot) throw notFound(SHOT_NOT_FOUND);
  shotId = shot.data.id;
  if (activeJobTargets(scan.project.id, db).has(shotId))
    throw conflict("This shot has queued or running jobs. Cancel or finish them first.");
  const blocked = await externalDependencies(root, scan, shot.path, new Set([shotId]), "a shot can be deleted");
  if (blocked.length)
    throw conflict(`Something outside this shot depends on it (${blocked.join(", ")}). Remove or delete those first.`, {
      blocked_by: blocked,
    });
  if (!deleteShot(shotId, scan.project.id, db)) throw notFound("Shot not found in this project.");
  return { deleted: true, shot_id: shotId, path: shot.path, media_files: shot.media.length, destination: "system_trash" };
}

export async function deleteSceneFolder(project: string, sceneId: string, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const scene = scan.scenes.find((entry) => entry.data.id === sceneId);
  if (!scene) throw notFound("Scene not found in this project.");
  const active = activeJobTargets(scan.project.id, db);
  if (active.has(sceneId) || scene.shots.some((shot) => active.has(shot.data.id))) {
    throw conflict("This scene has queued or running jobs. Cancel or finish them first.");
  }
  const blocked = await externalDependencies(
    root,
    scan,
    scene.path,
    new Set(scene.shots.map((shot) => shot.data.id)),
    "a scene can be deleted",
  );
  if (blocked.length)
    throw conflict(`Something outside this scene depends on it (${blocked.join(", ")}). Remove or delete those first.`, {
      blocked_by: blocked,
    });
  const impact = getSceneDeletionImpact(sceneId, scan.project.id, db);
  if (!impact || !deleteScene(sceneId, scan.project.id, db)) throw notFound("Scene not found in this project.");
  return {
    deleted: true,
    scene_id: sceneId,
    path: scene.path,
    shots: impact.shots,
    takes: impact.takes,
    cues: impact.cues,
    destination: "system_trash",
  };
}

/* Same path as Delete on an asset in the app: refused while any scene, shot cast, conditioning, or media file depends on it. */
export async function deleteAssetFolder(project: string, assetId: string, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const asset = [...scan.characters, ...scan.locations, ...scan.objects].find((entry) => entry.data.id === assetId);
  if (!asset) throw notFound("Character, location or object not found in this project.");
  if (activeJobTargets(scan.project.id, db).has(assetId))
    throw conflict("This asset has queued or running jobs. Cancel or finish them first.");
  const outside = await externalDependencies(root, scan, asset.path, new Set(), "an asset can be deleted");
  const blocked = [...new Set([...assetDependencies(scan, asset).blocked_by, ...outside])];
  if (blocked.length) {
    throw conflict(`${asset.data.name} is still used by ${blocked.join(", ")}. Remove or delete those first.`, { blocked_by: blocked });
  }
  if (!deleteAsset(assetId, scan.project.id, db)) throw notFound("Character, location or object not found in this project.");
  return { deleted: true, asset_id: assetId, path: asset.path, media_files: asset.media.length, destination: "system_trash" };
}

/** An asset-owned or unassigned still, by media id or project-relative path, with its owner. */
async function projectImage(project: string, imageId: string, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const projectId = scan.project.id;
  const matches = (media: ProjectMedia) => media.kind === "image" && (mediaId(projectId, media) === imageId || media.path === imageId);
  const owner = [...scan.characters, ...scan.locations, ...scan.objects].find((asset) => asset.media.some(matches));
  const image = owner?.media.find(matches) ?? scan.unassigned.find(matches);
  if (!image) throw notFound("Choose a character, location, object or unassigned image in this project.");
  return { scan, projectId, owner, image, id: mediaId(projectId, image) };
}

/* Remove in the app: the still returns to unassigned/images; shots that attached it let go. Nothing is deleted. */
export async function detachImage(project: string, imageId: string, db: Database.Database) {
  const { projectId, owner, image, id } = await projectImage(project, imageId, db);
  if (!owner) throw conflict("This image is already unassigned.");
  if (activeJobTargets(projectId, db).has(owner.data.id))
    throw conflict("This asset has queued or running jobs. Cancel or finish them first.");
  if (!unassignImageFromAsset(id, projectId, db)) throw new Error("This image could not be detached.");
  return { detached: true, image_id: id, from_asset_id: owner.data.id, from_path: image.path, destination: "unassigned/images" };
}

/**
 * Remove in the app: videos and audio leave their shot, asset or scene for
 * unassigned/, as a batch or not at all. Nothing is deleted. Cues and layer
 * clips follow the file, but an edit item finds its take in a shot, so a take
 * the cut plays stays.
 */
export async function unassignMedia(project: string, keys: string[], db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const projectId = scan.project.id;
  const files = allMedia(scan).filter((media) => media.kind !== "image");
  const wanted = new Map(
    keys.map((key) => {
      const media = files.find((item) => item.path === key || mediaId(projectId, item) === key);
      if (!media) throw notFound(`${key} is not a video or audio file in this project. A still is moved out with detach_image.`);
      return [mediaId(projectId, media), media] as const;
    }),
  );
  const leaving = new Set<string>();
  for (const media of wanted.values()) {
    if (media.kind !== "video") continue;
    const played = await takePlayedByEdit(root, scan, media.path, leaving);
    if (played) {
      throw conflict(`The cut plays ${media.path} (${played}). Choose another take there or remove it from the cut first.`, {
        blocked_by: ["cut.json"],
      });
    }
    leaving.add(media.path);
  }
  return { unassigned: unassignGenerations([...wanted.keys()], projectId, db) };
}

/** The longest name a file can be given. */
export const MEDIA_NAME_MAX = 120;

/** Rename in the app: the name in a file's sidecar. The file keeps its path. */
export async function renameMedia(project: string, id: string, name: string, db: Database.Database) {
  const scan = await scanProject(await registeredRoot(project, db));
  if (!scan.project) throw refused("Invalid project.");
  const wanted = name.trim();
  if (!wanted) throw refused("A name cannot be empty.");
  if (wanted.length > MEDIA_NAME_MAX) throw refused(`A name cannot exceed ${MEDIA_NAME_MAX} characters.`);
  const editor = editProject(scan.project.id, db);
  const found = projectMediaEntry(editor, id);
  if (!found) throw notFound("Media file not found in this project.");
  editor.updateSidecar(found.id, { name: wanted });
  return { media_id: found.id, name: wanted };
}

/**
 * Add to cut in the app: unassigned audio moves into cut/audio/ (or a sorting
 * folder inside it), and audio already in the cut may move between its
 * folders. With remove, cut audio returns to unassigned/audio/. Cues in
 * cut.json that play a moved file follow it in the same step.
 */
export async function assignCutAudioFiles(
  project: string,
  input: { media_ids: string[]; folder?: string; remove?: boolean },
  db: Database.Database,
) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const projectId = scan.project.id;
  const audio = [...scan.unassigned, ...scan.cut].filter((media) => media.kind === "audio");
  const ids = input.media_ids.map((key) => {
    const media = audio.find((item) => item.path === key || mediaId(projectId, item) === key);
    if (!media) throw refused(`${key} is not unassigned or cut audio in this project. Audio another folder owns stays there.`);
    return { id: mediaId(projectId, media), path: media.path, in_cut: scan.cut.includes(media) };
  });
  if (input.remove) {
    if (input.folder) throw refused("folder applies when adding, not with remove.");
    const outside = ids.find((item) => !item.in_cut);
    if (outside) throw refused(`${outside.path} is not in the cut.`);
    unassignGenerations(
      ids.map((item) => item.id),
      projectId,
      db,
    );
    const after = await scanProject(root);
    return {
      removed: ids.map((item) => ({
        id: item.id,
        from: item.path,
        to: after.unassigned.find((media) => mediaId(projectId, media) === item.id)?.path ?? null,
      })),
    };
  }
  return {
    moved: assignCutAudio(
      projectId,
      ids.map((item) => item.id),
      db,
      input.folder,
    ),
  };
}

/* Delete in the app: one still and its sidecar to the OS Trash. Refused while a shot's conditioning names it. */
export async function deleteImage(project: string, imageId: string, db: Database.Database) {
  const { scan, projectId, owner, image, id } = await projectImage(project, imageId, db);
  const user = scan.scenes.flatMap((scene) => scene.shots).find((entry) => conditioningPaths(entry).includes(image.path));
  if (user) throw conflict(`This image is in the conditioning of ${user.path}. Change that conditioning first.`);
  if (owner && activeJobTargets(projectId, db).has(owner.data.id))
    throw conflict("This asset has queued or running jobs. Cancel or finish them first.");
  assertNotInUse(projectId, db, null, image.path);
  if (!deleteAssetImage(id, projectId, db)) throw new Error("This image could not be moved to Trash.");
  return { deleted: true, image_id: id, path: image.path, destination: "system_trash" };
}

export async function pinTake(project: string, shotId: string, takeId: string | null, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const shot = findScannedShot(scan, shotId)?.shot;
  if (!shot) throw notFound(SHOT_NOT_FOUND);
  shotId = shot.data.id;
  // A take is named as a cut item names one: media id, project path, path in the shot, or file name.
  let take: ProjectMedia | null = null;
  if (takeId !== null) {
    try {
      take = findTake(scan, { shot: shotId, take: takeId }, "The shot").take;
    } catch {
      take = null;
    }
    if (take && !take.path.startsWith(`${shot.path}/takes/`)) take = null;
  }
  if (takeId !== null && !take)
    throw notFound(
      `${takeId} is not a take of this shot: give its media id, its project path, its path in the shot (takes/take-02.mp4) or its file name (take-02).`,
    );
  setPinnedTake(shotId, take ? mediaId(scan.project.id, take) : null, db, scan.project.id);
  return { shot_id: shotId, take_id: take ? mediaId(scan.project.id, take) : null };
}

/*
  Favorite in the app, for any still, video or audio file. An asset's still or
  video becomes its favorite (owner file); any other file, such as a shot's
  storyboard, a speech clip or an unassigned still, is marked in its sidecar,
  which is what makes a speech clip its shot's current one. A shot's take is
  chosen with pin_take instead.
*/
export async function setFavorite(project: string, id: string, favorite: boolean, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const projectId = scan.project.id;
  const matches = (media: ProjectMedia) => mediaId(projectId, media) === id || media.path === id;
  const media = allMedia(scan).find(matches);
  if (!media || scan.exports.includes(media))
    throw notFound("Choose a still, video or audio file in this project by its id from list_media or its project-relative path.");
  const shot = scan.scenes.flatMap((scene) => scene.shots).find((entry) => entry.media.includes(media));
  if (shot && media.kind === "video" && media.path.startsWith(`${shot.path}/takes/`)) throw refused("A take is chosen with pin_take.");
  const owner = [...scan.characters, ...scan.locations, ...scan.objects].find((asset) => asset.media.includes(media));
  if (owner && media.kind !== "audio") setAssetFavoriteMedia(owner.data.id, mediaId(projectId, media), media.kind, favorite, db, projectId);
  else editProject(projectId, db).updateSidecar(mediaId(projectId, media), { favorite: favorite ? true : undefined });
  return { media_id: mediaId(projectId, media), favorite };
}

/** Rename or relabel a designed voice in voices/. Its sample, transcript and description stay as they are. */
export async function labelVoice(
  project: string,
  voice: string,
  labels: { name?: string | null; sex?: string | null; age?: string | null },
  db: Database.Database,
) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const media = scan.voices.find((media) => media.kind === "audio" && (media.path === voice || mediaId(scan.project!.id, media) === voice));
  if (!media) throw notFound("Choose a voice from list_voices: its qwen_voice.reference_audio path.");
  const settings: Record<string, unknown> = { ...(media.sidecar?.settings ?? {}) };
  for (const [field, value] of [
    ["voice_name", labels.name],
    ["voice_sex", labels.sex],
    ["voice_age", labels.age],
  ] as const) {
    if (value === undefined) continue;
    const text = value?.trim();
    if (text) settings[field] = text;
    else delete settings[field];
  }
  editProject(scan.project.id, db).updateSidecar(mediaId(scan.project.id, media), { settings });
  return {
    reference_audio: media.path,
    name: settings.voice_name ?? null,
    sex: settings.voice_sex ?? null,
    age: settings.voice_age ?? null,
  };
}

/** A project media file by id or project-relative path, from the app's own model. */
function projectMediaEntry(editor: ReturnType<typeof editProject>, id: string) {
  const byId = editor.model.media.get(id);
  if (byId) return { id, entry: byId };
  for (const [key, entry] of editor.model.media) if (entry.path === id) return { id: key, entry };
  return null;
}

/*
  Delete in the app: one audio file and its sidecar to the OS Trash. A voice
  that a character or the project speaks in is refused, as is a file the cut
  plays: a cue's source, or the clean or effects version of a clip or cue.
*/
export async function deleteAudio(project: string, audioId: string, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const editor = editProject(scan.project.id, db);
  const found = projectMediaEntry(editor, audioId);
  if (!found || found.entry.kind !== "audio" || found.entry.path.startsWith("exports/")) {
    throw notFound("Choose an audio file in this project by id or project-relative path.");
  }
  const path = found.entry.path;
  const speaks = (voice: unknown) =>
    !!voice && typeof voice === "object" && (voice as { reference_audio?: string }).reference_audio === path;
  const speaker = scan.characters.find((character) => speaks(character.data.qwen_voice));
  if (speaker) throw conflict(`${speaker.data.name} speaks in this voice. Change their qwen_voice first.`);
  if (speaks(scan.project.narrator)) throw conflict("This is the project's narrator. Change it in valryn.json first.");
  if ((await cutSoundPaths(root, scan, "its audio can be deleted")).paths.has(path)) {
    throw conflict(
      "The cut plays this file (get_cut shows it as a source, sound path, clean_path or effects_path). Remove that cue or item first.",
    );
  }
  const owner =
    scan.scenes.flatMap((scene) => scene.shots).find((shot) => shot.media.some((media) => media.path === path))?.data.id ??
    scan.scenes.find((scene) => scene.media.some((media) => media.path === path))?.data.id ??
    [...scan.characters, ...scan.locations, ...scan.objects].find((asset) => asset.media.some((media) => media.path === path))?.data.id;
  assertNotInUse(scan.project.id, db, owner, path);
  editor.trashMedia([found.id]);
  return { deleted: true, audio_id: found.id, path, destination: "system_trash" };
}

/*
  One finished export in exports/ and its sidecar to the OS Trash, with what
  travels with it: its delivery copies and the .srt written beside it (kept
  while the cut shows that .srt). Refused while a file made from it exists or
  a queued or running job uses it.
*/
export async function deleteExport(
  project: string,
  exportId: string,
  db: Database.Database,
  options: { ignoreDownstream?: Set<string> } = {},
) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const media = scan.exports.find((media) => media.path === exportId || mediaId(scan.project!.id, media) === exportId);
  if (!media) throw notFound("Choose a file in exports/ by id or project-relative path.");
  const shown = await readCut(root).then(
    ({ cut }) => subtitlePaths(cut),
    () => [],
  );
  const companions = await exportCompanions(root, scan, media, shown);
  const going = [media.path, ...companions];
  const blocked = downstreamOf(scan, going, new Set([...going, ...(options.ignoreDownstream ?? [])]));
  if (blocked.length) throw conflict(`${blocked[0]} was made from this file. Delete ${blocked.join(", ")} first.`, { blocked_by: blocked });
  for (const file of going) assertNotInUse(scan.project.id, db, null, file);
  editProject(scan.project.id, db).trashFiles(going);
  return {
    deleted: true,
    export_id: mediaId(scan.project.id, media),
    path: media.path,
    ...(companions.length ? { with: companions } : {}),
    destination: "system_trash",
  };
}

/*
  Delete in the app, for any one media file: it and its sidecar go to the OS
  Trash, with the refusals of its kind. A take must be unpinned first; a
  storyboard, still or video that a shot's conditioning names is refused, as is
  one whose shot or asset has queued or running jobs; a voice someone speaks
  in is refused, and so is anything the cut plays or a file in use was made
  from. Folders
  (shots, scenes, assets) have their own tools.
*/
export async function deleteMedia(project: string, id: string, db: Database.Database, options: { ignoreDownstream?: Set<string> } = {}) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const projectId = scan.project.id;
  const matches = (media: ProjectMedia) => media.path === id || mediaId(projectId, media) === id;
  if (scan.exports.some(matches)) return deleteExport(project, id, db, options);
  // An export that is not media (subtitles, a zip) is named by its path; the subtitles the cut shows stay.
  if (
    /^exports\/[^/]+\.(srt|zip)$/i.test(id) &&
    (await resolveProjectPath(root, id).then(
      () => true,
      () => false,
    ))
  ) {
    if (
      await readCut(root).then(
        ({ cut }) => subtitlePaths(cut).includes(id),
        () => false,
      )
    )
      throw conflict("cut.json shows these subtitles. Choose others with set_subtitles first.");
    editProject(projectId, db).trashFiles([id]);
    return { deleted: true, media_id: id, path: id, destination: "system_trash" };
  }
  const target = allMedia(scan).find(matches);
  if (target) {
    // Leaf-first chain guard: refuse while any downstream file exists (selected or not), unless already accepted in this batch.
    const blocked = downstreamOf(scan, [target.path], options.ignoreDownstream);
    if (blocked.length) {
      throw conflict(`${blocked[0]} was made from this file. Delete ${blocked.join(", ")} first.`, { blocked_by: blocked });
    }
    const user = scan.scenes.flatMap((scene) => scene.shots).find((entry) => conditioningPaths(entry).includes(target.path));
    if (user) throw conflict(`This file is in the conditioning of ${user.path}. Change that conditioning first.`);
    const faceOwner = scan.characters.find((character) => character.data.face_source === target.path);
    if (faceOwner) {
      throw conflict(`${faceOwner.data.name} uses this image as face_source. Clear face_source first.`, { blocked_by: [faceOwner.path] });
    }
    const keeper = await keptBy(root, scan, target.path, "media can be deleted");
    if (keeper && !options.ignoreDownstream?.has(keeper)) {
      throw conflict(`${keeper} was made from this file and is in use. Delete or replace ${keeper} first.`, { blocked_by: [keeper] });
    }
    const played = await playedByCut(root, scan, target.path, options.ignoreDownstream);
    if (played) {
      throw conflict(`The cut plays this file (${played}). Choose another take there or remove it from the cut first.`, {
        blocked_by: ["cut.json"],
      });
    }
  }
  const shots = scan.scenes.flatMap((scene) => scene.shots);
  for (const shot of shots) {
    const media = shot.media.find(matches);
    if (!media) continue;
    if (media.kind === "video" && media.path.startsWith(`${shot.path}/takes/`)) return deleteTake(project, shot.data.id, id, db);
    if (media.kind === "image" && media.path.startsWith(`${shot.path}/storyboards/`))
      return deleteStoryboardImage(project, shot.data.id, id, db);
  }
  const media = allMedia(scan).find(matches);
  if (!media)
    throw notFound(
      "Choose a media file in this project by its id from list_media or its project-relative path. Use delete_shot, delete_scene or delete_asset for folders.",
    );
  if (media.kind === "audio") return deleteAudio(project, id, db);
  // A motion render in cut/overlays/ is outside the media model, so it goes by path.
  if (scan.overlays.includes(media)) {
    assertNotInUse(projectId, db, undefined, media.path);
    editProject(projectId, db).trashFiles([media.path]);
    return { deleted: true, media_id: mediaId(projectId, media), path: media.path, destination: "system_trash" };
  }
  const assets = [...scan.characters, ...scan.locations, ...scan.objects];
  const asset = assets.find((entry) => entry.media.includes(media));
  if (media.kind === "image" && (asset || scan.unassigned.includes(media))) return deleteImage(project, id, db);
  // Any other still or video: an asset's turnaround, an unassigned clip, a frame
  // extracted into a shot's or scene's own folder.
  const owner =
    asset?.data.id ??
    shots.find((entry) => entry.media.includes(media))?.data.id ??
    scan.scenes.find((scene) => scene.media.includes(media))?.data.id;
  assertNotInUse(projectId, db, owner, media.path);
  editProject(projectId, db).trashMedia([mediaId(projectId, media)]);
  return { deleted: true, media_id: mediaId(projectId, media), path: media.path, destination: "system_trash" };
}

/**
 * After a delete: the review notes that go with the films it took (`clearNotesOf`).
 * The films are already in the Trash, so notes that cannot be changed are said, never thrown.
 */
export async function clearDeletedNotes(
  project: string,
  results: Array<Record<string, unknown>>,
  unfinished: boolean,
  db: Database.Database,
): Promise<{ notes_deleted?: number; notes_error?: string }> {
  const films = results
    .flatMap((result) => [result.path, ...(Array.isArray(result.with) ? result.with : [])])
    .filter((path): path is string => typeof path === "string" && path.startsWith("exports/"));
  if (!films.length) return {};
  try {
    const root = await registeredRoot(project, db);
    const deleted = await clearNotesOf(root, (await scanProject(root)).project!.id, films, unfinished);
    return deleted ? { notes_deleted: deleted } : {};
  } catch (error) {
    return { notes_error: redactProviderMessage((error as Error).message) };
  }
}

/**
 * Several files the user confirmed, each checked and refused on its own, then
 * the accepted ones sent to the OS Trash together in one call. A file the
 * Trash refused stays listed and is reported as not deleted.
 *
 * `dryRun` answers "what would this remove" with the same checks and nothing
 * moved: each delete's only write is its trash, which `deferTrash` collects
 * instead of performing, and a dry run never sends the collection on. Nothing
 * moves until every file is checked, so the checks share one reading of the
 * project: read again per file, a large one took a second each.
 */
export async function deleteMediaBatch(project: string, ids: string[], db: Database.Database, options: { dryRun?: boolean } = {}) {
  return readOnce(() => deleteBatch(project, ids, db, options));
}

async function deleteBatch(project: string, ids: string[], db: Database.Database, options: { dryRun?: boolean }) {
  const uniqueIds = [...new Set(ids)];
  // Sort requested ids leaf-first (downstream children before upstream parents) so a full chain
  // succeeds in any order ([1,2,3,4,5] or [5,4,3,2,1]) and a refused leaf blocks its ancestors.
  let orderedIds = uniqueIds;
  try {
    const root = await registeredRoot(project, db);
    const scan = await scanProject(root);
    if (scan.project) {
      const projectId = scan.project.id;
      const mediaList = allMedia(scan);
      const { sources } = collectMedia(scan);
      const pathToId = new Map<string, string>();
      const idToPath = new Map<string, string>();
      for (const id of uniqueIds) {
        const match = mediaList.find((media) => media.path === id || mediaId(projectId, media) === id);
        if (match) {
          pathToId.set(match.path, id);
          idToPath.set(id, match.path);
        }
      }
      const childrenInBatch = new Map<string, string[]>();
      for (const [childPath, parents] of sources) {
        const childId = pathToId.get(childPath);
        if (!childId) continue;
        for (const parentPath of parents) {
          const parentId = pathToId.get(parentPath);
          if (!parentId || parentId === childId) continue;
          let list = childrenInBatch.get(parentId);
          if (!list) childrenInBatch.set(parentId, (list = []));
          if (!list.includes(childId)) list.push(childId);
        }
      }
      const visited = new Set<string>();
      const leafFirst: string[] = [];
      const visit = (id: string) => {
        if (visited.has(id)) return;
        visited.add(id);
        for (const childId of childrenInBatch.get(id) ?? []) visit(childId);
        leafFirst.push(id);
      };
      for (const id of uniqueIds) visit(id);
      orderedIds = leafFirst;
    }
  } catch {
    // Fall back to caller order if project scan fails; deleteMedia will report the error.
  }

  const resultsById = new Map<string, { deleted: boolean; media_id: string } & Record<string, unknown>>();
  const accepted: Array<{ result: { deleted: boolean; media_id: string } & Record<string, unknown>; paths: string[] }> = [];
  const acceptedPaths = new Set<string>();
  for (const id of orderedIds) {
    const paths = new Set<string>();
    try {
      const result = {
        media_id: id,
        ...(await deferTrash(paths, () => deleteMedia(project, id, db, { ignoreDownstream: acceptedPaths }))),
      };
      resultsById.set(id, result);
      accepted.push({ result, paths: [...paths] });
      for (const entry of paths) acceptedPaths.add(entry);
      if (typeof result.path === "string") acceptedPaths.add(result.path);
    } catch (error) {
      const data = (error as { data?: { blocked_by?: string[] } }).data;
      resultsById.set(id, {
        deleted: false,
        media_id: id,
        reason: redactProviderMessage((error as Error).message) || "Could not delete.",
        ...(data?.blocked_by ? { blocked_by: data.blocked_by } : {}),
      });
    }
  }
  const results = uniqueIds.map((id) => resultsById.get(id)!);
  if (options.dryRun) {
    const preview: Array<{ would_delete: boolean; media_id: string } & Record<string, unknown>> = results.map(
      ({ deleted, destination: _destination, ...rest }) => ({ ...rest, media_id: rest.media_id, would_delete: deleted }),
    );
    return {
      dry_run: true,
      would_delete: preview.filter((result) => result.would_delete).length,
      refused: preview.filter((result) => !result.would_delete).length,
      results: preview,
    };
  }
  const all = accepted.flatMap((item) => item.paths);
  if (all.length) {
    const scan = await scanProject(await registeredRoot(project, db));
    const editor = editProject(scan.project!.id, db);
    // Survivors are reported per file below, each with the reason the Trash gave.
    let told = new Map<string, string | null>();
    try {
      editor.trashFiles(all);
    } catch (error) {
      if (!(error instanceof TrashRefusedError)) throw error;
      told = error.reasons;
    }
    for (const { result, paths } of accepted) {
      const stuck = paths
        // Only media has a sidecar: film.srt's name leads to film.json, which is the film's.
        .flatMap((relative) =>
          posix.extname(relative).toLowerCase() in MEDIA_EXTENSIONS ? [relative, editor.sidecarPath(relative)] : [relative],
        )
        .filter((relative) => existsSync(editor.abs(relative)));
      if (stuck.length) {
        const why = stuck.map((relative) => told.get(relative)).find(Boolean);
        Object.assign(result, {
          deleted: false,
          reason: `The operating system Trash refused it${why ? `: ${redactProviderMessage(why).replace(/\.$/, "")}` : ""}. It stays listed.`,
        });
        delete result.destination;
      }
    }
  }
  return {
    deleted: results.filter((result) => result.deleted).length,
    refused: results.filter((result) => !result.deleted).length,
    results,
  };
}

type Conditioning =
  { mode: "start"; start: string } | { mode: "start_end"; start: string; end: string } | { mode: "references"; references: string[] };

/*
  The agent's explicit choice of what a take renders from, the same as editing
  the shot's `conditioning`, but checked first: every asset name must be a
  character, location or object with a favorite still, and every path a media
  file in the project (relative to the shot folder or the project). Refused
  while the shot has queued or running picture jobs (takes, storyboards),
  which hold the old inputs; sound jobs never read conditioning, so a line
  still rendering does not hold it.
*/
export async function setConditioning(project: string, shotId: string, conditioning: Conditioning | null, db: Database.Database) {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused("Invalid project.");
  const shot = findScannedShot(scan, shotId)?.shot;
  if (!shot) throw notFound(SHOT_NOT_FOUND);
  shotId = shot.data.id;
  if (activeJobTargets(scan.project.id, db, { pictureOnly: true }).has(shotId))
    throw conflict("This shot has queued or running takes or storyboards. Cancel or finish them first.");
  const all = allMedia(scan);
  const assets = [...scan.characters, ...scan.locations, ...scan.objects];
  const file = (value: string, kinds: Array<ProjectMedia["kind"]>) => {
    const found = all.find(
      (media) => kinds.includes(media.kind) && (media.path === posix.normalize(posix.join(shot.path, value)) || media.path === value),
    );
    if (!found)
      throw refused(
        `${value} is not ${kinds.length === 1 ? "an image" : "a media file"} in this project (paths are relative to the shot folder or the project).`,
      );
  };
  if (conditioning?.mode === "references") {
    for (const reference of conditioning.references) {
      const asset = assets.find((entry) => entry.data.name === reference);
      if (asset) {
        if (!effectiveFavorite(asset)) throw refused(`${reference} has no favorite still. Choose one, or name a file instead.`);
        continue;
      }
      file(reference, ["image", "video", "audio"]);
    }
  } else if (conditioning) {
    file(conditioning.start, ["image"]);
    if (conditioning.mode === "start_end") file(conditioning.end, ["image"]);
  }
  editProject(scan.project.id, db).patchEntity(shotId, { conditioning: conditioning ?? undefined });
  return { shot_id: shotId, conditioning };
}
