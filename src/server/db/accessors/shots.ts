import crypto from "crypto";
import path from "path";
import Database from "better-sqlite3";
import { compareFavoriteMedia } from "./cursor";
import { getDb } from "../connection";
import { ROLE_ORDER } from "../../../media/roles";
import { clampDuration, DEFAULT_DURATION_S } from "../../comfy/dims";
import { ReorderError } from "./reorder-error";
import { characterVoiceId } from "../../queue/speech-voice";
import {
  INTENT_EXTRAS, modelOwning, projectModel, requireProjectModel,
  type GenerationRecord, type ProjectModel, type ShotRecord,
} from "../../project-fs/model";
import { editProject, type ProjectEditor } from "../../project-fs/edit";
import { shotFileFields, shotState, type ShotConditioningState } from "../../project-fs/shot-file";

/*
  A shot is a numbered folder under its scene's shots/, described by shot.json;
  its takes, storyboards, and speech are the files in that folder. Everything
  here reads the project folder and writes shot.json or moves files — there is
  no other copy of a shot.
*/

export type ShotMode = "T2VA" | "I2VA" | "FL2VA" | "L2VA" | "Ref2VA";
/**
 * Where a shot is in the pipeline — and nothing else.
 *
 * `done` when it has a take, `queued`/`running` while a render for it is in the
 * queue, otherwise `ready`. There is no "blocked": what genuinely cannot render
 * is refused by the queue when generate is pressed, with the reason.
 */
export type ShotStatus = "ready" | "queued" | "running" | "done" | "failed";

export interface Shot {
  id: string;
  project_id: string;
  scene_id: string;
  order_index: number;
  mode: ShotMode;
  duration_s: number;
  intent_json: string | null;
  prompt_json: string | null;
  /** One line saying what the shot is, for the spine. Written, never derived. */
  description: string | null;
  prompt_override: string | null;
  /** The pinned take (shot.json `pinned_take`), by media id. */
  pinned_take_id: string | null;
  status: ShotStatus;
  created_at: string;
  updated_at: string;
  scene_name?: string | null;
  scene_order_index?: number | null;
  /** 1-based rank among siblings — what the UI calls this act and this shot. */
  scene_number?: number | null;
  shot_number?: number | null;
  /** The shot's folder in the project, whose number is the one its script and file names use. */
  folder?: string;
}

export interface ShotIntent {
  action: string;
  avoid?: string;
  shot_size?: "close-up" | "medium" | "medium-wide" | "wide" | "over-the-shoulder" | "full body";
  camera?: {
    motion: string;
    amplitude?: "Auto" | "small" | "large" | null;
    speed?: "Auto" | "slow" | "fast" | null;
  };
  transition?: string;
  dialogue?: Array<{ speaker: string; language: string; text: string }>;
  /** Audio-only add-on. It is intentionally excluded from video prompt emission. */
  narration?: { text: string; language?: string; voice_id?: string };
  soundscape?: string;
  audio_events?: Array<{ at_s: number; event: string }>;
  music?: string;
  /**
   * The opening and closing stills for the frame-anchored modes, as stored
   * project media paths. They are kept in shot.json as `conditioning`.
   */
  frame_anchors?: { start?: string | null; end?: string | null };
  /**
   * What the shot's opening and closing stills show (shot.json
   * `storyboard_plan`). An authored `first_prompt` / `last_prompt` replaces the
   * drafted storyboard prompt byte-for-byte. `continues_previous` means the
   * opening frame is the previous shot's closing frame.
   */
  storyboards?: {
    first?: string;
    last?: string;
    continues_previous?: boolean;
    first_prompt?: string;
    last_prompt?: string;
  };
}

export interface ShotMediaReference {
  shot_id: string;
  ref_kind: "image" | "video" | "audio";
  ref_id: string | null;
  file_path: string;
  label: string | null;
  created_at: string;
}

export interface ShotWithMeta extends Shot {
  intent: ShotIntent;
  /** Who and what is in the shot, by asset id: the cast its file names, whatever it renders from. */
  cast_ids: string[];
  /** What the shot renders with: its cast's stills, or only a storyboard. Not who is in it. */
  attached_assets: ResolvedAttachment[];
  attached_references?: ShotMediaReference[];
  current_take?: {
    id: string;
    file_path: string;
    thumb_path: string | null;
    modified_ms?: number;
    media_kind: string;
    fps: number;
    duration_s: number;
  } | null;
  /** The storyboard still: the favorite opening frame, else the newest one. */
  opening_storyboard?: {
    id: string;
    file_path: string;
    modified_ms?: number;
    width: number | null;
    height: number | null;
    is_favorite: boolean;
  } | null;
  /** Every opening storyboard in the shot's folder, in file order (opening, opening-02, ...); never a closing frame. */
  storyboards?: Array<{ id: string; file_path: string; is_favorite: boolean }>;
  /** Every video take of the shot, oldest first. */
  takes?: Array<{ id: string; file_path: string; thumb_path: string | null }>;
  take_count: number;
}

export interface ResolvedAttachment {
  asset_id: string;
  asset_name: string;
  asset_kind: string;
  asset_image_id: string | null;
  /** The framing this attachment contributes, or null when it is the whole asset. */
  role: string | null;
  image_path: string | null;
  /** Pictures this attachment contributes; 0 means H3 never sees it. */
  image_count: number;
  all_images: Array<{ id: string; file_path: string; role: string; label: string | null }>;
}

// ---------------------------------------------------------------------------
// Reading

/**
 * What a shot's attachments resolve to. A named picture contributes exactly
 * itself; a whole-asset attachment contributes every still the asset owns, in
 * framing order (one table of it, in src/media/roles.ts).
 */
function resolveShotAttachments(model: ProjectModel, shotIds: string[]): Map<string, ResolvedAttachment[]> {
  const byShot = new Map<string, ResolvedAttachment[]>();
  const wanted = new Set(shotIds);
  const imagesByAsset = new Map<string, ProjectModel["images"]>();
  for (const image of model.images) {
    if (!image.asset_id) continue;
    if (!imagesByAsset.has(image.asset_id)) imagesByAsset.set(image.asset_id, []);
    imagesByAsset.get(image.asset_id)!.push(image);
  }
  for (const list of imagesByAsset.values()) {
    list.sort((a, b) =>
      (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9) ||
      (b.is_favorite ? 1 : 0) - (a.is_favorite ? 1 : 0) ||
      a.created_at.localeCompare(b.created_at));
  }
  const attachments = model.attachments.filter((item) => wanted.has(item.shot_id)).sort((a, b) => a.slot_index - b.slot_index);
  for (const row of attachments) {
    const asset = model.assets.find((item) => item.id === row.asset_id);
    if (!asset) continue;
    const specific = row.asset_image_id ? model.images.find((image) => image.id === row.asset_image_id) : undefined;
    const contributed = specific ? [specific] : imagesByAsset.get(row.asset_id) || [];
    if (!byShot.has(row.shot_id)) byShot.set(row.shot_id, []);
    byShot.get(row.shot_id)!.push({
      asset_id: row.asset_id,
      asset_name: asset.name,
      asset_kind: asset.kind,
      asset_image_id: row.asset_image_id,
      role: specific ? specific.role : null,
      image_path: contributed[0]?.file_path ?? null,
      image_count: contributed.length,
      all_images: contributed.map((image) => ({ id: image.id, file_path: image.file_path, role: image.role, label: image.label })),
    });
  }
  return byShot;
}

function referencesFor(model: ProjectModel, shotId: string): ShotMediaReference[] {
  return model.references.filter((item) => item.shot_id === shotId).map((item) => ({ ...item }));
}

/** Shots with a render in the queue: that, not a stored column, is what makes one queued or running. */
function activeShotStatus(projectId: string, db: Database.Database): Map<string, ShotStatus> {
  const rows = db.prepare(`SELECT status, params_json FROM jobs
    WHERE project_id = ? AND status IN ('queued', 'running') AND type = 'video_generate'`)
    .all(projectId) as Array<{ status: ShotStatus; params_json: string }>;
  const status = new Map<string, ShotStatus>();
  for (const row of rows) {
    let shotId: string | null = null;
    try {
      const params = JSON.parse(row.params_json);
      shotId = params.shot_id ?? (params.folder?.target_kind === "shot" ? params.folder.target_id : null);
    } catch { /* unreadable params name no shot */ }
    if (shotId && status.get(shotId) !== "running") status.set(shotId, row.status);
  }
  return status;
}

/** The shot file's cast names, matched to the project's references of the same kind; unknown names are left out. */
function castIds(model: ProjectModel, record: ShotRecord): string[] {
  const cast = record.data.cast;
  if (!cast) return [];
  const named = [
    ...(cast.characters ?? []).map((name) => ["character", name] as const),
    ...(cast.locations ?? []).map((name) => ["location", name] as const),
    ...(cast.objects ?? []).map((name) => ["object", name] as const),
  ];
  return named.flatMap(([kind, name]) => {
    const asset = model.assets.find((item) => item.kind === kind && item.name.toLocaleLowerCase() === name.toLocaleLowerCase());
    return asset ? [asset.id] : [];
  });
}

function shotView(model: ProjectModel, record: ShotRecord, extras: {
  attachments: Map<string, ResolvedAttachment[]>;
  status: Map<string, ShotStatus>;
  storyboard?: boolean;
}): ShotWithMeta {
  let intent: ShotIntent = { action: "" };
  try { intent = JSON.parse(record.intent_json); } catch { /* keep the empty intent */ }
  const current = record.current_generation_id ? model.generations.find((item) => item.id === record.current_generation_id) : undefined;
  const openings = extras.storyboard
    ? model.images.filter((image) => image.role === "opening" && image.path.startsWith(`${record.folder}/storyboards/`))
      .sort((a, b) => Number(b.is_favorite) - Number(a.is_favorite) || b.created_at.localeCompare(a.created_at) || b.path.localeCompare(a.path))
    : [];
  const opening = openings[0];
  const storyboards = extras.storyboard
    ? model.images.filter((image) => image.role === "opening" && image.path.startsWith(`${record.folder}/storyboards/`))
      .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))
    : [];
  const takes = model.generations.filter((item) => item.shot_id === record.id);
  return {
    id: record.id,
    project_id: record.project_id,
    scene_id: record.scene_id,
    order_index: record.order_index,
    mode: record.mode,
    duration_s: record.duration_s,
    intent_json: record.intent_json,
    prompt_json: record.prompt_json,
    description: record.description,
    prompt_override: record.prompt_override,
    pinned_take_id: record.pinned_take_id,
    status: extras.status.get(record.id) ?? record.status,
    created_at: record.created_at,
    updated_at: record.updated_at,
    scene_name: record.scene_name,
    scene_order_index: record.scene_order_index,
    scene_number: record.scene_number,
    shot_number: record.shot_number,
    folder: record.folder,
    intent,
    cast_ids: castIds(model, record),
    attached_assets: extras.attachments.get(record.id) || [],
    attached_references: referencesFor(model, record.id),
    current_take: current ? {
      id: current.id,
      file_path: current.file_path,
      thumb_path: current.thumb_path,
      modified_ms: current.modified_ms,
      media_kind: current.media_kind,
      fps: current.fps ?? 24,
      duration_s: current.duration_s ?? record.duration_s,
    } : null,
    ...(extras.storyboard ? {
      opening_storyboard: opening ? {
        id: opening.id, file_path: opening.file_path, modified_ms: opening.modified_ms, width: opening.width, height: opening.height, is_favorite: opening.is_favorite,
      } : null,
      storyboards: storyboards.map((image) => ({ id: image.id, file_path: image.file_path, is_favorite: image.is_favorite })),
      takes: takes.filter((item) => item.media_kind === "video")
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .map((item) => ({ id: item.id, file_path: item.file_path, thumb_path: item.thumb_path })),
    } : {}),
    take_count: takes.length,
  };
}

export function listShots(projectId: string, sceneId?: string, db?: Database.Database): ShotWithMeta[] {
  const targetDb = db || getDb();
  const model = projectModel(projectId, targetDb);
  if (!model) return [];
  const records = model.shots.filter((shot) => !sceneId || shot.scene_id === sceneId);
  const attachments = resolveShotAttachments(model, records.map((shot) => shot.id));
  const status = activeShotStatus(projectId, targetDb);
  return records.map((record) => shotView(model, record, { attachments, status, storyboard: true }));
}

/** The registered project whose folder holds this shot. */
function modelForShot(shotId: string, db: Database.Database, projectId?: string): ProjectModel | null {
  return modelOwning(shotId, (model) => model.shots.some((shot) => shot.id === shotId), db, projectId);
}

/** A shot by id; `projectId` limits the search to that project (a copied project shares ids). */
export function getShot(id: string, db?: Database.Database, projectId?: string): ShotWithMeta | null {
  const targetDb = db || getDb();
  const model = modelForShot(id, targetDb, projectId);
  const record = model?.shots.find((shot) => shot.id === id);
  if (!model || !record) return null;
  return shotView(model, record, {
    attachments: resolveShotAttachments(model, [id]),
    status: activeShotStatus(model.projectId, targetDb),
  });
}

// ---------------------------------------------------------------------------
// Writing

/** shot.json fields for an intent: the named fields, and the storyboard plan. */
function intentFields(intent: ShotIntent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const source = intent as unknown as Record<string, unknown>;
  for (const key of ["action", "shot_size", "camera", "dialogue", "soundscape", "music", "avoid", ...INTENT_EXTRAS]) {
    const value = source[key];
    out[key] = value === null || value === "" && key !== "action" ? undefined : value ?? (key === "action" ? "" : undefined);
  }
  if (Array.isArray(out.dialogue) && out.dialogue.length === 0) out.dialogue = undefined;
  const plan = intent.storyboards ?? {};
  out.storyboard_plan = {
    first: plan.first ?? null, last: plan.last ?? null, continues_previous: Boolean(plan.continues_previous),
  };
  return out;
}

function editorForShot(shotId: string, db: Database.Database, projectId?: string): { editor: ProjectEditor; shot: ShotRecord } {
  const model = modelForShot(shotId, db, projectId);
  if (!model) throw Object.assign(new Error("Shot not found."), { status: 404 });
  const editor = editProject(model.projectId, db);
  const shot = editor.model.shots.find((item) => item.id === shotId);
  if (!shot) throw Object.assign(new Error("Shot not found."), { status: 404 });
  return { editor, shot };
}

/** Apply a change to the shot's attachments, references, generator, or frame slots. */
function writeShotState(shotId: string, change: (state: ShotConditioningState) => void, db: Database.Database, projectId?: string): void {
  const { editor, shot } = editorForShot(shotId, db, projectId);
  const state = shotState(editor.model, shotId);
  change(state);
  editor.patch(`${shot.folder}/shot.json`, shotFileFields(editor.model, shotId, state));
}

export function createShot(
  data: {
    project_id: string;
    scene_id: string;
    mode?: ShotMode;
    duration_s?: number;
    description?: string | null;
    intent?: ShotIntent;
    status?: ShotStatus;
  },
  db?: Database.Database
): Shot {
  const targetDb = db || getDb();
  const editor = editProject(data.project_id, targetDb);
  const scene = editor.model.scenes.find((item) => item.id === data.scene_id);
  if (!scene) throw Object.assign(new Error("Scene not found in this project"), { status: 404 });
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const mode = data.mode || "Ref2VA";
  const intent = data.intent ?? { action: "" };
  const folder = editor.numberedFolder(`${scene.folder}/shots`, data.description || intent.action || "shot", id);
  const fields = intentFields(intent);
  for (const key of Object.keys(fields)) if (fields[key] === undefined) delete fields[key];
  editor.createEntity(`${folder}/shot.json`, {
    id,
    ...(data.description ? { description: data.description } : {}),
    duration_s: clampDuration(data.duration_s ?? DEFAULT_DURATION_S),
    ...fields,
    generator: mode === "Ref2VA" ? "references" : "frames",
    created_at: now,
  });
  // Frames named at creation become the shot's conditioning, as a later edit would write them.
  const anchors = intent.frame_anchors;
  if (anchors && (anchors.start || anchors.end)) updateShot(id, { mode, intent }, targetDb, data.project_id);
  return getShot(id, targetDb, data.project_id)!;
}

export function updateShot(
  id: string,
  data: Partial<Pick<Shot, "scene_id" | "order_index" | "mode" | "duration_s" | "description" | "prompt_json" | "prompt_override" | "pinned_take_id" | "status">> & {
    intent?: ShotIntent;
  },
  db?: Database.Database,
  projectId?: string
): void {
  const targetDb = db || getDb();
  const { editor, shot } = editorForShot(id, targetDb, projectId);
  const fields: Record<string, unknown> = {};
  if (data.description !== undefined) fields.description = data.description ?? undefined;
  // Whole seconds within the render range; a fractional duration is not a length any render can have.
  if (data.duration_s !== undefined) fields.duration_s = clampDuration(data.duration_s);
  if (data.prompt_override !== undefined) fields.video_prompt = data.prompt_override ?? undefined;
  if (data.intent !== undefined) Object.assign(fields, intentFields(data.intent));
  if (data.pinned_take_id !== undefined) {
    const media = data.pinned_take_id ? editor.mediaPath(data.pinned_take_id) : null;
    if (data.pinned_take_id && !media) throw Object.assign(new Error("Take not found in this project."), { status: 404 });
    fields.pinned_take = media ? relativeToShot(shot, media) : undefined;
  }
  const anchors = data.intent?.frame_anchors;
  const stateChanged = data.mode !== undefined || anchors !== undefined;
  if (stateChanged) {
    const state = shotState(editor.model, id);
    if (data.mode !== undefined) state.mode = data.mode;
    if (anchors !== undefined) state.frame_anchors = { start: anchors?.start ?? null, end: anchors?.end ?? null };
    Object.assign(fields, shotFileFields(editor.model, id, state));
  }
  if (Object.keys(fields).length) editor.patch(`${shot.folder}/shot.json`, fields);
  if (data.scene_id !== undefined || data.order_index !== undefined) {
    const model = requireProjectModel(shot.project_id, targetDb);
    const target = data.scene_id ?? shot.scene_id;
    const siblings = model.shots.filter((item) => item.scene_id === target && item.id !== id).map((item) => item.id);
    siblings.splice(Math.max(0, Math.min(siblings.length, data.order_index ?? siblings.length)), 0, id);
    reorderShots(shot.project_id, siblings, target, targetDb);
  }
}

function relativeToShot(shot: ShotRecord, projectRelative: string): string {
  return projectRelative.startsWith(`${shot.folder}/`) ? projectRelative.slice(shot.folder.length + 1) : projectRelative;
}

/**
 * Attach one still — or the whole asset — to a shot.
 *
 * `assetImageId` names the picture; `null` means the whole asset. Attaching one
 * still supersedes a whole-asset attachment of the same asset, so the same
 * picture is never resolved twice. Slots are the order of `conditioning`'s
 * reference list, which is the order H3 numbers its labels in.
 */
export function attachAssetToShot(
  shotId: string,
  assetId: string,
  options: { assetImageId?: string | null; slotIndex?: number } = {},
  db?: Database.Database,
  projectId?: string
): void {
  const assetImageId = options.assetImageId || null;
  writeShotState(shotId, (state) => {
    if (assetImageId) {
      state.attachments = state.attachments.filter((item) => !(item.asset_id === assetId && item.asset_image_id === null));
    }
    if (state.attachments.some((item) => item.asset_id === assetId && item.asset_image_id === assetImageId)) return;
    const entry = { asset_id: assetId, asset_image_id: assetImageId };
    if (options.slotIndex !== undefined && options.slotIndex > 0 && options.slotIndex < state.attachments.length) {
      state.attachments.splice(options.slotIndex, 0, entry);
    } else state.attachments.push(entry);
  }, db || getDb(), projectId);
}

/**
 * Detach a still, or the whole asset.
 *
 * Detaching one still from a whole-asset attachment expands it: the asset's
 * other stills stay attached individually and only the named one goes.
 */
export function detachAssetFromShot(
  shotId: string,
  assetId: string,
  assetImageId?: string | null,
  db?: Database.Database,
  projectId?: string
): void {
  const targetDb = db || getDb();
  const { editor } = editorForShot(shotId, targetDb, projectId);
  // Callers may name the still by id or by stored path.
  let imageId = assetImageId || null;
  if (imageId && imageId.includes("/")) {
    imageId = editor.model.images.find((image) => image.file_path === imageId)?.id ?? imageId;
  }
  writeShotState(shotId, (state) => {
    if (!imageId) {
      state.attachments = state.attachments.filter((item) => item.asset_id !== assetId);
      return;
    }
    const before = state.attachments.length;
    state.attachments = state.attachments.filter((item) => !(item.asset_id === assetId && item.asset_image_id === imageId));
    if (state.attachments.length !== before) return;
    const whole = state.attachments.findIndex((item) => item.asset_id === assetId && item.asset_image_id === null);
    if (whole < 0) return;
    state.attachments.splice(whole, 1);
    const survivors = editor.model.images
      .filter((image) => image.asset_id === assetId && image.id !== imageId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (const survivor of survivors) state.attachments.push({ asset_id: assetId, asset_image_id: survivor.id });
  }, targetDb, projectId);
}

/** Attach a media file (image, video, audio) from this project folder as a reference. */
export function attachReferenceToShot(
  shotId: string,
  ref: {
    ref_kind: "image" | "video" | "audio";
    ref_id?: string | null;
    file_path: string;
    label?: string | null;
  },
  db?: Database.Database,
  projectId?: string
): void {
  writeShotState(shotId, (state) => {
    // shot.json keeps references only for a References shot; a Frames shot renders from its frames alone.
    if (state.mode !== "Ref2VA") {
      throw Object.assign(new Error("Switch this shot to References to add a reference; a Frames shot renders from its Start and End frames."), { status: 409 });
    }
    if (!state.references.includes(ref.file_path)) state.references.push(ref.file_path);
  }, db || getDb(), projectId);
}

/**
 * Detach a media reference by its stored path or its media id. The value the
 * caller holds is tried as both; a `secondaryId` only ever as an id.
 */
export function detachReferenceFromShot(
  shotId: string,
  filePathOrId: string,
  secondaryId?: string | null,
  db?: Database.Database,
  projectId?: string
): void {
  const targetDb = db || getDb();
  const { editor } = editorForShot(shotId, targetDb, projectId);
  const isPath = filePathOrId.includes("/");
  const ids = new Set([secondaryId, isPath ? null : filePathOrId].filter(Boolean) as string[]);
  const byId = editor.model.references.filter((item) => item.shot_id === shotId && item.ref_id && ids.has(item.ref_id)).map((item) => item.file_path);
  const drop = new Set([...(isPath ? [filePathOrId] : []), ...byId]);
  if (!drop.size) return;
  writeShotState(shotId, (state) => {
    state.references = state.references.filter((item) => !drop.has(item));
  }, targetDb, projectId);
}

export function listShotReferences(shotId: string, db?: Database.Database, projectId?: string): ShotMediaReference[] {
  const model = modelForShot(shotId, db || getDb(), projectId);
  return model ? referencesFor(model, shotId) : [];
}

function statusError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

/** A video this shot may take: its own, or an unassigned one from its project. */
function assignableTake(editor: ProjectEditor, shot: ShotRecord, generationId: string): GenerationRecord {
  const generation = editor.model.generations.find((item) => item.id === generationId);
  if (!generation) {
    if (modelOwning(generationId, (model) => model.media.has(generationId), editor.db)) {
      throw statusError("Generation belongs to a different project.", 409);
    }
    throw new Error("Generation not found.");
  }
  if (generation.media_kind !== "video") throw new Error("Only videos can be assigned to a shot.");
  if (generation.asset_id) throw statusError("Take belongs to an asset. Only unassigned videos can be added to a shot.", 409);
  if (generation.scene_id || (generation.shot_id && generation.shot_id !== shot.id)) {
    throw statusError("That take already belongs to another shot. Assign an unassigned take from the destination shot.", 409);
  }
  return generation;
}

/**
 * Add an unassigned video to a shot's takes/.
 *
 * It joins the folder without pinning: being the newest take is what makes it
 * the one the scene uses, exactly as for a render, and a pin the user made
 * stays theirs.
 */
export function assignShotTake(shotId: string, generationId: string, db?: Database.Database, projectId?: string): void {
  const { editor, shot } = editorForShot(shotId, db || getDb(), projectId);
  const generation = assignableTake(editor, shot, generationId);
  if (generation.shot_id !== shotId) editor.moveMedia(generationId, `${shot.folder}/takes`, "take");
}

/**
 * Pin one of a shot's videos (shot.json `pinned_take`), or clear the pin so the
 * newest take is current again. Nothing is moved out of the folder.
 */
export function setPinnedTake(shotId: string, generationId: string | null, db?: Database.Database, projectId?: string): void {
  const targetDb = db || getDb();
  const { editor, shot } = editorForShot(shotId, targetDb, projectId);
  if (!generationId) {
    editor.patch(`${shot.folder}/shot.json`, { pinned_take: undefined });
    return;
  }
  const generation = assignableTake(editor, shot, generationId);
  const media = generation.shot_id === shotId ? generation.path : editor.moveMedia(generationId, `${shot.folder}/takes`, "take");
  editProject(shot.project_id, targetDb).patch(`${shot.folder}/shot.json`, { pinned_take: relativeToShot(shot, media) });
}

/** Send a shot's folder, with its storyboards, takes, and speech, to the operating system's Trash. */
export function deleteShot(id: string, projectId?: string, db?: Database.Database): boolean {
  const targetDb = db || getDb();
  const model = projectId ? projectModel(projectId, targetDb) : modelForShot(id, targetDb);
  const shot = model?.shots.find((item) => item.id === id);
  if (!model || !shot) return false;
  editProject(model.projectId, targetDb).trash([shot.folder]);
  return true;
}

// ---------------------------------------------------------------------------
// Media libraries

export interface ProjectVideoGeneration {
  id: string;
  project_id: string;
  shot_id: string | null;
  asset_id?: string | null;
  parent_generation_id: string | null;
  media_kind: string;
  file_path: string;
  thumb_path: string | null;
  duration_s: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  aspect_ratio: string | null;
  has_audio: boolean;
  name: string;
  is_favorite?: boolean;
  /** The film agent's review score (review_media), or null before one. */
  review_score?: number | null;
  prompt_json: string | null;
  prompt_mode: string | null;
  model_id: string | null;
  seed: number | null;
  job_id: string | null;
  created_at: string;
  modified_ms?: number;
  shot_order_index?: number | null;
  scene_id?: string | null;
  scene_name?: string | null;
  scene_order_index?: number | null;
  shot_action?: string | null;
  /** The shot's written one-liner, so a take can be found by it. */
  shot_description?: string | null;
  /** 1-based ranks, so a take is badged the same way its shot is. */
  scene_number?: number | null;
  shot_number?: number | null;
  prompt_override?: string | null;
  original_filename?: string | null;
  /** True when the user pinned this clip as the shot's favorite. */
  is_selected?: boolean;
  /**
   * True for the clip the scene actually uses — the pin, or the newest in the
   * shot's folder when nothing is pinned. This is what the card badges.
   */
  is_current?: boolean;
  attached_assets?: ResolvedAttachment[];
  attached_references?: ShotMediaReference[];
}

export interface ProjectVideoListOptions {
  audioKind?: 'speech' | 'voice' | 'music' | 'sfx' | 'other';
  query?: string;
  shotId?: string | null;
}

/** In a shot, an asset, a scene, or the cut: what "assigned" means for every list and its count. */
function assigned(item: GenerationRecord): boolean {
  return Boolean(item.shot_id || item.asset_id || item.scene_id || item.in_cut || item.voice_of.length);
}

function matchesFilter(item: GenerationRecord, filter: "all" | "assigned" | "unassigned"): boolean {
  if (filter === "assigned") return assigned(item);
  if (filter === "unassigned") return !assigned(item);
  return true;
}

function audioKindOf(item: GenerationRecord): 'speech' | 'voice' | 'music' | 'sfx' | 'other' {
  // A designed voice is spoken like speech but is a voice, not a line.
  if (parseJson(item.prompt_json).audio_kind === "voice") return "voice";
  if (item.prompt_mode === "tts") return "speech";
  if (item.prompt_mode === "music" || item.prompt_mode === "sfx") return item.prompt_mode;
  return "other";
}

function parseJson(text: string | null): Record<string, any> {
  if (!text) return {};
  try { return JSON.parse(text) ?? {}; } catch { return {}; }
}

/** The same search over the same user-authored fields for every media list and its count. */
function matchesQuery(model: ProjectModel, item: GenerationRecord, query: string | undefined): boolean {
  const needle = query?.trim().toLocaleLowerCase();
  if (!needle) return true;
  const shot = item.shot_id ? model.shots.find((candidate) => candidate.id === item.shot_id) : undefined;
  const sceneId = item.scene_id ?? shot?.scene_id;
  const scene = sceneId ? model.scenes.find((candidate) => candidate.id === sceneId) : undefined;
  const fields = [
    item.name, shot?.description, scene?.name,
    parseJson(shot?.intent_json ?? null).action,
    parseJson(item.prompt_json).original_name,
  ];
  return fields.some((field) => typeof field === "string" && field.toLocaleLowerCase().includes(needle));
}

function videoRows(model: ProjectModel, filter: "all" | "assigned" | "unassigned", options: ProjectVideoListOptions | undefined): ProjectVideoGeneration[] {
  const shotsById = new Map(model.shots.map((shot) => [shot.id, shot]));
  const items = model.generations.filter((item) => item.media_kind === "video" && matchesFilter(item, filter)
    && (!options?.shotId || item.shot_id === options.shotId) && matchesQuery(model, item, options?.query));
  const shotIds = [...new Set(items.map((item) => item.shot_id).filter(Boolean))] as string[];
  const attachments = resolveShotAttachments(model, shotIds);
  return items.map((item) => {
    const shot = item.shot_id ? shotsById.get(item.shot_id) : undefined;
    const prompt = parseJson(item.prompt_json);
    const selected = Boolean(shot && shot.pinned_take_id === item.id);
    return {
      id: item.id,
      project_id: item.project_id,
      shot_id: item.shot_id,
      asset_id: item.asset_id,
      parent_generation_id: item.parent_generation_id,
      media_kind: item.media_kind,
      file_path: item.file_path,
      thumb_path: item.thumb_path,
      duration_s: item.duration_s,
      fps: item.fps,
      width: item.width,
      height: item.height,
      aspect_ratio: item.aspect_ratio,
      has_audio: Boolean(item.has_audio),
      name: item.name,
      is_favorite: Boolean(item.is_favorite || selected),
      review_score: item.review_score,
      prompt_json: item.prompt_json,
      prompt_mode: item.prompt_mode,
      model_id: item.model_id,
      seed: item.seed,
      job_id: item.job_id,
      created_at: item.created_at,
      modified_ms: item.modified_ms,
      shot_order_index: shot?.order_index ?? null,
      scene_id: shot?.scene_id ?? null,
      scene_name: shot?.scene_name ?? null,
      scene_order_index: shot?.scene_order_index ?? null,
      scene_number: shot?.scene_number ?? null,
      shot_number: shot?.shot_number ?? null,
      shot_description: shot?.description ?? null,
      prompt_override: shot?.prompt_override ?? null,
      original_filename: prompt.original_name || prompt.filename || null,
      shot_action: shot ? parseJson(shot.intent_json).action || null : null,
      attached_assets: item.shot_id ? attachments.get(item.shot_id) || [] : [],
      attached_references: item.shot_id ? referencesFor(model, item.shot_id) : [],
      is_selected: selected,
      is_current: Boolean(shot && shot.current_generation_id === item.id),
    };
  }).sort((a, b) => compareFavoriteMedia(
    { favorite: a.is_favorite ? 1 : 0, createdAt: a.created_at, id: a.id },
    { favorite: b.is_favorite ? 1 : 0, createdAt: b.created_at, id: b.id },
  ));
}

export function listProjectVideos(
  projectId: string,
  filter: "all" | "assigned" | "unassigned" = "all",
  db?: Database.Database,
  options?: ProjectVideoListOptions
): ProjectVideoGeneration[] {
  const model = projectModel(projectId, db || getDb());
  if (!model) return [];
  return videoRows(model, filter, options);
}

/** One numbered page of the library: `limit` videos from `offset`, and how many the query holds. */
export function listProjectVideosAt(
  projectId: string,
  filter: "all" | "assigned" | "unassigned",
  limit: number,
  offset: number,
  db?: Database.Database,
  query?: string
): { videos: ProjectVideoGeneration[]; total: number } {
  const rows = listProjectVideos(projectId, filter, db, { query });
  return { videos: rows.slice(offset, offset + limit), total: rows.length };
}

/** One numbered page of the audio library: `limit` tracks from `offset`, and how many the query holds. */
export function listProjectAudioAt(projectId: string, filter: "all" | "assigned" | "unassigned", limit: number, offset: number, db?: Database.Database, query?: string, audioKind?: ProjectVideoListOptions['audioKind']) {
  const rows = listProjectAudio(projectId, filter, db, { query, audioKind });
  return { audio: rows.slice(offset, offset + limit), total: rows.length };
}

/** The badge counts answer the same question as the list: same filter, same search. */
function countProjectMedia(
  projectId: string,
  kind: "video" | "audio",
  db?: Database.Database,
  query?: string,
  audioKind?: ProjectVideoListOptions['audioKind']
): { all: number; assigned: number; unassigned: number } {
  const model = projectModel(projectId, db || getDb());
  if (!model) return { all: 0, assigned: 0, unassigned: 0 };
  const items = model.generations.filter((item) => item.media_kind === kind
    && (kind !== "audio" || !audioKind || audioKindOf(item) === audioKind) && matchesQuery(model, item, query));
  const count = items.filter(assigned).length;
  return { all: items.length, assigned: count, unassigned: items.length - count };
}

export function countProjectAudio(projectId: string, db?: Database.Database, query?: string, audioKind?: ProjectVideoListOptions['audioKind']) {
  return countProjectMedia(projectId, "audio", db, query, audioKind);
}

export function countProjectVideos(
  projectId: string,
  db?: Database.Database,
  query?: string
): { all: number; assigned: number; unassigned: number } {
  return countProjectMedia(projectId, "video", db, query);
}

export interface ProjectAudioGeneration {
  id: string;
  project_id: string;
  shot_id: string | null;
  asset_id?: string | null;
  parent_generation_id: string | null;
  media_kind: "audio";
  file_path: string;
  duration_s: number | null;
  name: string;
  is_favorite?: boolean;
  prompt_json: string | null;
  prompt_mode: string | null;
  model_id: string | null;
  seed: number | null;
  job_id: string | null;
  created_at: string;
  modified_ms?: number;
  shot_order_index?: number | null;
  scene_id?: string | null;
  scene_name?: string | null;
  scene_order_index?: number | null;
  shot_action?: string | null;
  shot_description?: string | null;
  scene_number?: number | null;
  shot_number?: number | null;
  original_filename?: string | null;
  /** Speech, voice, music, sfx or other: what the library's kind tabs and card badges say. */
  audio_kind?: 'speech' | 'voice' | 'music' | 'sfx' | 'other';
  /** True for the cut's own audio in cut/audio/. */
  in_cut?: boolean;
  /** For a designed voice: the characters that speak in it. */
  voice_of?: string[];
  /** True for unassigned audio, which Add to cut may file into cut/audio/ (voices stay in voices/). */
  can_add_to_cut?: boolean;
  /**
   * Who speaks a speech clip, for Reuse Prompt: the character whose folder holds
   * it, else the one character speaking in its voice. Null when neither says.
   */
  speaker_id?: string | null;
}

export function listProjectAudio(
  projectId: string,
  filter: "all" | "assigned" | "unassigned" = "all",
  db?: Database.Database,
  options?: ProjectVideoListOptions
): ProjectAudioGeneration[] {
  const model = projectModel(projectId, db || getDb());
  if (!model) return [];
  const shotsById = new Map(model.shots.map((shot) => [shot.id, shot]));
  const characters = model.assets.filter((asset) => asset.kind === "character");
  const speakerOf = (item: GenerationRecord, voiceId: unknown): string | null => {
    if (audioKindOf(item) !== "speech") return null;
    if (item.asset_id && characters.some((c) => c.id === item.asset_id)) return item.asset_id;
    const speaking = typeof voiceId === "string" ? characters.filter((c) => characterVoiceId(c) === voiceId) : [];
    return speaking.length === 1 ? speaking[0].id : null;
  };
  const rows = model.generations
    .filter((item) => item.media_kind === "audio" && matchesFilter(item, filter)
      && (!options?.audioKind || audioKindOf(item) === options.audioKind)
      && (!options?.shotId || item.shot_id === options.shotId) && matchesQuery(model, item, options?.query))
    .map((item): ProjectAudioGeneration => {
      const shot = item.shot_id ? shotsById.get(item.shot_id) : undefined;
      const sceneId = item.scene_id ?? shot?.scene_id ?? null;
      const scene = sceneId ? model.scenes.find((candidate) => candidate.id === sceneId) : undefined;
      const prompt = parseJson(item.prompt_json);
      return {
        id: item.id,
        project_id: item.project_id,
        shot_id: item.shot_id,
        asset_id: item.asset_id,
        parent_generation_id: item.parent_generation_id,
        media_kind: "audio",
        file_path: item.file_path,
        duration_s: item.duration_s,
        name: item.name,
        is_favorite: Boolean(item.is_favorite),
        prompt_json: item.prompt_json,
        prompt_mode: item.prompt_mode,
        model_id: item.model_id,
        seed: item.seed,
        job_id: item.job_id,
        created_at: item.created_at,
        shot_order_index: shot?.order_index ?? null,
        scene_id: sceneId,
        scene_name: scene?.name ?? null,
        scene_order_index: scene?.order_index ?? null,
        scene_number: scene ? scene.order_index + 1 : null,
        shot_number: shot?.shot_number ?? null,
        shot_description: shot?.description ?? null,
        original_filename: prompt.original_name || prompt.filename || null,
        shot_action: shot ? parseJson(shot.intent_json).action || null : null,
        speaker_id: speakerOf(item, prompt.voice_id),
        audio_kind: audioKindOf(item),
        in_cut: item.in_cut,
        voice_of: item.voice_of,
        can_add_to_cut: item.path.startsWith("unassigned/audio/"),
      };
    })
    .sort((a, b) => compareFavoriteMedia(
      { favorite: a.is_favorite ? 1 : 0, createdAt: a.created_at, id: a.id },
      { favorite: b.is_favorite ? 1 : 0, createdAt: b.created_at, id: b.id },
    ));
  return rows;
}

// ---------------------------------------------------------------------------
// Order and folders

/**
 * Put shots in order by renumbering their folders. With a target scene, the
 * listed shots end up in that scene in this order (moving in from other scenes
 * as needed) and every shot already there must be listed. Without one, every
 * shot in the project is listed and each scene keeps its shots in that order.
 */
export function reorderShots(
  projectId: string,
  shotIds: string[],
  targetSceneId?: string,
  db?: Database.Database
): boolean {
  const targetDb = db || getDb();
  if (new Set(shotIds).size !== shotIds.length) throw new ReorderError("Shot order contains duplicates.");
  let editor = editProject(projectId, targetDb);
  const model = editor.model;
  const target = targetSceneId ? model.scenes.find((scene) => scene.id === targetSceneId) : undefined;
  if (targetSceneId && !target) throw new ReorderError("Target scene does not belong to this project.");
  const projectIds = new Set(model.shots.map(({ id }) => id));
  if (shotIds.some((id) => !projectIds.has(id))) throw new ReorderError("Shot order contains a shot from another project.");
  const required = targetSceneId ? model.shots.filter((shot) => shot.scene_id === targetSceneId) : model.shots;
  if (required.some(({ id }) => !shotIds.includes(id)) || (!targetSceneId && required.length !== shotIds.length)) {
    throw new ReorderError("Shot order must contain every shot in its scope exactly once.");
  }

  if (target) {
    const sources = new Set<string>();
    for (const id of shotIds) {
      const shot = model.shots.find((item) => item.id === id)!;
      if (shot.scene_id === target.id) continue;
      sources.add(shot.scene_id);
      editor.rename(shot.folder, `${target.folder}/shots/${path.posix.basename(shot.folder)}`);
    }
    editor = editProject(projectId, targetDb);
    const renumber = (sceneId: string, ids: string[]) => {
      const scene = editor.model.scenes.find((item) => item.id === sceneId)!;
      const shots = ids.map((id) => editor.model.shots.find((item) => item.id === id)!);
      editor.renumber(`${scene.folder}/shots`, shots.map((shot) => shot.folder), shots.map((shot) => shot.description || "shot"), ids);
    };
    renumber(target.id, shotIds);
    for (const sceneId of sources) {
      editor = editProject(projectId, targetDb);
      renumber(sceneId, editor.model.shots.filter((shot) => shot.scene_id === sceneId).map((shot) => shot.id));
    }
    return true;
  }

  for (const scene of model.scenes) {
    const shots = shotIds.map((id) => model.shots.find((item) => item.id === id)!).filter((shot) => shot.scene_id === scene.id);
    editor.renumber(`${scene.folder}/shots`, shots.map((shot) => shot.folder), shots.map((shot) => shot.description || "shot"), shots.map((shot) => shot.id));
  }
  return true;
}

/**
 * Move a take, speech clip, or other video/audio out of its shot, asset, or
 * scene folder into unassigned/. Nothing is deleted. A pin or a
 * favorite that named it is cleared, since it no longer belongs there.
 */
export function unassignGeneration(
  generationId: string,
  projectId: string,
  db?: Database.Database,
  _resync = true
): boolean {
  const targetDb = db || getDb();
  const editor = editProject(projectId, targetDb);
  const generation = editor.model.generations.find((item) => item.id === generationId);
  if (!generation || !assigned(generation)) return false;
  // The file moves first: a move that is refused (a locked file, a cut.json that does not read) leaves its pin and favorite as they were.
  const landed = editor.moveMedia(generationId, `unassigned/${generation.media_kind === "video" ? "videos" : "audio"}`);
  editProject(projectId, targetDb).repointMedia(landed, null);
  editProject(projectId, targetDb).updateSidecar(generationId, { favorite: undefined });
  return true;
}

/** A folder name inside cut/audio/ for sorting, such as score or narration: one plain segment. */
function cutSubfolder(name: string | null | undefined): string {
  const trimmed = name?.trim();
  if (!trimmed) return "cut/audio";
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,63}$/u.test(trimmed) || trimmed.endsWith(".")) {
    throw statusError("A cut folder is one plain name, such as score or narration.", 400);
  }
  return `cut/audio/${trimmed}`;
}

/**
 * Add unassigned audio to the cut: move each file from unassigned/audio/ into
 * cut/audio/ (or a sorting folder inside it). Cues in cut.json that play it
 * follow it. Audio another folder owns, and voices, are refused, never moved.
 */
export function assignCutAudio(
  projectId: string,
  generationIds: string[],
  db?: Database.Database,
  subfolder?: string | null,
): Array<{ id: string; from: string; to: string }> {
  const targetDb = db || getDb();
  const folder = cutSubfolder(subfolder);
  const model = editProject(projectId, targetDb).model;
  const items = generationIds.map((id) => {
    const generation = model.generations.find((item) => item.id === id);
    if (!generation || generation.media_kind !== "audio") throw statusError("Audio file not found in this project.", 404);
    if (!generation.in_cut && !generation.path.startsWith("unassigned/audio/")) {
      throw statusError(`${generation.path} belongs to another folder. Only unassigned audio can be added to the cut.`, 409);
    }
    return generation;
  });
  const moved: Array<{ id: string; from: string; to: string }> = [];
  for (const generation of items) {
    const to = editProject(projectId, targetDb).moveMedia(generation.id, folder);
    moved.push({ id: generation.id, from: generation.path, to });
  }
  return moved;
}

export function unassignGenerations(
  generationIds: string[],
  projectId: string,
  db?: Database.Database
): number {
  let count = 0;
  for (const id of generationIds) if (unassignGeneration(id, projectId, db)) count++;
  return count;
}
