import crypto from "crypto";
import Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { ReorderError } from "./reorder-error";
import { projectModel, requireProjectModel, type SceneRecord } from "../project-fs/model";
import { editProject } from "../project-fs/edit";

/*
  A scene is a numbered folder under scenes/ with its scene.json; the number
  is its order. Deleting one sends the folder, with its shots and their media,
  to the operating system's Trash.
*/

export interface Scene {
  id: string;
  project_id: string;
  order_index: number;
  name: string;
  /** One line saying what happens in this act. Written, never derived. */
  description: string | null;
  location_asset_id: string | null;
  created_at: string;
}

function view(record: SceneRecord): Scene {
  const { folder: _folder, ...scene } = record;
  return scene;
}

export function listScenes(projectId: string, db?: Database.Database): Scene[] {
  const model = projectModel(projectId, db || getDb());
  return model ? model.scenes.map(view) : [];
}

export function getScene(id: string, projectId: string, db?: Database.Database): Scene | null {
  const scene = projectModel(projectId, db || getDb())?.scenes.find((item) => item.id === id);
  return scene ? view(scene) : null;
}

function locationName(projectId: string, locationAssetId: string | null | undefined, db: Database.Database): string | null {
  if (!locationAssetId) return null;
  const asset = requireProjectModel(projectId, db).assets.find((item) => item.id === locationAssetId && item.kind === "location");
  if (!asset) throw Object.assign(new Error("Location asset not found in this project"), { status: 404 });
  return asset.name;
}

export function createScene(
  projectId: string,
  name: string,
  locationAssetId?: string,
  /** One written line saying what happens in this act. Never derived. */
  description?: string | null,
  db?: Database.Database,
): Scene {
  const targetDb = db || getDb();
  const editor = editProject(projectId, targetDb);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const location = locationName(projectId, locationAssetId, targetDb);
  const folder = editor.numberedFolder("scenes", name, id);
  editor.createEntity(`${folder}/scene.json`, {
    id,
    name,
    ...(description ? { description } : {}),
    ...(location ? { location } : {}),
    created_at: now,
  });
  editor.createFolder(folder, "shots");
  return getScene(id, projectId, targetDb)!;
}

/**
 * Update one scene, scoped to its project.
 *
 * The project id is required rather than decorative: a scene id from one
 * project must never edit a scene in another.
 */
export function updateScene(
  id: string,
  projectId: string,
  data: Partial<Pick<Scene, "name" | "description" | "location_asset_id" | "order_index">>,
  db?: Database.Database,
): boolean {
  const targetDb = db || getDb();
  const scene = getScene(id, projectId, targetDb);
  if (!scene) return false;
  const fields: Record<string, unknown> = {};
  if (data.name !== undefined) fields.name = data.name;
  if (data.description !== undefined) fields.description = data.description ?? undefined;
  if (data.location_asset_id !== undefined) fields.location = locationName(projectId, data.location_asset_id, targetDb) ?? undefined;
  if (Object.keys(fields).length) editProject(projectId, targetDb).patchEntity(id, fields);
  if (data.order_index !== undefined && data.order_index !== scene.order_index) {
    const order = listScenes(projectId, targetDb)
      .map((item) => item.id)
      .filter((sceneId) => sceneId !== id);
    order.splice(Math.max(0, Math.min(order.length, data.order_index)), 0, id);
    reorderScenes(projectId, order, targetDb);
  }
  return true;
}

export interface SceneDeletionImpact {
  shots: number;
  takes: number;
  /** The scene's own music and sound cues, which go to Trash with it. */
  cues: number;
}

/** What deleting a scene would send to Trash with it, so the confirm can say so. */
export function getSceneDeletionImpact(sceneId: string, projectId: string, db?: Database.Database): SceneDeletionImpact | null {
  const model = projectModel(projectId, db || getDb());
  if (!model?.scenes.some((scene) => scene.id === sceneId)) return null;
  const shotIds = new Set(model.shots.filter((shot) => shot.scene_id === sceneId).map((shot) => shot.id));
  return {
    shots: shotIds.size,
    takes: model.generations.filter((item) => item.shot_id && shotIds.has(item.shot_id)).length,
    cues: model.generations.filter((item) => item.scene_id === sceneId).length,
  };
}

/** Send a scene's folder, with its shots and all their media, to the operating system's Trash. */
export function deleteScene(sceneId: string, projectId: string, db?: Database.Database): boolean {
  const editor = editProject(projectId, db || getDb());
  const scene = editor.model.scenes.find((item) => item.id === sceneId);
  if (!scene) return false;
  editor.trash([scene.folder]);
  return true;
}

/** Put the scenes in this order by renumbering their folders. */
export function reorderScenes(projectId: string, sceneIds: string[], db?: Database.Database): boolean {
  const editor = editProject(projectId, db || getDb());
  if (new Set(sceneIds).size !== sceneIds.length) throw new ReorderError("Scene order contains duplicates.");
  const current = editor.model.scenes;
  if (current.length !== sceneIds.length || current.some(({ id }) => !sceneIds.includes(id))) {
    throw new ReorderError("Scene order must contain every scene in this project exactly once.");
  }
  const ordered = sceneIds.map((id) => current.find((scene) => scene.id === id)!);
  editor.renumber(
    "scenes",
    ordered.map((scene) => scene.folder),
    ordered.map((scene) => scene.name),
    ordered.map((scene) => scene.id),
  );
  return true;
}
