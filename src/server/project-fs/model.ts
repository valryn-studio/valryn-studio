import { derivedId } from "./ids";
import { readFileSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { resolveVideoDimensions } from "../../media/dims";
import { getDb } from "../db/connection";
import {
  IMAGE_ENGINES,
  MUSIC_ENGINES,
  VIDEO_ENGINES,
  type ImageEngine,
  type MusicEngine,
  type VideoEngine,
} from "../../providers/fixtures";
import { storedFolderMediaPath } from "../media/paths";
import { once } from "./read-once";
import { voiceName } from "../voices/project";
import {
  imageNameFor,
  nameFromFilename,
  sceneLabel,
  storyboardFolderName,
  shotLabel,
  shotMediaName,
  stepNameFor,
  MEDIA_WORDS,
  ROLE_LABELS,
  STEP_NAMES,
} from "../media/step-names";
import { AUDIO_POLICY_DEFAULTS, type QwenVoice, type CharacterFile, type ProjectFile, type ShotFile, type SidecarFile } from "./format";
import { currentTake, scanProjectSync, type ProjectMedia, type ScannedEntity, type ScannedProject } from "./scan";
import { buildChildrenMap, downstreamFromChildren } from "./lineage";
import { projectChangeVersion, subscribeProjectChangesOnce, watchProject } from "./watch";

/*
  A registered project folder, read as the records every screen, the create
  bar, and the queue work with.

  There is no copy. The folder is read (the scan only re-reads files that
  changed), turned into records here, and kept until the folder changes: the
  folder watcher, or one of Valryn's own edits, discards it. Every edit is a
  file edit (see edit.ts), so what the app shows is the folder.
*/

type Row = Record<string, any>;

// ---------------------------------------------------------------------------
// Records

export interface ProjectRecord {
  id: string;
  name: string;
  aspect_ratio: any;
  video_quality: any;
  image_quality: any;
  resolution: string;
  style_preset: string;
  audio_dialogue: "native" | "post";
  audio_music: "native" | "post";
  audio_sfx: "native" | "post";
  narrator: QwenVoice | null;
  /** The built-in models a call uses when it names none (valryn.json; the default when omitted there). */
  music_engine: MusicEngine;
  image_engine: ImageEngine;
  video_engine: VideoEngine;
  script_text: string | null;
  created_at: string;
  updated_at: string;
}

export type AssetKind = "character" | "location" | "object" | "storyboard";

export interface AssetRecord {
  id: string;
  project_id: string;
  kind: AssetKind;
  shot_id: string | null;
  name: string;
  description: string | null;
  camera_framing: string;
  reference_prompt: string | null;
  reference_prompt_source: string | null;
  appearance_notes: string | null;
  performance_notes: string | null;
  qwen_voice: QwenVoice | null;
  is_voice_only: number;
  created_at: string;
  /** The asset's folder; for a storyboard folder, its shot's folder. */
  folder: string;
  /** The entity's favorite, as a project-relative path, when one is set. */
  favorite_path: string | null;
  /** Distinct scenes referencing this asset (location, cast, or conditioning). */
  used_in_scenes_count?: number;
  /** Distinct shots referencing this asset (cast or conditioning). */
  used_in_shots_count?: number;
  /** Scenes, shots, characters, or external media blocking deletion of this asset. */
  blocked_by?: string[];
  /** Scenes and shots using this asset, for direct navigation from the asset inspector. */
  used_in?: Array<{ kind: "scene" | "shot"; id: string; scene_id: string; label: string }>;
}

export interface ImageRecord {
  id: string;
  asset_id: string | null;
  role: any;
  name: string;
  is_favorite: boolean;
  label: string | null;
  file_path: string;
  width: number | null;
  height: number | null;
  source: "upload" | "generation";
  source_job_id: string | null;
  prompt: string | null;
  seed: number | null;
  created_at: string;
  /** File modification time in ms, used to version card image URLs past Next.js's image cache. */
  modified_ms: number;
  /** Project-relative path. */
  path: string;
  sidecar: SidecarFile | null;
  /** The film agent's review score (review_media), or null before one. */
  review_score: number | null;
  /** Id of the parent image (or video) this image was derived/edited from, if present in the project. */
  parent_image_id?: string | null;
  /** Basename (without extension) of the parent file this image was derived from. */
  parent_name?: string | null;
  /** Leaf-first downstream files made from this image (must be deleted first). */
  blocked_by?: string[];
}

export interface GenerationRecord {
  id: string;
  project_id: string;
  shot_id: string | null;
  asset_id: string | null;
  scene_id: string | null;
  /** True for the cut's own audio in cut/audio/: it belongs to the film's assembly. */
  in_cut: boolean;
  /** For a designed voice in voices/: the characters that speak in it. */
  voice_of: string[];
  parent_generation_id: string | null;
  media_kind: "video" | "audio";
  file_path: string;
  thumb_path: string | null;
  duration_s: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  aspect_ratio: string | null;
  has_audio: number;
  has_alpha: number | null;
  name: string;
  is_favorite: number;
  prompt_json: string;
  prompt_mode: string | null;
  model_id: string | null;
  seed: number | null;
  job_id: string | null;
  created_at: string;
  /** File modification time in ms, used to version card thumbnail URLs past Next.js's image cache. */
  modified_ms: number;
  path: string;
  sidecar: SidecarFile | null;
  /** The film agent's review score (review_media), or null before one. */
  review_score: number | null;
  /** Basename (without extension) of the parent file this generation was derived from. */
  parent_name?: string | null;
  /** Leaf-first downstream files made from this generation (must be deleted first). */
  blocked_by?: string[];
}

export interface SceneRecord {
  id: string;
  project_id: string;
  order_index: number;
  name: string;
  description: string | null;
  location_asset_id: string | null;
  created_at: string;
  folder: string;
}

export interface AttachmentRecord {
  shot_id: string;
  asset_id: string;
  asset_image_id: string | null;
  slot_index: number;
}

export interface ReferenceRecord {
  shot_id: string;
  ref_kind: "image" | "video" | "audio";
  ref_id: string | null;
  file_path: string;
  label: string | null;
  created_at: string;
}

export interface ShotRecord {
  id: string;
  project_id: string;
  scene_id: string;
  order_index: number;
  mode: "T2VA" | "I2VA" | "FL2VA" | "L2VA" | "Ref2VA";
  duration_s: number;
  intent_json: string;
  prompt_json: string | null;
  description: string | null;
  prompt_override: string | null;
  /** The pinned take, by media id. */
  pinned_take_id: string | null;
  status: "ready" | "queued" | "running" | "done" | "failed";
  created_at: string;
  updated_at: string;
  scene_name: string;
  scene_order_index: number;
  scene_number: number;
  shot_number: number;
  /** The clip the shot shows: `currentTake()`, by media id. */
  current_generation_id: string | null;
  folder: string;
  data: ShotFile;
}

export interface ProjectModel {
  projectId: string;
  root: string;
  scan: ScannedProject;
  project: ProjectRecord;
  assets: AssetRecord[];
  images: ImageRecord[];
  generations: GenerationRecord[];
  scenes: SceneRecord[];
  shots: ShotRecord[];
  attachments: AttachmentRecord[];
  references: ReferenceRecord[];
  /** Every media file by id: images and generations alike. */
  media: Map<string, { path: string; kind: "image" | "video" | "audio"; sidecar: SidecarFile | null }>;
}

// ---------------------------------------------------------------------------
// Ids

export function storyboardAssetId(projectId: string, shotId: string): string {
  return derivedId(projectId, `storyboards:${shotId}`);
}

/** A media file's id: its sidecar's, else one derived from its path. */
export function mediaId(projectId: string, media: ProjectMedia): string {
  return media.sidecar?.id ?? derivedId(projectId, `media:${media.path}`);
}

// ---------------------------------------------------------------------------
// Building

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function settingNumber(media: ProjectMedia, key: string): number | null {
  const direct = (media.sidecar as Row | null)?.[key];
  if (typeof direct === "number") return direct;
  const setting = ((media.sidecar?.settings ?? {}) as Row)[key];
  return typeof setting === "number" ? setting : null;
}

function imageRole(media: ProjectMedia, storyboard: boolean): string {
  if (media.sidecar?.image_role) return media.sidecar.image_role;
  if (storyboard) return media.sidecar?.role === "closing" ? "closing" : "opening";
  return "view";
}

function mediaName(media: ProjectMedia, fallback: string): string {
  const named = (media.sidecar as Row | null)?.name;
  return typeof named === "string" && named.trim() ? named : fallback;
}

/**
 * A still that Valryn filed as `<role>-NN` is named for what owns it, "Mira · Sheet 02"
 * or "S14 · Shot 01 · Opening frame 01"; a file the user named keeps its own name.
 */
function ownedImageName(owner: string | undefined, filename: string): string {
  const match = /^(sheet|view|opening|closing|turnaround|extract)-(\d+)\.[^.]+$/i.exec(filename);
  if (!owner || !match) return imageNameFor(filename);
  return `${owner} · ${ROLE_LABELS[match[1].toLowerCase() as keyof typeof ROLE_LABELS]} ${match[2]}`;
}

/**
 * A step label with the file's own number, "Speech 03" for speech-03.mp3, so
 * no two files in a folder share a name. A name taken from the file the user
 * uploaded is theirs and stays as it is.
 */
function numbered(step: string, media: ProjectMedia): string {
  const original = (media.sidecar as Row | null)?.original_name;
  if (typeof original === "string" && step === nameFromFilename(original)) return step;
  const match = /^[a-z]+-(\d+)\.[^.]+$/i.exec(path.posix.basename(media.path));
  return match ? `${step} ${match[1]}` : step;
}

/** A clip's step in a shot: a render in takes/ is a take. */
function shotStep(step: string, media: ProjectMedia): string {
  return media.kind === "video" && step === STEP_NAMES.render && /\/takes\/[^/]+$/.test(media.path) ? MEDIA_WORDS.take : step;
}

export function allMedia(scan: ScannedProject): ProjectMedia[] {
  return [
    ...scan.characters.flatMap((entity) => entity.media),
    ...scan.locations.flatMap((entity) => entity.media),
    ...scan.objects.flatMap((entity) => entity.media),
    ...scan.scenes.flatMap((scene) => [...scene.media, ...scene.shots.flatMap((shot) => shot.media)]),
    ...scan.unassigned,
    ...scan.cut,
    ...scan.overlays,
    ...scan.voices,
  ];
}

/** A file an entity names: relative to its folder, else to the project. */
export function findMedia(all: ProjectMedia[], entityPath: string, relative: string | null | undefined): ProjectMedia | null {
  if (!relative) return null;
  return all.find((item) => item.path === `${entityPath}/${relative}`) ?? all.find((item) => item.path === relative) ?? null;
}

export function shotMode(shot: ShotFile, hasCast: boolean): ShotRecord["mode"] {
  const conditioning = shot.conditioning;
  if (conditioning?.mode === "start") return "I2VA";
  if (conditioning?.mode === "start_end") return "FL2VA";
  if (conditioning?.mode === "references") return "Ref2VA";
  if (shot.generator) return shot.generator === "references" ? "Ref2VA" : "T2VA";
  return hasCast ? "Ref2VA" : "T2VA";
}

/** Intent fields the folder keeps as they are, beyond the named shot.json fields. */
export const INTENT_EXTRAS = ["transition", "narration", "audio_events", "time_context"] as const;

function readScript(root: string): string | null {
  try {
    return readFileSync(path.join(root, "script.md"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function policy(value: unknown, fallback: "native" | "post"): "native" | "post" {
  return value === "native" || value === "post" ? value : fallback;
}

/** valryn.json as the project record, with the defaults the format documents. */
export function projectRecord(file: ProjectFile, script: string | null): ProjectRecord {
  const extra = file as Row;
  const frame = resolveVideoDimensions(file.aspect_ratio, file.video_quality);
  return {
    id: file.id,
    name: file.name,
    aspect_ratio: file.aspect_ratio,
    video_quality: file.video_quality,
    image_quality: file.image_quality,
    resolution: `${frame.width}x${frame.height}`,
    style_preset: file.style_preset,
    audio_dialogue: policy(extra.audio_dialogue, AUDIO_POLICY_DEFAULTS.audio_dialogue),
    audio_music: policy(extra.audio_music, AUDIO_POLICY_DEFAULTS.audio_music),
    audio_sfx: policy(extra.audio_sfx, AUDIO_POLICY_DEFAULTS.audio_sfx),
    narrator: file.narrator ?? null,
    music_engine: file.music_engine ?? MUSIC_ENGINES[0],
    image_engine: file.image_engine ?? IMAGE_ENGINES[0],
    video_engine: file.video_engine ?? VIDEO_ENGINES[0],
    script_text: script,
    created_at: typeof extra.created_at === "string" ? extra.created_at : "",
    updated_at: typeof extra.updated_at === "string" ? extra.updated_at : "",
  };
}

/** The asset that owns an image, when the image lives in an asset's folder. */
export function stillOwner(scan: ScannedProject, media: ProjectMedia): ScannedEntity<CharacterFile> | null {
  if (media.kind !== "image") return null;
  return (
    ([...scan.characters, ...scan.locations, ...scan.objects].find((entity) => media.path.startsWith(`${entity.path}/`)) as
      ScannedEntity<CharacterFile> | undefined) ?? null
  );
}

export function buildModel(projectId: string, scan: ScannedProject, script: string | null): ProjectModel {
  if (!scan.project) throw new Error("valryn.json is missing or invalid.");
  if (scan.project.id !== projectId) throw new Error("The folder now has a different project id. Reopen it.");
  const project = projectRecord(scan.project, script);

  const model: ProjectModel = {
    projectId,
    root: scan.root,
    scan,
    project,
    assets: [],
    images: [],
    generations: [],
    scenes: [],
    shots: [],
    attachments: [],
    references: [],
    media: new Map(),
  };
  const all = allMedia(scan);
  const assetIdByName = new Map<string, string>();

  const image = (media: ProjectMedia, assetId: string | null, storyboard: boolean, favorite: boolean, owner?: string) => {
    const id = mediaId(projectId, media);
    const settings = (media.sidecar?.settings ?? {}) as Row;
    const sidecar = (media.sidecar ?? {}) as Row;
    model.media.set(id, { path: media.path, kind: "image", sidecar: media.sidecar });
    model.images.push({
      id,
      asset_id: assetId,
      role: imageRole(media, storyboard),
      name: mediaName(media, ownedImageName(owner, path.basename(media.path))),
      is_favorite: favorite,
      label: typeof sidecar.label === "string" ? sidecar.label : null,
      file_path: storedFolderMediaPath(projectId, media.path),
      width: typeof settings.width === "number" ? settings.width : null,
      height: typeof settings.height === "number" ? settings.height : null,
      source: media.sidecar?.origin === "valryn" ? "generation" : "upload",
      source_job_id: media.sidecar?.job_id ?? null,
      prompt: media.sidecar?.prompt ?? null,
      seed: media.sidecar?.seed ?? null,
      created_at: media.sidecar?.created_at ?? iso(media.modifiedMs),
      modified_ms: Math.floor(media.modifiedMs),
      path: media.path,
      sidecar: media.sidecar,
      review_score: media.sidecar?.review?.score ?? null,
    });
  };

  const generation = (
    media: ProjectMedia,
    owner: { shot_id?: string; asset_id?: string; scene_id?: string; cut?: boolean; voice_of?: string[] },
    name: string,
    flags: { favorite?: boolean },
  ) => {
    if (media.kind === "image") return;
    const id = mediaId(projectId, media);
    const sidecar = (media.sidecar ?? {}) as Row;
    const settings = (sidecar.settings ?? {}) as Row;
    const prompt = typeof sidecar.prompt === "string" ? sidecar.prompt : "";
    /*
      Music and SFX say so in their role. Other audio in a shot's audio/ is
      speech, an excerpt (excerpt_audio) included; other audio in a scene's audio/ is only audio. A video keeps the
      sidecar's prompt_mode, because a background-removed render must stay out
      of the current take exactly as currentTake() leaves it out.
    */
    const audioKind: "music" | "sfx" | "speech" | "voice" | "other" =
      sidecar.role === "music" || sidecar.role === "sfx" || sidecar.role === "voice"
        ? sidecar.role
        : typeof sidecar.prompt_mode === "string" && sidecar.prompt_mode !== "tts" && sidecar.prompt_mode !== "excerpt"
          ? "other"
          : owner.scene_id || owner.asset_id || (!owner.shot_id && sidecar.role !== "speech")
            ? "other"
            : "speech";
    const promptJson =
      media.kind === "audio"
        ? {
            ...settings,
            text: prompt,
            audio_kind: audioKind === "other" ? (settings.audio_kind ?? "other") : audioKind,
            voice_id: settings.voice_id ?? null,
            voice_name: settings.voice_name ?? null,
            language_code: settings.language_code ?? null,
            ...(typeof sidecar.original_name === "string" ? { original_name: sidecar.original_name } : {}),
          }
        : {
            text: prompt,
            authored_prompt: prompt,
            ...(typeof sidecar.expanded_prompt === "string" ? { expanded_prompt: sidecar.expanded_prompt } : {}),
            ...(typeof sidecar.original_name === "string" ? { original_name: sidecar.original_name } : {}),
          };
    model.media.set(id, { path: media.path, kind: media.kind, sidecar: media.sidecar });
    model.generations.push({
      id,
      project_id: projectId,
      shot_id: owner.shot_id ?? null,
      asset_id: owner.asset_id ?? null,
      scene_id: owner.scene_id ?? null,
      in_cut: owner.cut === true,
      voice_of: owner.voice_of ?? [],
      parent_generation_id: typeof sidecar.parent === "string" ? sidecar.parent : null,
      media_kind: media.kind,
      file_path: storedFolderMediaPath(projectId, media.path),
      // The media route renders and caches a video's poster frame on request; a card shows it instead of loading the clip.
      thumb_path: media.kind === "video" ? `${storedFolderMediaPath(projectId, media.path)}?thumbnail=1` : null,
      duration_s: settingNumber(media, "duration_s"),
      fps: settingNumber(media, "fps") ?? (media.kind === "video" ? 24 : null),
      width: typeof settings.width === "number" ? settings.width : null,
      height: typeof settings.height === "number" ? settings.height : null,
      aspect_ratio: typeof settings.aspect_ratio === "string" ? settings.aspect_ratio : null,
      has_audio: sidecar.has_audio === false ? 0 : 1,
      has_alpha: typeof sidecar.has_alpha === "boolean" ? (sidecar.has_alpha ? 1 : 0) : null,
      name: mediaName(media, name),
      is_favorite: flags.favorite || sidecar.favorite === true ? 1 : 0,
      prompt_json: JSON.stringify(promptJson),
      prompt_mode:
        media.kind === "audio"
          ? typeof sidecar.prompt_mode === "string"
            ? sidecar.prompt_mode
            : audioKind === "speech"
              ? "tts"
              : audioKind === "other"
                ? null
                : audioKind
          : typeof sidecar.prompt_mode === "string"
            ? sidecar.prompt_mode
            : null,
      model_id: sidecar.model ?? null,
      seed: sidecar.seed ?? null,
      job_id: sidecar.job_id ?? null,
      created_at: sidecar.created_at ?? iso(media.modifiedMs),
      modified_ms: Math.floor(media.modifiedMs),
      path: media.path,
      sidecar: media.sidecar,
      review_score: media.sidecar?.review?.score ?? null,
    });
  };

  /** What a clip outside a shot is called: the step that made it, never its file name. */
  const stepName = (media: ProjectMedia): string => {
    const sidecar = (media.sidecar ?? {}) as Row;
    const mode = typeof sidecar.prompt_mode === "string" ? sidecar.prompt_mode : null;
    const original = typeof sidecar.original_name === "string" ? sidecar.original_name : null;
    if (media.kind === "audio" && !mode) {
      return sidecar.role === "music"
        ? "Music"
        : sidecar.role === "sfx"
          ? "SFX"
          : sidecar.role === "speech"
            ? "Speech"
            : imageNameFor(path.basename(media.path));
    }
    return mode === "tts" ? MEDIA_WORDS.speech : stepNameFor(mode, original);
  };

  const entities = [
    ...scan.characters.map((entity) => ({ entity, kind: "character" as const })),
    ...scan.locations.map((entity) => ({ entity, kind: "location" as const })),
    ...scan.objects.map((entity) => ({ entity, kind: "object" as const })),
  ];
  for (const { entity, kind } of entities) {
    const data = entity.data as CharacterFile & Row;
    assetIdByName.set(data.name.toLocaleLowerCase(), data.id);
    const favoritePath = data.favorite ? `${entity.path}/${data.favorite}` : null;
    model.assets.push({
      id: data.id,
      project_id: projectId,
      kind,
      shot_id: null,
      name: data.name,
      description: data.description ?? null,
      camera_framing: typeof data.camera_framing === "string" ? data.camera_framing : kind === "location" ? "wide" : "medium",
      reference_prompt: data.reference_prompt ?? null,
      reference_prompt_source: data.reference_prompt
        ? typeof data.reference_prompt_source === "string"
          ? data.reference_prompt_source
          : "authored"
        : null,
      appearance_notes: data.appearance_notes ?? null,
      performance_notes: data.performance_notes ?? null,
      qwen_voice: kind === "character" ? (data.qwen_voice ?? null) : null,
      is_voice_only: data.is_voice_only ? 1 : 0,
      created_at: typeof data.created_at === "string" ? data.created_at : "",
      folder: entity.path,
      favorite_path: favoritePath,
    });
    for (const media of entity.media) {
      if (media.kind === "image") image(media, data.id, false, media.path === favoritePath, data.name);
      else
        generation(media, { asset_id: data.id }, `${data.name} · ${numbered(stepName(media), media)}`, {
          favorite: media.path === favoritePath,
        });
    }
  }

  // One entity per id (validation reports the duplicate). A copy left under an
  // interrupted reorder's temporary name gives way to the properly named one.
  const interrupted = (folder: string) => path.posix.basename(folder).includes(".valryn-reorder-");
  const firstOfEach = <T extends { path: string; data: { id: string } }>(items: T[], seen = new Set<string>()): T[] => {
    const kept = new Set<T>();
    for (const item of [...items].sort((a, b) => Number(interrupted(a.path)) - Number(interrupted(b.path)))) {
      if (!seen.has(item.data.id)) {
        seen.add(item.data.id);
        kept.add(item);
      }
    }
    return items.filter((item) => kept.has(item));
  };
  const shotIds = new Set<string>();
  firstOfEach(scan.scenes).forEach((scene, sceneIndex) => {
    const location = typeof scene.data.location === "string" ? (assetIdByName.get(scene.data.location.toLocaleLowerCase()) ?? null) : null;
    model.scenes.push({
      id: scene.data.id,
      project_id: projectId,
      order_index: sceneIndex,
      name: scene.data.name,
      description: scene.data.description ?? null,
      location_asset_id: location,
      created_at: typeof (scene.data as Row).created_at === "string" ? (scene.data as Row).created_at : "",
      folder: scene.path,
    });
    for (const media of scene.media) {
      if (media.kind !== "audio") continue;
      const cue = media.sidecar?.role === "music" ? MEDIA_WORDS.music : media.sidecar?.role === "sfx" ? MEDIA_WORDS.sfx : MEDIA_WORDS.audio;
      generation(media, { scene_id: scene.data.id }, `${sceneLabel(sceneIndex + 1)} · ${numbered(cue, media)}`, {});
    }
    firstOfEach(scene.shots, shotIds).forEach((shot, shotIndex) =>
      addShot(model, all, assetIdByName, scene.data, sceneIndex, shot, shotIndex, image, generation),
    );
  });

  for (const media of scan.unassigned) {
    if (media.kind === "image") image(media, null, false, (media.sidecar as Row | null)?.favorite === true);
    else generation(media, {}, numbered(stepName(media), media), {});
  }
  for (const media of scan.cut) {
    const cue =
      media.sidecar?.role === "music" ? MEDIA_WORDS.music : media.sidecar?.role === "speech" ? MEDIA_WORDS.narration : MEDIA_WORDS.audio;
    generation(media, { cut: true }, `${MEDIA_WORDS.cut} · ${numbered(cue, media)}`, {});
  }
  for (const media of scan.voices) {
    const settings = ((media.sidecar as Row | null)?.settings ?? {}) as Row;
    const customName = typeof settings.voice_name === "string" ? settings.voice_name : null;
    const voiceOf = scan.characters
      .filter((character) => (character.data.qwen_voice as { reference_audio?: string } | null | undefined)?.reference_audio === media.path)
      .map((character) => character.data.id);
    generation(
      media,
      { voice_of: voiceOf },
      voiceName(media.path, typeof settings.voice_design === "string" ? settings.voice_design : null, customName),
      {},
    );
  }
  // A sidecar names the file it was made from by path; the record names it by id.
  const idByPath = new Map([...model.media].map(([id, entry]) => [entry.path, id]));
  const childrenByPath = buildChildrenMap(model.media.values());
  const downstreamFor = (targetPath: string): string[] => downstreamFromChildren(childrenByPath, [targetPath]);
  for (const img of model.images) {
    let parentPath: string | null = typeof img.sidecar?.parent === "string" ? img.sidecar.parent : null;
    if (!parentPath && img.sidecar?.references?.length) {
      // Only link stills derived within the same folder (e.g. sheet-01 -> view-01 or opening-01 -> opening-02).
      // Cross-folder references (e.g. a storyboard referencing a character sheet) still block deletion via
      // downstreamFor(), but are not edits of that sheet.
      const dir = path.posix.dirname(img.path);
      const sameDir = img.sidecar.references.find(
        (ref) => ref.path !== img.path && path.posix.dirname(ref.path) === dir && idByPath.has(ref.path),
      );
      if (sameDir) parentPath = sameDir.path;
    }
    img.parent_name = parentPath ? path.posix.parse(parentPath).name : null;
    img.parent_image_id = parentPath ? (idByPath.get(parentPath) ?? null) : null;
    const blocked = downstreamFor(img.path);
    if (blocked.length) img.blocked_by = blocked;
  }
  for (const item of model.generations) {
    let parentPath = item.parent_generation_id;
    // For V2V takes without an explicit sidecar.parent, link to the first video reference in the same shot.
    if (!parentPath && item.media_kind === "video" && item.sidecar?.references?.length) {
      const videoRef = item.sidecar.references.find((ref) => /\.(mp4|webm|mov|mkv)$/i.test(ref.path) && idByPath.has(ref.path));
      if (videoRef) parentPath = videoRef.path;
    }
    item.parent_name = parentPath ? path.posix.parse(parentPath).name : null;
    item.parent_generation_id = parentPath ? (idByPath.get(parentPath) ?? null) : null;
    const blocked = downstreamFor(item.path);
    if (blocked.length) item.blocked_by = blocked;
  }

  // Compute asset dependency counts and blockers without importing ops/lib/projects.ts (avoids circular import).
  const shotCondPaths = (shot: ScannedEntity<ShotFile>): string[] => {
    const cond = shot.data.conditioning;
    if (!cond) return [];
    const list: string[] = cond.mode === "references" ? cond.references : cond.mode === "start_end" ? [cond.start, cond.end] : [cond.start];
    return list.filter(Boolean).flatMap((entry) => [entry, path.posix.normalize(path.posix.join(shot.path, entry))]);
  };
  for (const asset of model.assets) {
    if (asset.kind === "storyboard") continue;
    const same = (value: unknown) => typeof value === "string" && value.toLocaleLowerCase() === asset.name.toLocaleLowerCase();
    const inside = (value: unknown) => typeof value === "string" && value.startsWith(`${asset.folder}/`);
    const scenes = new Set<string>();
    const shots = new Set<string>();
    const blocked: string[] = [];
    for (const scene of scan.scenes) {
      if (same(scene.data.location)) {
        scenes.add(scene.data.id);
        blocked.push(scene.path);
      }
      for (const shot of scene.shots) {
        const cast = shot.data.cast;
        const inCast = Boolean(cast?.characters?.some(same) || cast?.locations?.some(same) || cast?.objects?.some(same));
        const inCond = shotCondPaths(shot).some((entry) => same(entry) || inside(entry));
        if (inCast || inCond) {
          shots.add(shot.data.id);
          scenes.add(scene.data.id);
          blocked.push(shot.path);
        }
      }
    }
    for (const character of scan.characters) {
      if (character.data.id === asset.id) continue;
      if (
        inside(character.data.face_source) ||
        inside((character.data.qwen_voice as { reference_audio?: string } | null | undefined)?.reference_audio)
      ) {
        blocked.push(character.path);
      }
    }
    for (const [, entry] of model.media) {
      if (!inside(entry.path)) continue;
      for (const down of downstreamFor(entry.path)) {
        if (!inside(down)) blocked.push(down);
      }
    }
    asset.used_in_scenes_count = scenes.size;
    asset.used_in_shots_count = shots.size;
    asset.blocked_by = [...new Set(blocked)];
    const usedIn: Array<{ kind: "scene" | "shot"; id: string; scene_id: string; label: string }> = [];
    for (const scene of model.scenes) {
      if (scenes.has(scene.id) && !model.shots.some((s) => s.scene_id === scene.id && shots.has(s.id))) {
        usedIn.push({ kind: "scene", id: scene.id, scene_id: scene.id, label: `${sceneLabel(scene.order_index + 1)} · ${scene.name}` });
      }
    }
    for (const shot of model.shots) {
      if (shots.has(shot.id)) {
        const desc = shot.description ? ` · ${shot.description}` : "";
        usedIn.push({
          kind: "shot",
          id: shot.id,
          scene_id: shot.scene_id,
          label: `${shotLabel(shot.scene_number, shot.shot_number)}${desc}`,
        });
      }
    }
    if (usedIn.length) asset.used_in = usedIn;
  }
  return model;
}

function addShot(
  model: ProjectModel,
  all: ProjectMedia[],
  assetIdByName: Map<string, string>,
  sceneData: { id: string; name: string },
  sceneIndex: number,
  shot: ScannedEntity<ShotFile>,
  shotIndex: number,
  image: (media: ProjectMedia, assetId: string | null, storyboard: boolean, favorite: boolean, owner?: string) => void,
  generation: (media: ProjectMedia, owner: { shot_id?: string }, name: string, flags: { favorite?: boolean }) => void,
): void {
  const { projectId, scan } = model;
  const data = shot.data as ShotFile & Row;
  const castNames = [...(data.cast?.characters ?? []), ...(data.cast?.locations ?? []), ...(data.cast?.objects ?? [])];
  const mode = shotMode(data, castNames.length > 0);
  const conditioning = data.conditioning;
  const anchor = (relative: string | undefined) => {
    const media = findMedia(all, shot.path, relative);
    return media ? storedFolderMediaPath(projectId, media.path) : null;
  };
  const plan = data.storyboard_plan as Row | null | undefined;
  const intent: Row = {
    action: data.action ?? "",
    ...(data.shot_size ? { shot_size: data.shot_size } : {}),
    ...(data.camera ? { camera: data.camera } : {}),
    ...(data.dialogue?.length ? { dialogue: data.dialogue } : {}),
    ...(data.soundscape ? { soundscape: data.soundscape } : {}),
    ...(data.music ? { music: data.music } : {}),
    ...(data.avoid ? { avoid: data.avoid } : {}),
    ...(plan
      ? {
          storyboards: Object.fromEntries(
            Object.entries({
              first: plan.first,
              last: plan.last,
              continues_previous: plan.continues_previous ? true : undefined,
            }).filter(([, value]) => value !== undefined && value !== null),
          ),
        }
      : {}),
  };
  for (const key of INTENT_EXTRAS) if (data[key] !== undefined) intent[key] = data[key];
  intent.frame_anchors =
    conditioning && conditioning.mode !== "references"
      ? { start: anchor(conditioning.start), end: conditioning.mode === "start_end" ? anchor(conditioning.end) : null }
      : { start: null, end: null };
  const pinned = findMedia(all, shot.path, data.pinned_take);
  const current = currentTake(shot);
  model.shots.push({
    id: data.id,
    project_id: projectId,
    scene_id: sceneData.id,
    order_index: shotIndex,
    mode,
    duration_s: data.duration_s,
    intent_json: JSON.stringify(intent),
    prompt_json: null,
    description: data.description ?? null,
    prompt_override: data.video_prompt ?? null,
    pinned_take_id: pinned && pinned.kind === "video" ? mediaId(projectId, pinned) : null,
    status: current ? "done" : "ready",
    created_at: typeof data.created_at === "string" ? data.created_at : "",
    updated_at: typeof data.updated_at === "string" ? data.updated_at : "",
    scene_name: sceneData.name,
    scene_order_index: sceneIndex,
    scene_number: sceneIndex + 1,
    shot_number: shotIndex + 1,
    current_generation_id: current ? mediaId(projectId, current) : null,
    folder: shot.path,
    data,
  });

  /*
    What the shot renders with. A References shot's `conditioning.references`
    is the whole list, in order: an asset name is that asset with its
    favorite still, a path to one of an asset's stills is that asset with
    that still, and any other path is that file. Otherwise the cast are the
    references. Renders an agent starts resolve the same shot the same way.
  */
  let slot = 0;
  const attached = new Set<string>();
  const attach = (assetId: string, imageId: string | null) => {
    const key = `${assetId}:${imageId ?? ""}`;
    if (attached.has(key)) return;
    attached.add(key);
    model.attachments.push({ shot_id: data.id, asset_id: assetId, asset_image_id: imageId, slot_index: slot++ });
  };
  if (conditioning?.mode === "references") {
    for (const entry of conditioning.references) {
      const assetId = assetIdByName.get(entry.toLocaleLowerCase());
      if (assetId) {
        attach(assetId, null);
        continue;
      }
      const media = findMedia(all, shot.path, entry);
      if (!media) continue;
      const owner = stillOwner(scan, media);
      if (owner) {
        attach(owner.data.id, mediaId(projectId, media));
        continue;
      }
      model.references.push({
        shot_id: data.id,
        ref_kind: media.kind,
        ref_id: mediaId(projectId, media),
        file_path: storedFolderMediaPath(projectId, media.path),
        label: null,
        created_at: media.sidecar?.created_at ?? iso(media.modifiedMs),
      });
    }
  } else {
    for (const name of castNames) {
      const assetId = assetIdByName.get(name.toLocaleLowerCase());
      if (assetId) attach(assetId, null);
    }
  }

  if (shot.media.some((media) => media.kind === "image")) {
    const kfAsset = storyboardAssetId(projectId, data.id);
    model.assets.push({
      id: kfAsset,
      project_id: projectId,
      kind: "storyboard",
      shot_id: data.id,
      name: storyboardFolderName(sceneIndex + 1, shotIndex + 1, data.description ?? null),
      description: null,
      camera_framing: "medium",
      reference_prompt: null,
      reference_prompt_source: null,
      appearance_notes: null,
      performance_notes: null,
      qwen_voice: null,
      is_voice_only: 0,
      created_at: "",
      folder: shot.path,
      favorite_path: null,
    });
  }
  for (const media of shot.media) {
    if (media.kind === "image") {
      image(
        media,
        storyboardAssetId(projectId, data.id),
        true,
        (media.sidecar as Row | null)?.favorite === true,
        shotLabel(sceneIndex + 1, shotIndex + 1),
      );
    } else {
      const sidecar = (media.sidecar ?? {}) as Row;
      const made = typeof sidecar.prompt_mode === "string" ? sidecar.prompt_mode : null;
      const original = typeof sidecar.original_name === "string" ? sidecar.original_name : null;
      const step =
        media.kind === "video"
          ? stepNameFor(made ?? mode, original)
          : media.sidecar?.role === "music"
            ? "Music"
            : media.sidecar?.role === "sfx"
              ? "SFX"
              : made && made !== "tts"
                ? stepNameFor(made, original)
                : MEDIA_WORDS.speech;
      generation(media, { shot_id: data.id }, shotMediaName(sceneIndex + 1, shotIndex + 1, numbered(shotStep(step, media), media)), {});
    }
  }
}

// ---------------------------------------------------------------------------
// Loading

interface CachedModel {
  model: ProjectModel;
  version: number;
}

const globalModels = globalThis as unknown as { __valrynModels?: Map<string, CachedModel> };
const models: Map<string, CachedModel> = (globalModels.__valrynModels ??= new Map());

/**
 * Watch the folder, and tell open workspaces when it changed — an agent's
 * edit, a landed render, or Valryn's own — so every screen shows the folder.
 */
function watchLive(projectId: string, root: string): void {
  watchProject(projectId, root);
  subscribeProjectChangesOnce(projectId, "workspaces", () => {
    void import("../queue/worker")
      .then(({ getQueueWorker }) => {
        getQueueWorker().notify({ projectId, type: "project-changed", status: "synced" });
      })
      .catch(() => {
        /* a closed stream has nobody to tell */
      });
  });
}

/** Drop a project's model; the next read rebuilds it from the folder. */
export function invalidateProjectModel(projectId: string): void {
  models.delete(projectId);
}

export function projectRootPath(projectId: string, db: Database.Database = getDb()): string | null {
  const row = db.prepare("SELECT absolute_path FROM project_roots WHERE project_id = ?").get(projectId) as
    { absolute_path: string } | undefined;
  return row?.absolute_path ?? null;
}

/**
 * The project's records, read from its folder, or null for a project that is
 * not registered. A folder that cannot be read throws: an unreadable project
 * is an error to show, never an empty one.
 */
export function projectModel(projectId: string, db: Database.Database = getDb()): ProjectModel | null {
  return once(`model:${projectId}`, () => readModel(projectId, db));
}

function readModel(projectId: string, db: Database.Database): ProjectModel | null {
  const root = projectRootPath(projectId, db);
  if (!root) return null;
  // The watcher's change count says whether the folder moved on since the model was built.
  if (!process.env.VITEST) {
    try {
      watchLive(projectId, root);
    } catch {
      /* unwatched folders are simply never cached */
    }
  }
  const version = projectChangeVersion(projectId, root);
  const cached = models.get(projectId);
  if (cached && version !== null && cached.version === version && cached.model.root === root) return cached.model;
  const model = buildModel(projectId, scanProjectSync(root), readScript(root));
  if (version !== null) models.set(projectId, { model, version });
  return model;
}

/** `projectModel` for callers that need the project to exist. */
export function requireProjectModel(projectId: string, db: Database.Database = getDb()): ProjectModel {
  const model = projectModel(projectId, db);
  if (!model) throw Object.assign(new Error("Project not found."), { status: 404 });
  return model;
}

/**
 * The registered project that owns an entity or media id, for accessors that
 * are handed only an id. A copied project carries the same ids as its source,
 * so a caller that knows its project passes `projectId` and only that project
 * is searched; without it the most recently opened owner wins.
 */
export function modelOwning(
  id: string,
  find: (model: ProjectModel) => boolean,
  db: Database.Database = getDb(),
  projectId?: string,
): ProjectModel | null {
  if (projectId) {
    const model = projectModel(projectId, db);
    return model && find(model) ? model : null;
  }
  const roots = db.prepare("SELECT project_id FROM project_roots ORDER BY last_opened_at DESC").all() as Array<{ project_id: string }>;
  for (const { project_id } of roots) {
    let model: ProjectModel | null;
    try {
      model = projectModel(project_id, db);
    } catch {
      continue;
    }
    if (model && find(model)) return model;
  }
  return null;
}

export interface SharedId {
  id: string;
  kind: "asset" | "scene" | "shot" | "media";
  path: string;
  also_in: Array<{ project_id: string; name: string }>;
}

/**
 * Ids this project shares with other registered projects: a copied folder,
 * or an asset brought in with import_asset (which keeps its id). Every lookup
 * an op makes names its project, so a shared id never routes there; this only
 * makes the overlap visible.
 */
export function sharedIds(projectId: string, db: Database.Database = getDb()): SharedId[] {
  const model = projectModel(projectId, db);
  if (!model) return [];
  const mine = new Map<string, Omit<SharedId, "also_in">>();
  for (const asset of model.assets)
    if (asset.kind !== "storyboard") mine.set(asset.id, { id: asset.id, kind: "asset", path: asset.folder });
  for (const scene of model.scenes) mine.set(scene.id, { id: scene.id, kind: "scene", path: scene.folder });
  for (const shot of model.shots) mine.set(shot.id, { id: shot.id, kind: "shot", path: shot.folder });
  for (const [id, media] of model.media) if (!mine.has(id)) mine.set(id, { id, kind: "media", path: media.path });
  const found = new Map<string, SharedId>();
  const roots = db.prepare("SELECT project_id, name FROM project_roots WHERE project_id != ? ORDER BY name").all(projectId) as Array<{
    project_id: string;
    name: string;
  }>;
  for (const other of roots) {
    let theirs: ProjectModel | null;
    try {
      theirs = projectModel(other.project_id, db);
    } catch {
      continue;
    }
    if (!theirs) continue;
    const ids = new Set<string>([
      ...theirs.assets.map((item) => item.id),
      ...theirs.scenes.map((item) => item.id),
      ...theirs.shots.map((item) => item.id),
      ...theirs.media.keys(),
    ]);
    for (const [id, entry] of mine) {
      if (!ids.has(id)) continue;
      const shared = found.get(id) ?? { ...entry, also_in: [] };
      shared.also_in.push({ project_id: other.project_id, name: other.name });
      found.set(id, shared);
    }
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}
