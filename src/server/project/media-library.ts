import Database from "better-sqlite3";
import { groupStacks, stackPage } from "@/src/media/stacks";
import { getDb } from "../db/connection";
import { projectModel, type GenerationRecord, type ProjectModel } from "../project-fs/model";
import { characterVoiceId } from "../queue/speech-voice";
import { imageView, sidecarReferences, type AssetImage, type AssetKind, type ImageFilter } from "./assets";
import { compareFavoriteMedia } from "./paging";
import { referencesFor, resolveShotAttachments, type ResolvedAttachment, type ShotMediaReference } from "./shots";

/*
  The Videos, Audio and Images libraries: what a project holds of each, by
  filter, search and page, with the counts their tabs show.
*/

export type AssignedFilter = "all" | "assigned" | "unassigned";
export type AudioKind = "speech" | "voice" | "music" | "sfx" | "other";

export interface ProjectVideoGeneration {
  id: string;
  project_id: string;
  shot_id: string | null;
  asset_id?: string | null;
  parent_generation_id: string | null;
  parent_name?: string | null;
  blocked_by?: string[];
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
  audioKind?: AudioKind;
  query?: string;
  shotId?: string | null;
}

/** In a shot, an asset, a scene, or the cut: what "assigned" means for every list and its count. */
export function assigned(item: GenerationRecord): boolean {
  return Boolean(item.shot_id || item.asset_id || item.scene_id || item.in_cut || item.voice_of.length);
}

function matchesFilter(item: GenerationRecord, filter: AssignedFilter): boolean {
  if (filter === "assigned") return assigned(item);
  if (filter === "unassigned") return !assigned(item);
  return true;
}

function audioKindOf(item: GenerationRecord): AudioKind {
  // A designed voice is spoken like speech but is a voice, not a line.
  if (parseJson(item.prompt_json).audio_kind === "voice") return "voice";
  if (item.prompt_mode === "tts") return "speech";
  if (item.prompt_mode === "music" || item.prompt_mode === "sfx") return item.prompt_mode;
  return "other";
}

function parseJson(text: string | null): Record<string, any> {
  if (!text) return {};
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

/** The same search over the same user-authored fields for every media list and its count. */
function matchesQuery(model: ProjectModel, item: GenerationRecord, query: string | undefined): boolean {
  const needle = query?.trim().toLocaleLowerCase();
  if (!needle) return true;
  const shot = item.shot_id ? model.shots.find((candidate) => candidate.id === item.shot_id) : undefined;
  const sceneId = item.scene_id ?? shot?.scene_id;
  const scene = sceneId ? model.scenes.find((candidate) => candidate.id === sceneId) : undefined;
  const fields = [
    item.name,
    shot?.description,
    scene?.name,
    parseJson(shot?.intent_json ?? null).action,
    parseJson(item.prompt_json).original_name,
  ];
  return fields.some((field) => typeof field === "string" && field.toLocaleLowerCase().includes(needle));
}

function videoRows(model: ProjectModel, filter: AssignedFilter, options: ProjectVideoListOptions | undefined): ProjectVideoGeneration[] {
  const shotsById = new Map(model.shots.map((shot) => [shot.id, shot]));
  const items = model.generations.filter(
    (item) =>
      item.media_kind === "video" &&
      matchesFilter(item, filter) &&
      (!options?.shotId || item.shot_id === options.shotId) &&
      matchesQuery(model, item, options?.query),
  );
  const shotIds = [...new Set(items.map((item) => item.shot_id).filter(Boolean))] as string[];
  const attachments = resolveShotAttachments(model, shotIds);
  return items
    .map((item) => {
      const shot = item.shot_id ? shotsById.get(item.shot_id) : undefined;
      const prompt = parseJson(item.prompt_json);
      const selected = Boolean(shot && shot.pinned_take_id === item.id);
      return {
        id: item.id,
        project_id: item.project_id,
        shot_id: item.shot_id,
        asset_id: item.asset_id,
        parent_generation_id: item.parent_generation_id,
        parent_name: item.parent_name ?? null,
        blocked_by: item.blocked_by ?? [],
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
    })
    .sort((a, b) =>
      compareFavoriteMedia(
        { favorite: a.is_favorite ? 1 : 0, createdAt: a.created_at, id: a.id },
        { favorite: b.is_favorite ? 1 : 0, createdAt: b.created_at, id: b.id },
      ),
    );
}

export function listProjectVideos(
  projectId: string,
  filter: AssignedFilter = "all",
  db?: Database.Database,
  options?: ProjectVideoListOptions,
): ProjectVideoGeneration[] {
  const model = projectModel(projectId, db || getDb());
  if (!model) return [];
  return videoRows(model, filter, options);
}

/** One numbered page of the Videos library: `limit` stacks from `offset`, each with every version, and how many the query holds. */
export function listProjectVideoStacksAt(
  projectId: string,
  filter: AssignedFilter,
  limit: number,
  offset: number,
  db?: Database.Database,
  query?: string,
): { videos: ProjectVideoGeneration[]; total: number } {
  const model = projectModel(projectId, db || getDb());
  if (!model) return { videos: [], total: 0 };
  const matching = new Set(
    model.generations.filter((item) => item.media_kind === "video" && matchesQuery(model, item, query)).map((item) => item.id),
  );
  const page = stackPage(
    videoRows(model, filter, undefined),
    (row) => row.parent_generation_id,
    (row) => matching.has(row.id),
    limit,
    offset,
  );
  return { videos: page.items, total: page.total };
}

/** How many stacks each of the Videos library's filters holds under one search. */
export function countProjectVideoStacks(
  projectId: string,
  db?: Database.Database,
  query?: string,
): { all: number; assigned: number; unassigned: number } {
  const model = projectModel(projectId, db || getDb());
  if (!model) return { all: 0, assigned: 0, unassigned: 0 };
  const count = (filter: AssignedFilter) =>
    groupStacks(
      model.generations.filter((item) => item.media_kind === "video" && matchesFilter(item, filter)),
      (item) => item.parent_generation_id,
    ).filter((stack) => stack.some((item) => matchesQuery(model, item, query))).length;
  return { all: count("all"), assigned: count("assigned"), unassigned: count("unassigned") };
}

/** One numbered page of the audio library: `limit` tracks from `offset`, and how many the query holds. */
export function listProjectAudioAt(
  projectId: string,
  filter: AssignedFilter,
  limit: number,
  offset: number,
  db?: Database.Database,
  query?: string,
  audioKind?: AudioKind,
) {
  const rows = listProjectAudio(projectId, filter, db, { query, audioKind });
  return { audio: rows.slice(offset, offset + limit), total: rows.length };
}

/** The badge counts answer the same question as the list: same filter, same search. */
export function countProjectAudio(
  projectId: string,
  db?: Database.Database,
  query?: string,
  audioKind?: AudioKind,
): { all: number; assigned: number; unassigned: number } {
  const model = projectModel(projectId, db || getDb());
  if (!model) return { all: 0, assigned: 0, unassigned: 0 };
  const items = model.generations.filter(
    (item) => item.media_kind === "audio" && (!audioKind || audioKindOf(item) === audioKind) && matchesQuery(model, item, query),
  );
  const count = items.filter(assigned).length;
  return { all: items.length, assigned: count, unassigned: items.length - count };
}

export interface ProjectAudioGeneration {
  id: string;
  project_id: string;
  shot_id: string | null;
  asset_id?: string | null;
  parent_generation_id: string | null;
  parent_name?: string | null;
  blocked_by?: string[];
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
  audio_kind?: AudioKind;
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
  filter: AssignedFilter = "all",
  db?: Database.Database,
  options?: ProjectVideoListOptions,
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
    .filter(
      (item) =>
        item.media_kind === "audio" &&
        matchesFilter(item, filter) &&
        (!options?.audioKind || audioKindOf(item) === options.audioKind) &&
        (!options?.shotId || item.shot_id === options.shotId) &&
        matchesQuery(model, item, options?.query),
    )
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
        parent_name: item.parent_name ?? null,
        blocked_by: item.blocked_by ?? [],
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
    .sort((a, b) =>
      compareFavoriteMedia(
        { favorite: a.is_favorite ? 1 : 0, createdAt: a.created_at, id: a.id },
        { favorite: b.is_favorite ? 1 : 0, createdAt: b.created_at, id: b.id },
      ),
    );
  return rows;
}

export interface ProjectAssetImage extends AssetImage {
  asset_name?: string | null;
  asset_kind?: AssetKind | null;
  origin_asset_id?: string | null;
  /** The prompt this image was generated from. */
  prompt?: string | null;
  /** The reference file paths the job that made it carried. */
  reference_images?: string[];
}

export interface ProjectImageListOptions {
  assetId?: string | null;
  /** Search over the name, folder, framing, label and prompt, as the library's search box. */
  query?: string;
}

export interface ProjectImageCounts {
  all: number;
  unassigned: number;
  character: number;
  location: number;
  object: number;
  storyboard: number;
}

/** The asset each producing job was run for, where a job names one. */
function jobAssets(model: ProjectModel, db: Database.Database): Map<string, string> {
  const jobIds = [...new Set(model.images.map((image) => image.source_job_id).filter(Boolean))] as string[];
  const byJob = new Map<string, string>();
  for (let start = 0; start < jobIds.length; start += 500) {
    const chunk = jobIds.slice(start, start + 500);
    const rows = db.prepare(`SELECT id, params_json FROM jobs WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as Array<{
      id: string;
      params_json: string;
    }>;
    for (const row of rows) {
      try {
        const params = JSON.parse(row.params_json);
        const assetId =
          typeof params.asset_id === "string"
            ? params.asset_id
            : params.folder &&
                params.folder.target_kind !== "shot" &&
                params.folder.target_kind !== "scene" &&
                typeof params.folder.target_id === "string"
              ? params.folder.target_id
              : null;
        if (assetId) byJob.set(row.id, assetId);
      } catch {
        /* unreadable params cost only the origin */
      }
    }
  }
  return byJob;
}

export function listProjectImages(
  projectId: string,
  filter?: ImageFilter,
  db?: Database.Database,
  options?: ProjectImageListOptions,
): ProjectAssetImage[] {
  const targetDb = db || getDb();
  const model = projectModel(projectId, targetDb);
  if (!model) return [];
  const assetsById = new Map(model.assets.map((asset) => [asset.id, asset]));
  const origins = jobAssets(model, targetDb);
  const rows = model.images
    .filter((image) => {
      const asset = image.asset_id ? assetsById.get(image.asset_id) : undefined;
      if (filter === "unassigned" && image.asset_id) return false;
      if (filter && filter !== "all" && filter !== "unassigned" && asset?.kind !== filter) return false;
      return !options?.assetId || image.asset_id === options.assetId;
    })
    .map((image): ProjectAssetImage => {
      const asset = image.asset_id ? assetsById.get(image.asset_id) : undefined;
      return {
        ...imageView(image),
        asset_name: asset?.name ?? null,
        asset_kind: asset?.kind ?? null,
        prompt: image.prompt,
        reference_images: sidecarReferences(model, image.sidecar),
        origin_asset_id: image.source_job_id ? (origins.get(image.source_job_id) ?? null) : null,
      };
    })
    .filter((image) => imageMatches(image, options?.query))
    .sort((a, b) =>
      compareFavoriteMedia(
        { favorite: a.is_favorite ? 1 : 0, createdAt: a.created_at, id: a.id },
        { favorite: b.is_favorite ? 1 : 0, createdAt: b.created_at, id: b.id },
      ),
    );
  return rows;
}

function imageMatches(image: ProjectAssetImage, query: string | undefined): boolean {
  const needle = query?.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [image.name, image.asset_name, image.role, image.label, image.prompt].some(
    (field) => typeof field === "string" && field.toLocaleLowerCase().includes(needle),
  );
}

/** One numbered page of the Images library: `limit` stacks from `offset`, each with every version, and how many the query holds. */
export function listProjectImageStacksAt(
  projectId: string,
  filter: ImageFilter,
  limit: number,
  offset: number,
  db?: Database.Database,
  query?: string,
): { images: ProjectAssetImage[]; total: number } {
  const page = stackPage(
    listProjectImages(projectId, filter, db),
    (image) => image.parent_image_id,
    (image) => imageMatches(image, query),
    limit,
    offset,
  );
  return { images: page.items, total: page.total };
}

/** How many stacks each of the Images library's filters holds under one search. */
export function countProjectImageStacks(projectId: string, db?: Database.Database, query?: string): ProjectImageCounts {
  const counts: ProjectImageCounts = { all: 0, unassigned: 0, character: 0, location: 0, object: 0, storyboard: 0 };
  const images = listProjectImages(projectId, "all", db);
  for (const filter of Object.keys(counts) as Array<keyof ProjectImageCounts>) {
    const rows =
      filter === "all" ? images : images.filter((image) => (filter === "unassigned" ? !image.asset_id : image.asset_kind === filter));
    counts[filter] = groupStacks(rows, (image) => image.parent_image_id).filter((stack) =>
      stack.some((image) => imageMatches(image, query)),
    ).length;
  }
  return counts;
}
