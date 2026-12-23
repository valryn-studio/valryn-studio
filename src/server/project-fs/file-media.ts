import type Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { editProject } from "./edit";
import type { FolderJobTarget } from "./land";
import { requireProjectModel, type GenerationRecord, type ImageRecord } from "./model";

/*
  Media Valryn makes or receives outside a job — an upload, an extracted audio
  track, a clip with its audio replaced — is staged in the app's media
  directory first, then filed here into its owner's folder beside a sidecar.
  The staged copy goes once the file is in place.
*/

export interface MediaDestination {
  shotId?: string | null;
  assetId?: string | null;
  sceneId?: string | null;
}

export interface FiledMediaMeta {
  name?: string | null;
  original_name?: string | null;
  /** What made it when it is not a render: `upload`, `extract_audio`, `mute_video`, `replace_audio`. */
  prompt_mode?: string | null;
  duration_s?: number | null;
  fps?: number | null;
  width?: number | null;
  height?: number | null;
  has_audio?: boolean | null;
  has_alpha?: boolean | null;
  /** The project-relative file it was made from. */
  parent?: string | null;
  prompt?: string | null;
  model?: string | null;
  seed?: number | null;
  job_id?: string | null;
  origin?: "valryn" | "imported";
}

export type FiledMedia = Omit<GenerationRecord, "path" | "sidecar"> | Omit<ImageRecord, "path" | "sidecar">;

function target(
  db: Database.Database,
  projectId: string,
  kind: "image" | "video" | "audio",
  destination: MediaDestination,
): FolderJobTarget {
  const model = requireProjectModel(projectId, db);
  if (destination.shotId) {
    if (!model.shots.some((shot) => shot.id === destination.shotId))
      throw Object.assign(new Error("Shot not found in this project."), { status: 404 });
    return kind === "video"
      ? { target_id: destination.shotId, target_kind: "shot", subfolder: "takes", role: "take" }
      : kind === "audio"
        ? { target_id: destination.shotId, target_kind: "shot", subfolder: "audio", role: "speech" }
        : { target_id: destination.shotId, target_kind: "shot", subfolder: "storyboards", role: "opening" };
  }
  if (destination.assetId) {
    const asset = model.assets.find((item) => item.id === destination.assetId && item.kind !== "storyboard");
    if (!asset) throw Object.assign(new Error("Asset not found in this project."), { status: 404 });
    const kindOf = asset.kind as "character" | "location" | "object";
    return kind === "video"
      ? { target_id: asset.id, target_kind: kindOf, subfolder: "videos", role: "turnaround" }
      : kind === "audio"
        ? { target_id: asset.id, target_kind: kindOf, subfolder: "audio", role: "speech" }
        : { target_id: asset.id, target_kind: kindOf, subfolder: "images", role: asset.kind === "character" ? "sheet" : "view" };
  }
  if (destination.sceneId && kind === "audio") {
    if (!model.scenes.some((scene) => scene.id === destination.sceneId))
      throw Object.assign(new Error("Scene not found in this project."), { status: 404 });
    return { target_id: destination.sceneId, target_kind: "scene", subfolder: "audio", role: "speech" };
  }
  return {
    target_id: null,
    target_kind: null,
    subfolder: kind === "video" ? "videos" : kind === "audio" ? "audio" : "images",
    role: kind === "video" ? "take" : kind === "audio" ? "speech" : "view",
  };
}

/** File a staged file into the project folder and return it as the libraries list it. */
export function fileStagedMedia(
  projectId: string,
  staged: string,
  kind: "image" | "video" | "audio",
  destination: MediaDestination,
  meta: FiledMediaMeta,
  db: Database.Database = getDb(),
): FiledMedia {
  const settings = Object.fromEntries(
    Object.entries({
      width: meta.width,
      height: meta.height,
      duration_s: meta.duration_s,
      fps: meta.fps,
    }).filter(([, value]) => typeof value === "number"),
  );
  const landed = editProject(projectId, db).land(
    staged,
    target(db, projectId, kind, destination),
    {
      kind,
      settings,
      ...(meta.name ? { name: meta.name } : {}),
      ...(meta.original_name ? { original_name: meta.original_name } : {}),
      ...(meta.prompt_mode ? { prompt_mode: meta.prompt_mode } : {}),
      ...(typeof meta.duration_s === "number" ? { duration_s: meta.duration_s } : {}),
      ...(typeof meta.has_audio === "boolean" ? { has_audio: meta.has_audio } : {}),
      ...(typeof meta.has_alpha === "boolean" ? { has_alpha: meta.has_alpha } : {}),
      ...(meta.parent ? { parent: meta.parent } : {}),
      ...(meta.prompt ? { prompt: meta.prompt } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(typeof meta.seed === "number" ? { seed: meta.seed } : {}),
      ...(meta.job_id ? { job_id: meta.job_id } : {}),
    },
    { move: true, origin: meta.origin ?? "imported" },
  );
  const model = requireProjectModel(projectId, db);
  const record = model.generations.find((item) => item.path === landed.path) ?? model.images.find((item) => item.path === landed.path);
  if (!record) throw new Error("The file was filed but could not be read back.");
  const { path: _path, sidecar: _sidecar, ...view } = record;
  return view;
}
