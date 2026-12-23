import { existsSync } from "node:fs";
import { hashFileAsync } from "./file-hash";
import { jobPrompt } from "../queue/job-prompt";
import path from "node:path";
import type Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { resolveProjectMediaPath, storedFolderMediaPath } from "./paths";
import type { SidecarFile } from "../project-fs/format";
import { projectModel } from "../project-fs/model";
import { reviewPassed } from "../../media/review";

/*
  What one piece of media was made from, for the inspector panel.

  Read-only. The record is the file's sidecar (the folder is the record; the
  job row, when it survives, only adds the split between frames and
  references, which the sidecar does not keep, and stands in for references a
  sidecar never listed).
  Nothing here is inferred from the shot's *current* prompt or attachments:
  those can change after the render, and showing them as the render's inputs
  is exactly the lie this panel exists to stop.
*/

export type MediaRecordKind = "image" | "video" | "audio";

export interface MediaRecordRef {
  /** The media id of this file, when it is still in the project. */
  id: string | null;
  kind: MediaRecordKind;
  name: string;
  file_path: string;
  /** `changed`: the file is there but its bytes differ from what was rendered with. */
  status: "ok" | "missing" | "changed";
}

export interface MediaUsedByItem {
  path: string;
  media_id: string | null;
  kind: "take" | "board" | "still" | "audio" | "video";
  label: string;
  scene_id: string | null;
  shot_id: string | null;
  asset_id: string | null;
  asset_kind: "character" | "location" | "object" | null;
}

export interface MediaRecord {
  id: string;
  kind: MediaRecordKind;
  name: string;
  file_path: string;
  origin: "generated" | "uploaded";
  created_at: string | null;
  width: number | null;
  height: number | null;
  duration_s: number | null;
  prompt: string | null;
  provider: string | null;
  model: string | null;
  seed: number | null;
  /** `null` is unknown, never zero. Absent for uploads. */
  cost?: { usd: number; basis: "measured" | "estimated" } | null;
  request_id: string | null;
  frames: { start: MediaRecordRef | null; end: MediaRecordRef | null };
  references: MediaRecordRef[];
  /** The film agent's review (review_media), as its sidecar keeps it, with whether it passed; null before one. */
  review: (NonNullable<SidecarFile["review"]> & { passed: boolean }) | null;
  /** Downstream files in the project that depend on this media (leaf-first). */
  used_by?: MediaUsedByItem[];
}

const VIDEO_EXT = /\.(mp4|mov|webm|mkv)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a|flac|ogg|aac)$/i;

function kindOfPath(filePath: string): MediaRecordKind {
  if (VIDEO_EXT.test(filePath)) return "video";
  if (AUDIO_EXT.test(filePath)) return "audio";
  return "image";
}

function parseJson(text: unknown): any {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

interface RefInput {
  file_path: string;
  fingerprint?: string | null;
  name?: string | null;
}

/** `verify: false` only checks the file is there; hashing every reference of a whole board is the inspector's job, one at a time. */
interface RecordOptions {
  verify?: boolean;
}

async function resolveRef(db: Database.Database, projectId: string, input: RefInput, options: RecordOptions): Promise<MediaRecordRef> {
  const model = projectModel(projectId, db);
  const found = model?.images.find((item) => item.file_path === input.file_path);
  const image = found
    ? { id: found.id, name: found.name, asset_name: model!.assets.find((asset) => asset.id === found.asset_id)?.name ?? null }
    : undefined;
  const generation = image ? undefined : model?.generations.find((item) => item.file_path === input.file_path);

  let status: MediaRecordRef["status"] = "missing";
  const absolute = resolveProjectMediaPath(input.file_path, projectId);
  if (absolute && options.verify === false) {
    status = existsSync(absolute) ? "ok" : "missing";
  } else if (absolute) {
    const digest = await hashFileAsync(absolute);
    if (digest) status = !input.fingerprint || digest.toLowerCase() === input.fingerprint.toLowerCase() ? "ok" : "changed";
  }

  return {
    id: image?.id ?? generation?.id ?? null,
    kind: generation?.media_kind ?? kindOfPath(input.file_path),
    name: input.name || image?.asset_name || image?.name || generation?.name || path.posix.basename(input.file_path),
    file_path: input.file_path,
    status,
  };
}

/** Frames and references as the job asked for them, before any file is checked. */
function jobInputs(params: any): { start: RefInput | null; end: RefInput | null; refs: RefInput[] } {
  const fingerprints = new Map<string, string>();
  for (const entry of Array.isArray(params?.reference_fingerprints) ? params.reference_fingerprints : []) {
    if (entry && typeof entry.file_path === "string" && typeof entry.fingerprint === "string") {
      fingerprints.set(entry.file_path, entry.fingerprint);
    }
  }
  const snapshot = params?.snapshot;
  const anchors = snapshot?.media?.frame_anchors ?? params?.frame_anchors ?? {};
  const start = str(anchors.start)
    ? { file_path: anchors.start, fingerprint: anchors.start_fingerprint ?? fingerprints.get(anchors.start) ?? null }
    : null;
  const end = str(anchors.end)
    ? { file_path: anchors.end, fingerprint: anchors.end_fingerprint ?? fingerprints.get(anchors.end) ?? null }
    : null;

  const refs: RefInput[] = [];
  const seen = new Set<string>([start?.file_path, end?.file_path].filter(Boolean) as string[]);
  const add = (file_path: unknown, fingerprint?: string | null, name?: string | null) => {
    if (typeof file_path !== "string" || seen.has(file_path)) return;
    seen.add(file_path);
    refs.push({ file_path, fingerprint: fingerprint ?? fingerprints.get(file_path) ?? null, name: name ?? null });
  };
  for (const ref of Array.isArray(snapshot?.media?.references) ? snapshot.media.references : []) {
    add(ref?.file_path, ref?.fingerprint, ref?.asset_name ?? null);
  }
  for (const key of ["reference_images", "reference_video_paths", "reference_audio_paths"]) {
    for (const value of Array.isArray(params?.[key]) ? params[key] : []) add(value);
  }
  add(params?.source_video_path);
  return { start, end, refs };
}

interface MediaRow {
  id: string;
  kind: MediaRecordKind;
  name: string;
  file_path: string;
  created_at: string | null;
  width: number | null;
  height: number | null;
  duration_s: number | null;
  job_id: string | null;
  uploaded: boolean;
  prompt: string | null;
  model: string | null;
  seed: number | null;
}

function resolveUsedBy(db: Database.Database, projectId: string, blockedBy: string[] | undefined): MediaUsedByItem[] {
  if (!blockedBy?.length) return [];
  const model = projectModel(projectId, db);
  if (!model) return [];
  const shotById = new Map(model.shots.map((s) => [s.id, s]));
  const assetById = new Map(model.assets.map((a) => [a.id, a]));
  const items: MediaUsedByItem[] = [];
  for (const relPath of blockedBy) {
    const img = model.images.find((i) => i.path === relPath);
    if (img) {
      const asset = img.asset_id ? assetById.get(img.asset_id) : undefined;
      const shot = asset?.shot_id ? shotById.get(asset.shot_id) : model.shots.find((s) => relPath.startsWith(`${s.folder}/`));
      const isBoard = relPath.includes("/storyboards/") || Boolean(shot && !asset?.kind);
      items.push({
        path: relPath,
        media_id: img.id,
        kind: isBoard ? "board" : "still",
        label: img.name || path.posix.basename(relPath),
        scene_id: shot?.scene_id ?? null,
        shot_id: shot?.id ?? null,
        asset_id: asset && (asset.kind === "character" || asset.kind === "location" || asset.kind === "object") ? asset.id : null,
        asset_kind: asset && (asset.kind === "character" || asset.kind === "location" || asset.kind === "object") ? asset.kind : null,
      });
      continue;
    }
    const gen = model.generations.find((g) => g.path === relPath);
    if (gen) {
      const shot = gen.shot_id ? shotById.get(gen.shot_id) : undefined;
      const asset = gen.asset_id ? assetById.get(gen.asset_id) : undefined;
      items.push({
        path: relPath,
        media_id: gen.id,
        kind: gen.media_kind === "audio" ? "audio" : shot ? "take" : "video",
        label: gen.name || path.posix.basename(relPath),
        scene_id: shot?.scene_id ?? gen.scene_id ?? null,
        shot_id: shot?.id ?? null,
        asset_id: asset && (asset.kind === "character" || asset.kind === "location" || asset.kind === "object") ? asset.id : null,
        asset_kind: asset && (asset.kind === "character" || asset.kind === "location" || asset.kind === "object") ? asset.kind : null,
      });
    }
  }
  return items;
}

function findMedia(
  db: Database.Database,
  projectId: string,
  mediaId: string,
): (MediaRow & { sidecar: SidecarFile | null; blocked_by?: string[] }) | null {
  const model = projectModel(projectId, db);
  const image = model?.images.find((item) => item.id === mediaId);
  if (image) {
    return {
      id: image.id,
      kind: "image",
      name: image.name,
      file_path: image.file_path,
      created_at: image.created_at,
      width: image.width ?? null,
      height: image.height ?? null,
      duration_s: null,
      job_id: image.source_job_id ?? null,
      uploaded: image.source !== "generation",
      prompt: image.prompt ?? null,
      model: null,
      seed: image.seed ?? null,
      sidecar: image.sidecar,
      blocked_by: image.blocked_by,
    };
  }
  const generation = model?.generations.find((item) => item.id === mediaId);
  if (!generation) return null;
  const promptJson = parseJson(generation.prompt_json);
  return {
    id: generation.id,
    kind: generation.media_kind,
    name: generation.name,
    file_path: generation.file_path,
    created_at: generation.created_at,
    width: generation.width ?? null,
    height: generation.height ?? null,
    duration_s: generation.duration_s ?? null,
    job_id: generation.job_id ?? null,
    uploaded: !generation.job_id,
    prompt: str(promptJson?.text),
    model: generation.model_id ?? null,
    seed: generation.seed ?? null,
    sidecar: generation.sidecar,
    blocked_by: generation.blocked_by,
  };
}

export async function getMediaRecord(
  projectId: string,
  mediaId: string,
  db: Database.Database = getDb(),
  options: RecordOptions = {},
): Promise<MediaRecord | null> {
  const row = findMedia(db, projectId, mediaId);
  if (!row) return null;

  const job = row.job_id
    ? (db
        .prepare("SELECT params_json, remote_id, cost_usd, cost_basis FROM jobs WHERE id = ? AND project_id = ?")
        .get(row.job_id, projectId) as
        { params_json: string; remote_id: string | null; cost_usd: number | null; cost_basis: string | null } | undefined)
    : undefined;
  const params = parseJson(job?.params_json);
  const sidecar = row.sidecar;

  const base = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    file_path: row.file_path,
    created_at: row.created_at,
    width: row.width,
    height: row.height,
    duration_s: row.duration_s,
  };
  const review = sidecar?.review ? { ...sidecar.review, passed: reviewPassed(sidecar.review.score) } : null;
  const used_by = resolveUsedBy(db, projectId, row.blocked_by);
  const uploaded = sidecar ? sidecar.origin !== "valryn" : row.uploaded;
  if (uploaded) {
    return {
      ...base,
      origin: "uploaded",
      prompt: null,
      provider: null,
      model: null,
      seed: null,
      request_id: null,
      frames: { start: null, end: null },
      references: [],
      review,
      ...(used_by.length ? { used_by } : {}),
    };
  }

  const inputs = jobInputs(params);
  let start = inputs.start;
  let end = inputs.end;
  let refs = inputs.refs;
  if (sidecar?.references) {
    // The sidecar is the record; the job, when it survives, only says which of its files were frames.
    const framePaths = new Set([start?.file_path, end?.file_path].filter(Boolean) as string[]);
    const fromSidecar = (sidecar.references ?? []).map((ref) => ({
      file_path: storedFolderMediaPath(projectId, ref.path),
      fingerprint: ref.sha256,
    }));
    const byPath = new Map(fromSidecar.map((ref) => [ref.file_path, ref]));
    start = start ? (byPath.get(start.file_path) ?? null) : null;
    end = end ? (byPath.get(end.file_path) ?? null) : null;
    const names = new Map(inputs.refs.map((ref) => [ref.file_path, ref.name]));
    refs = fromSidecar.filter((ref) => !framePaths.has(ref.file_path)).map((ref) => ({ ...ref, name: names.get(ref.file_path) ?? null }));
  }

  const provider = str(sidecar?.provider) ?? str(params?.routing?.provider);
  let cost: MediaRecord["cost"] = null;
  if (sidecar && sidecar.cost !== undefined) cost = sidecar.cost;
  else if (job && typeof job.cost_usd === "number" && (job.cost_basis === "measured" || job.cost_basis === "estimated")) {
    cost = { usd: job.cost_usd, basis: job.cost_basis };
  }
  // Local work costs nothing; an unwritten cost there is not an unknown one.
  if (cost === null && provider === "local") cost = { usd: 0, basis: "measured" };

  return {
    ...base,
    origin: "generated",
    prompt: str(sidecar?.prompt) ?? str(jobPrompt(row.kind, params)) ?? row.prompt,
    provider,
    model: str(sidecar?.model) ?? str(params?.routing?.model_id) ?? row.model,
    seed: sidecar?.seed ?? (Number.isInteger(params?.seed) ? params.seed : row.seed),
    cost,
    request_id: str(sidecar?.request_id) ?? job?.remote_id ?? null,
    frames: {
      start: start ? await resolveRef(db, projectId, start, options) : null,
      end: end ? await resolveRef(db, projectId, end, options) : null,
    },
    references: await Promise.all(refs.map((ref) => resolveRef(db, projectId, ref, options))),
    review,
    ...(used_by.length ? { used_by } : {}),
  };
}

/** One board page at most; a longer film asks in pages. */
export const MAX_INPUT_IDS = 200;

/**
 * What each of several media was made from: its frames, then its references.
 * For the review boards' card stacks, so a card shows the render's inputs and
 * not whatever is attached to the shot today. Unknown ids are left out; an
 * upload maps to an empty list.
 */
export async function getMediaInputs(
  projectId: string,
  mediaIds: string[],
  db: Database.Database = getDb(),
): Promise<Record<string, MediaRecordRef[]>> {
  if (mediaIds.length > MAX_INPUT_IDS) throw new Error(`At most ${MAX_INPUT_IDS} media ids per request.`);
  const inputs: Record<string, MediaRecordRef[]> = {};
  for (const id of new Set(mediaIds)) {
    const record = await getMediaRecord(projectId, id, db, { verify: false });
    if (!record) continue;
    inputs[id] = [record.frames.start, record.frames.end, ...record.references].filter((ref): ref is MediaRecordRef => ref !== null);
  }
  return inputs;
}
