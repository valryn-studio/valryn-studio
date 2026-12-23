import fs from "fs";
import nodePath from "path";
import { AsyncLocalStorage } from "async_hooks";
import Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { getShot, ShotWithMeta, ShotMode } from "../project/shots";
import { getProject, Project } from "../db/accessors/projects";
import { AssetImage, getAssetImage, getAssetImages } from "../project/assets";
import { projectModel } from "../project-fs/model";
import { emitPromptDraft, PromptDraft, ResolvedAsset, LabelKind, AttachedMediaRef } from "./emitter";
import crypto from "crypto";
import { coerceAspectRatio, coerceVideoQuality, resolveDuration, resolveVideoDimensions } from "../../media/dims";
import { resolveProjectMediaPath, isStoredProjectMediaPath, FOLDER_MEDIA_PREFIX } from "../media/paths";
import { resolveBaseMode } from "../../prompt/shot-mode";
import { RoutingSnapshot } from "../providers/routing";
import { hashFileAsync } from "../media/file-hash";

/*
  A file's SHA-256, which is how a queued job knows its references did not
  change. Files are read in chunks, never whole (a reference video can be
  larger than one buffer may hold). Inside `withFingerprints` each file is
  hashed once, streamed before the job's checks run, so a dispatch neither
  hashes the same reference four times nor holds the event loop the API shares.
*/
const knownFingerprints = new AsyncLocalStorage<Map<string, string | null>>();
const CHUNK = 1 << 20;

function hashFileSync(file: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(CHUNK);
    for (let read = fs.readSync(fd, buffer, 0, CHUNK, null); read > 0; read = fs.readSync(fd, buffer, 0, CHUNK, null))
      hash.update(buffer.subarray(0, read));
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** A file's SHA-256, or null when it is missing or cannot be read (which no fingerprint check may pass). */
export function computeFileFingerprint(diskPath: string): string | null {
  const known = knownFingerprints.getStore();
  const key = nodePath.resolve(diskPath);
  if (known?.has(key)) return known.get(key)!;
  const value = hashFileSync(key);
  known?.set(key, value);
  return value;
}

/** Run `work` with `files` hashed first, streamed, and every file hashed at most once inside it. */
export async function withFingerprints<T>(files: string[], work: () => Promise<T>): Promise<T> {
  const known = new Map<string, string | null>();
  for (const file of new Set(files.map((entry) => nodePath.resolve(entry)))) known.set(file, await hashFileAsync(file));
  return knownFingerprints.run(known, work);
}

export interface GenerationSnapshotMediaRef {
  id: string;
  kind: "image" | "video" | "audio";
  label_kind: LabelKind;
  label_index: number;
  label: string; // "<Subject 1>", "<Picture 2>", "<Video 1>", "<Audio 1>"
  file_path: string;
  fingerprint?: string | null;
  asset_id?: string | null;
  asset_name?: string;
  role?: string;
}

export interface GenerationSnapshot {
  schema_version: 1;
  identity: {
    project_id: string;
    destination_kind: "shot" | "asset" | "library";
    destination_id?: string;
    operation_id?: string;
  };
  text: {
    prompt: string; // Exact visible prompt bytes, never rewritten
    authored_prompt?: string;
    is_override: boolean;
  };
  mode: ShotMode | string;
  media: {
    frame_anchors: {
      start?: string | null;
      end?: string | null;
      start_fingerprint?: string | null;
      end_fingerprint?: string | null;
    };
    references: GenerationSnapshotMediaRef[];
    /** Private audio guide for MiniMax H3 frame conditioning; not a prompt reference. */
    guide_audio?: {
      generation_id: string;
      file_path: string;
      fingerprint: string | null;
    } | null;
  };
  output: {
    duration_s: number;
    requested_duration_s: number;
    frames: number;
    fps: number;
    width: number;
    height: number;
    aspect_ratio: string;
    quality: string;
    num_outputs?: number;
    /** undefined when an older project has no stored audio policy — unknown stays unknown, never a guessed true. */
    has_audio: boolean | undefined;
  };
  routing: RoutingSnapshot;
  cost?: {
    estimated_usd?: number | null;
    details?: string;
  };
  reproducibility?: {
    seed?: number;
  };
}

export interface ShotResolvedInputs {
  shot: ShotWithMeta;
  project: Project;
  assets: ResolvedAsset[];
  frameAnchors: { start?: AssetImage | null; end?: AssetImage | null };
  mediaReferences: Array<{
    id?: string;
    kind: "image" | "video" | "audio";
    file_path: string;
    label?: string | null;
  }>;
  draft: PromptDraft;
  promptText: string;
  isOverride: boolean;
  dims: { width: number; height: number };
  duration: { requested: number; frames: number; actual: number; fps: number };
  seed: number;
  references: GenerationSnapshotMediaRef[];
}

/*
  A whole-asset attachment contributes the asset's chosen still, not every
  still it owns. Sending them all meant a replaced reference sheet kept going
  into every render next to its replacement, spending one of Ref2VA's image
  slots on a picture the user had moved past. The favorite is the choice;
  without one, the newest still — the same rule `effectiveFavorite` applies to
  a render an agent starts, so the app and the agent send the same picture. A
  still picked for a shot by id is unaffected.
*/
function pickAssetStill(candidates: AssetImage[]): AssetImage[] {
  if (candidates.length === 0) return [];
  const favorites = candidates.filter((image) => image.is_favorite);
  if (favorites.length > 0) return favorites;
  return [[...candidates].sort((a, b) => b.created_at.localeCompare(a.created_at))[0]];
}

export function resolveAssetsForShot(
  shot: ShotWithMeta,
  db: Database.Database,
  assetImageSelections?: Record<string, string[]>,
): ResolvedAsset[] {
  const resolved: ResolvedAsset[] = [];
  const model = projectModel(shot.project_id, db);
  if (!model) return resolved;

  for (const attached of shot.attached_assets) {
    const asset = model.assets.find((item) => item.id === attached.asset_id);
    if (!asset || asset.kind === "storyboard") continue;

    let images: AssetImage[] = [];
    if (assetImageSelections && assetImageSelections[attached.asset_id] !== undefined) {
      const selectedIds = assetImageSelections[attached.asset_id];
      images = selectedIds
        .map((imgId) => getAssetImage(imgId, db, shot.project_id))
        .filter((img): img is AssetImage => !!img && img.asset_id === attached.asset_id);
    } else if (attached.asset_image_id) {
      const named = getAssetImage(attached.asset_image_id, db, shot.project_id);
      if (named) images = [named];
    } else {
      images = pickAssetStill(getAssetImages(asset.id, db, shot.project_id));
    }

    resolved.push({
      id: asset.id,
      name: asset.name,
      kind: asset.kind,
      appearance_notes: asset.appearance_notes,
      performance_notes: asset.performance_notes,
      is_voice_only: asset.is_voice_only === 1,
      images,
    });
  }

  return resolved;
}

/** A shot's Start and End frames: stored media paths inside this project. */
export function resolveFrameAnchors(shot: ShotWithMeta, db: Database.Database): { start?: AssetImage | null; end?: AssetImage | null } {
  const anchors = shot.intent?.frame_anchors;
  if (!anchors) return {};
  const model = projectModel(shot.project_id, db);

  const load = (value?: string | null): AssetImage | null => {
    if (!value) return null;
    const image = model?.images.find((item) => item.file_path === value || item.id === value);
    if (image) {
      const { path: _path, sidecar: _sidecar, ...row } = image;
      return row as AssetImage;
    }
    if (!resolveProjectMediaPath(value, shot.project_id)) return null;
    return { id: value, asset_id: null, file_path: value } as unknown as AssetImage;
  };

  return { start: load(anchors.start), end: load(anchors.end) };
}

export function resolveShotInputs(
  shotId: string,
  options: {
    seed?: number;
    prompt?: string;
    prompt_override?: string;
    duration_s?: number;
    aspect_ratio?: string;
    video_quality?: string;
    assetImageSelections?: Record<string, string[]>;
    extraMediaReferences?: Array<{
      id?: string;
      kind: "image" | "video" | "audio";
      file_path: string;
      label?: string | null;
    }>;
    /** The calling project. A copied project shares its source's ids, so the shot is looked up only here. */
    projectId?: string;
    db?: Database.Database;
  } = {},
): ShotResolvedInputs {
  const db = options.db || getDb();

  const shot = getShot(shotId, db, options.projectId);
  if (!shot) throw new Error(options.projectId ? `Shot ${shotId} not found in project ${options.projectId}` : `Shot ${shotId} not found`);

  const project = getProject(shot.project_id, db);
  if (!project) throw new Error(`Project ${shot.project_id} not found`);

  const assets = resolveAssetsForShot(shot, db, options.assetImageSelections);
  const frameAnchors = resolveFrameAnchors(shot, db);

  if (shot.mode !== "Ref2VA") {
    shot.mode = resolveBaseMode({
      start: frameAnchors.start?.file_path,
      end: frameAnchors.end?.file_path,
    });
  }

  const model = projectModel(shot.project_id, db);
  const scene = model?.scenes.find((item) => item.id === shot.scene_id);
  const location = scene?.location_asset_id ? model?.assets.find((item) => item.id === scene.location_asset_id) : undefined;
  const sceneAmbience: string | null = location?.appearance_notes || null;

  const mediaRefs = shot.attached_references || [];
  const mediaReferences: AttachedMediaRef[] = mediaRefs.map((r) => ({
    id: r.ref_id || undefined,
    kind: r.ref_kind,
    file_path: r.file_path,
    label: r.label,
  }));

  return finishShotInputs({ shot, project, assets, frameAnchors, mediaReferences, sceneAmbience }, options);
}

/**
 * The part of input resolution that does not care who started the render:
 * the create bar and an agent's call both arrive here as the same shapes, so
 * both get the same prompt, labels, and file fingerprints.
 */
export function finishShotInputs(
  resolved: {
    shot: ShotWithMeta;
    project: Project;
    assets: ResolvedAsset[];
    frameAnchors: { start?: AssetImage | null; end?: AssetImage | null };
    mediaReferences: AttachedMediaRef[];
    sceneAmbience: string | null;
  },
  options: {
    seed?: number;
    prompt?: string;
    prompt_override?: string;
    duration_s?: number;
    aspect_ratio?: string;
    video_quality?: string;
    extraMediaReferences?: AttachedMediaRef[];
  } = {},
): ShotResolvedInputs {
  const { shot, project, assets, frameAnchors, mediaReferences, sceneAmbience } = resolved;

  if (options.extraMediaReferences) {
    for (const extra of options.extraMediaReferences) {
      if (!mediaReferences.some((m) => m.file_path === extra.file_path)) {
        mediaReferences.push(extra);
      }
    }
  }

  if (shot.mode !== "Ref2VA") {
    const hasMediaRefs = mediaReferences.some((r) => r.kind === "video" || r.kind === "audio");
    if (hasMediaRefs) {
      throw new Error(
        "Video and audio references are only supported in References (Ref2VA) mode. Frame mode cannot accept video or audio conditioning.",
      );
    }
  }

  const explicitPrompt = options.prompt ?? options.prompt_override;
  const storedOverride = shot.prompt_override;

  // Resolved first: the draft states a closing frame's time as the take's real length.
  const duration = resolveDuration(options.duration_s ?? shot.duration_s);
  const draft = emitPromptDraft({ shot, project, assets, mediaReferences, sceneAmbience, frameAnchors, duration_s: duration.actual });

  const isOverride = explicitPrompt != null || storedOverride != null;
  const promptText = explicitPrompt ?? storedOverride ?? draft.text;

  const outputProject = {
    ...project,
    aspect_ratio: options.aspect_ratio ? coerceAspectRatio(options.aspect_ratio) : project.aspect_ratio,
    video_quality: options.video_quality ? coerceVideoQuality(options.video_quality) : project.video_quality,
  };
  const dims = resolveVideoDimensions(outputProject.aspect_ratio, outputProject.video_quality);
  const seed = options.seed !== undefined && options.seed !== null ? options.seed : Math.floor(Math.random() * 1000000000);

  const references: GenerationSnapshotMediaRef[] = [];
  for (const l of draft.ref_labels) {
    if (!l.file_path) continue;
    const resolvedPath = resolveProjectMediaPath(l.file_path, shot.project_id);
    const fingerprint = resolvedPath ? computeFileFingerprint(resolvedPath) : null;
    references.push({
      id: l.ref_id,
      kind: l.ref_kind,
      label_kind: l.label_kind,
      label_index: l.label_index,
      label: l.label,
      file_path: l.file_path,
      fingerprint,
      asset_id: l.asset_id,
      asset_name: l.asset_name,
      role: l.role,
    });
  }

  return {
    shot,
    project: outputProject,
    assets,
    frameAnchors,
    mediaReferences,
    draft,
    promptText,
    isOverride,
    dims,
    duration,
    seed,
    references,
  };
}

/**
 * Whether the generated take carries native audio, from the project's own
 * audio policy — never a hardcoded assumption. An older project with no
 * stored policy (any of the three fields absent) yields `undefined`: unknown
 * stays unknown rather than being silently reported as native audio.
 */
function deriveHasAudio(project: Project): boolean | undefined {
  const { audio_dialogue, audio_music, audio_sfx } = project as Partial<Project>;
  if (audio_dialogue === undefined && audio_music === undefined && audio_sfx === undefined) {
    return undefined;
  }
  return audio_dialogue === "native" || audio_music === "native" || audio_sfx === "native";
}

export function buildShotGenerationSnapshot(
  inputs: ShotResolvedInputs,
  routing: RoutingSnapshot,
  options: {
    destination_kind?: "shot" | "asset" | "library";
    destination_id?: string;
    operation_id?: string;
    cost?: { estimated_usd?: number | null; details?: string };
    guideAudio?: { generation_id: string; file_path: string } | null;
  } = {},
): GenerationSnapshot {
  const startPath = inputs.frameAnchors.start?.file_path || null;
  const endPath = inputs.frameAnchors.end?.file_path || null;
  const startResolved = startPath ? resolveProjectMediaPath(startPath, inputs.shot.project_id) : null;
  const endResolved = endPath ? resolveProjectMediaPath(endPath, inputs.shot.project_id) : null;

  return {
    schema_version: 1,
    identity: {
      project_id: inputs.shot.project_id,
      destination_kind: options.destination_kind || "shot",
      destination_id: options.destination_id || inputs.shot.id,
      operation_id: options.operation_id,
    },
    text: {
      prompt: inputs.promptText,
      authored_prompt: inputs.promptText,
      is_override: inputs.isOverride,
    },
    mode: inputs.shot.mode,
    media: {
      frame_anchors: {
        start: startPath,
        end: endPath,
        start_fingerprint: startResolved ? computeFileFingerprint(startResolved) : null,
        end_fingerprint: endResolved ? computeFileFingerprint(endResolved) : null,
      },
      references: inputs.references,
      ...(options.guideAudio
        ? {
            guide_audio: {
              generation_id: options.guideAudio.generation_id,
              file_path: options.guideAudio.file_path,
              fingerprint: (() => {
                const resolved = resolveProjectMediaPath(options.guideAudio!.file_path, inputs.shot.project_id);
                return resolved ? computeFileFingerprint(resolved) : null;
              })(),
            },
          }
        : {}),
    },
    output: {
      duration_s: inputs.duration.actual,
      requested_duration_s: inputs.duration.requested,
      frames: inputs.duration.frames,
      fps: inputs.duration.fps,
      width: inputs.dims.width,
      height: inputs.dims.height,
      aspect_ratio: inputs.project.aspect_ratio,
      quality: inputs.project.video_quality,
      num_outputs: 1,
      has_audio: deriveHasAudio(inputs.project),
    },
    routing,
    cost: options.cost,
    reproducibility: {
      seed: inputs.seed,
    },
  };
}

/** A project's registered name, for messages; the id alone when it is not registered. */
function projectLabel(projectId: string, db?: Database.Database): string {
  try {
    const row = (db || getDb()).prepare("SELECT name FROM project_roots WHERE project_id = ?").get(projectId) as
      { name: string } | undefined;
    return row ? `"${row.name}" (${projectId})` : projectId;
  } catch {
    return projectId;
  }
}

/**
 * A refusal for a file outside the job's project that names the calling
 * project, the reference as the shot wrote it, and the project the path
 * points into, so an id shared with a copied project is visible as the cause.
 */
function foreignReferenceError(
  what: string,
  filePath: string,
  projectId: string,
  written: string | null | undefined,
  db?: Database.Database,
): Error {
  const owner = filePath.startsWith(FOLDER_MEDIA_PREFIX) ? filePath.slice(FOLDER_MEDIA_PREFIX.length).split("/")[0] : "";
  const resolvedTo = owner && owner !== projectId ? ` in project ${projectLabel(owner, db)}` : " outside it";
  const as = written && written !== filePath ? `${written} -> ` : "";
  return new Error(
    `Foreign project ${what} is not allowed in project ${projectLabel(projectId, db)}: ${as}${filePath} resolved${resolvedTo}.`,
  );
}

export function validateSnapshotInputs(snapshot: GenerationSnapshot, jobProjectId: string, db?: Database.Database): void {
  // The snapshot's own identity is data inside params; the job row's project is
  // the owner. Validating against the former let a snapshot vouch for itself.
  const projectId = jobProjectId;
  if (snapshot.identity?.project_id !== jobProjectId) {
    throw new Error("The queued snapshot does not belong to this job's project.");
  }

  // 1. Check foreign references for all media references
  for (const ref of snapshot.media.references) {
    if (!isStoredProjectMediaPath(ref.file_path, projectId)) {
      throw foreignReferenceError("reference", ref.file_path, projectId, ref.asset_name ?? ref.label, db);
    }
    const resolved = resolveProjectMediaPath(ref.file_path, projectId);
    if (!resolved || !fs.existsSync(resolved)) {
      throw new Error(`A queued reference ${ref.kind} is no longer available: ${ref.file_path}`);
    }
    if (ref.fingerprint) {
      const currentFp = computeFileFingerprint(resolved);
      if (currentFp !== ref.fingerprint) {
        throw new Error(`Reference file was modified after enqueue (fingerprint mismatch: ${ref.file_path})`);
      }
    }
  }

  const guideAudio = snapshot.media.guide_audio;
  if (guideAudio) {
    if (!isStoredProjectMediaPath(guideAudio.file_path, projectId)) {
      throw foreignReferenceError("guide audio", guideAudio.file_path, projectId, null, db);
    }
    const resolved = resolveProjectMediaPath(guideAudio.file_path, projectId);
    if (!resolved || !fs.existsSync(resolved)) {
      throw new Error(`The queued guide audio is no longer available: ${guideAudio.file_path}`);
    }
    if (guideAudio.fingerprint) {
      const currentFp = computeFileFingerprint(resolved);
      if (currentFp !== guideAudio.fingerprint) {
        throw new Error(`Guide audio was modified after enqueue: ${guideAudio.file_path}`);
      }
    }
  }

  // 2. Check frame anchors
  const { start, end, start_fingerprint, end_fingerprint } = snapshot.media.frame_anchors;
  if (start) {
    if (!isStoredProjectMediaPath(start, projectId)) {
      throw foreignReferenceError("frame anchor", start, projectId, "start frame", db);
    }
    const resolvedStart = resolveProjectMediaPath(start, projectId);
    if (!resolvedStart || !fs.existsSync(resolvedStart)) {
      throw new Error(`A queued frame reference is no longer available: ${start}`);
    }
    if (start_fingerprint) {
      const currentFp = computeFileFingerprint(resolvedStart);
      if (currentFp !== start_fingerprint) {
        throw new Error(`Start frame anchor was modified after enqueue: ${start}`);
      }
    }
  }
  if (end) {
    if (!isStoredProjectMediaPath(end, projectId)) {
      throw foreignReferenceError("frame anchor", end, projectId, "end frame", db);
    }
    const resolvedEnd = resolveProjectMediaPath(end, projectId);
    if (!resolvedEnd || !fs.existsSync(resolvedEnd)) {
      throw new Error(`A queued frame reference is no longer available: ${end}`);
    }
    if (end_fingerprint) {
      const currentFp = computeFileFingerprint(resolvedEnd);
      if (currentFp !== end_fingerprint) {
        throw new Error(`End frame anchor was modified after enqueue: ${end}`);
      }
    }
  }

  // 3. Reject video / audio references on non-Ref2VA modes
  if (snapshot.mode !== "Ref2VA") {
    const hasMediaRefs = snapshot.media.references.some((r) => r.kind === "video" || r.kind === "audio");
    if (hasMediaRefs) {
      throw new Error(
        "Video and audio references are only supported in References (Ref2VA) mode. Frame mode cannot accept video or audio conditioning.",
      );
    }
  }
}
