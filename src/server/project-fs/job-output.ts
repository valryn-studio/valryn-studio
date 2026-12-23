import fs from "node:fs";
import type Database from "better-sqlite3";
import { folderRelativePath, resolveProjectMediaPath } from "../media/paths";
import { computeFileFingerprint } from "../prompt/snapshot";
import { landFolderMedia, type FolderJobTarget, type LandedOutput } from "./land";
import { invalidateProjectModel, projectModel } from "./model";
import { noteProjectChange } from "./watch";
import { jobPrompt } from "../queue/job-prompt";
import { H3_MODEL, H3_TURBO_MODEL, QWEN_STILLS_MODEL, QWEN_STILLS_TURBO_MODEL } from "../../providers/fixtures";

/** The built-in models that have a Turbo build, each with whether it is the Turbo one. */
const TURBO_OF: Record<string, boolean> = {
  [H3_MODEL]: false,
  [H3_TURBO_MODEL]: true,
  [QWEN_STILLS_MODEL]: false,
  [QWEN_STILLS_TURBO_MODEL]: true,
};

/*
  The worker's one call for a job whose destination is a project folder.

  The worker has already copied the provider output into the app's staging
  directory and checked the job is still live. This files that copy into the
  folder with its sidecar, records where it went on the job, and removes the
  staging copy. No other record is written: the folder is the record.
*/

interface JobRef {
  id: string;
  project_id: string;
}

/** The sampler's step count in the ComfyUI graph that ran: a scheduler's steps, or one fewer than its manual sigmas. */
export function graphSteps(graph: unknown): number | null {
  if (!graph || typeof graph !== "object") return null;
  for (const node of Object.values(graph as Record<string, { class_type?: string; inputs?: Record<string, unknown> }>)) {
    const inputs = node?.inputs ?? {};
    if (typeof inputs.steps === "number" && Number.isInteger(inputs.steps)) return inputs.steps;
    if (node?.class_type === "ManualSigmas" && typeof inputs.sigmas === "string")
      return inputs.sigmas.split(",").filter((value) => value.trim()).length - 1;
  }
  return null;
}

/** Every folder file the job was conditioned on, as folder-relative paths with hashes. */
function jobReferences(projectId: string, params: any): Array<{ path: string; sha256: string }> {
  const stored = new Set<string>();
  for (const value of [
    ...(Array.isArray(params.reference_images) ? params.reference_images : []),
    ...(Array.isArray(params.reference_video_paths) ? params.reference_video_paths : []),
    ...(Array.isArray(params.reference_audio_paths) ? params.reference_audio_paths : []),
    ...((params.snapshot?.media?.references ?? []) as Array<{ file_path: string }>).map((ref) => ref.file_path),
    params.snapshot?.media?.frame_anchors?.start,
    params.snapshot?.media?.frame_anchors?.end,
    params.snapshot?.media?.guide_audio?.file_path,
  ]) {
    if (typeof value === "string") stored.add(value);
  }
  const references: Array<{ path: string; sha256: string }> = [];
  for (const value of stored) {
    const relative = folderRelativePath(value, projectId);
    const absolute = relative ? resolveProjectMediaPath(value, projectId) : null;
    const digest =
      params.reference_fingerprints?.find((reference: { file_path: string; fingerprint: string }) => reference.file_path === value)
        ?.fingerprint ?? (absolute ? computeFileFingerprint(absolute) : null);
    if (relative && digest) references.push({ path: relative, sha256: digest });
  }
  return references;
}

/**
 * Where a job's output goes. Jobs name it in `params.folder`; a job queued
 * without one is placed from what it does name — a storyboard slot, a shot, an
 * asset, a scene — or lands in unassigned/.
 */
export function folderTargetFor(db: Database.Database, projectId: string, params: any, kind: "image" | "video" | "audio"): FolderJobTarget {
  if (params.folder) return params.folder as FolderJobTarget;
  const shotId = typeof params.shot_id === "string" ? params.shot_id : null;
  if (kind === "image") {
    const asset = params.asset_id ? projectModel(projectId, db)?.assets.find((item) => item.id === params.asset_id) : undefined;
    if (asset && asset.kind !== "storyboard") {
      return { target_id: asset.id, target_kind: asset.kind, subfolder: "images", role: asset.kind === "character" ? "sheet" : "view" };
    }
    return { target_id: null, target_kind: null, subfolder: "images", role: "view" };
  }
  if (kind === "video") {
    return shotId
      ? { target_id: shotId, target_kind: "shot", subfolder: "takes", role: "take" }
      : { target_id: null, target_kind: null, subfolder: "videos", role: "take" };
  }
  const role = params.audio_kind === "music" || params.audio_kind === "sfx" ? params.audio_kind : "speech";
  if (shotId) return { target_id: shotId, target_kind: "shot", subfolder: "audio", role };
  if (typeof params.scene_id === "string" && params.scene_id)
    return { target_id: params.scene_id, target_kind: "scene", subfolder: "audio", role };
  return { target_id: null, target_kind: null, subfolder: "audio", role };
}

export function landJobOutput(
  db: Database.Database,
  job: JobRef,
  params: any,
  stagedPath: string,
  kind: "image" | "video" | "audio",
  measured: {
    width?: number | null;
    height?: number | null;
    duration_s?: number | null;
    has_audio?: boolean | null;
    model?: string | null;
    cost_usd?: number | null;
    has_alpha?: boolean | null;
  } = {},
): LandedOutput {
  const target = folderTargetFor(db, job.project_id, params, kind);
  const root = db.prepare("SELECT absolute_path FROM project_roots WHERE project_id = ?").get(job.project_id) as
    { absolute_path: string } | undefined;
  if (!root) throw new Error("This job belongs to a project folder that is no longer registered.");
  const requestId =
    (db.prepare("SELECT remote_id FROM jobs WHERE id = ?").get(job.id) as { remote_id: string | null } | undefined)?.remote_id ?? null;
  // Modal and RunningHub record what the job cost on its row before it lands.
  const measuredCost =
    params.routing?.provider === "modal" || params.routing?.provider === "runninghub"
      ? (db.prepare("SELECT cost_usd, cost_basis, cost_reason FROM jobs WHERE id = ?").get(job.id) as {
          cost_usd: number | null;
          cost_basis: "measured" | "estimated" | null;
          cost_reason: string | null;
        })
      : null;

  // The file a background tool worked from, so the result can find its way back to it.
  const parentStored = typeof params.source_video_path === "string" ? params.source_video_path : null;
  const parent = parentStored ? folderRelativePath(parentStored, job.project_id) : null;

  const settings: Record<string, unknown> = {};
  for (const key of [
    "width",
    "height",
    "aspect_ratio",
    "quality",
    "render_preset",
    "resolution",
    "mode",
    "duration_s",
    "requested_duration_s",
    "voice_id",
    "voice_name",
    "voice_sex",
    "voice_age",
    "qwen_voice",
    "voice_design",
    "engine",
    "language_code",
    "audio_kind",
    "lyrics",
    "instrumental",
    "yue2_score",
    "scene_id",
    "source_video_path",
  ]) {
    if (params[key] !== undefined && params[key] !== null) settings[key] = params[key];
  }
  if (measured.width) settings.width = measured.width;
  if (measured.height) settings.height = measured.height;
  if (measured.duration_s) settings.duration_s = measured.duration_s;
  // How a built-in model rendered it, so the file alone answers whether it was Turbo and at how many steps.
  const routedModel = params.routing?.workflow_id ? undefined : params.routing?.model_id;
  if (typeof routedModel === "string" && routedModel in TURBO_OF) settings.turbo = TURBO_OF[routedModel];
  const steps = graphSteps(params.promptGraph);
  if (steps !== null) settings.steps = steps;

  const landed = landFolderMedia(root.absolute_path, target, stagedPath, {
    kind,
    job_id: job.id,
    provider: params.routing?.provider,
    model: measured.model ?? params.model_id ?? params.checkpoint ?? undefined,
    prompt: jobPrompt(kind, params),
    settings,
    seed: Number.isInteger(params.seed) ? params.seed : null,
    references: jobReferences(job.project_id, params),
    // Local work is a measured $0.00; null is kept for a cost nobody knows.
    cost: measuredCost
      ? measuredCost.cost_usd === null
        ? null
        : { usd: measuredCost.cost_usd, basis: measuredCost.cost_basis! }
      : typeof measured.cost_usd === "number"
        ? { usd: measured.cost_usd, basis: "estimated" as const }
        : params.routing?.provider === "local"
          ? { usd: 0, basis: "measured" as const }
          : null,
    ...(measuredCost?.cost_reason ? { cost_reason: measuredCost.cost_reason } : {}),
    request_id: requestId,
    ...(measured.duration_s ? { duration_s: measured.duration_s } : {}),
    ...(typeof measured.has_audio === "boolean" ? { has_audio: measured.has_audio } : {}),
    ...(typeof measured.has_alpha === "boolean" ? { has_alpha: measured.has_alpha } : {}),
    // What the provider rewrote the prompt into, kept beside the prompt that was sent, never in its place.
    ...(typeof params.prompt_json?.expanded_prompt === "string" ? { expanded_prompt: params.prompt_json.expanded_prompt } : {}),
    ...(parent ? { parent } : {}),
    // A still's framing, as the reference picker shows it.
    ...(kind === "image" && ["face", "body", "full", "view"].includes(params.role) ? { image_role: params.role } : {}),
    // Speech says so; music and SFX say so in their role.
    ...(kind === "audio" && !params.audio_kind ? { prompt_mode: "tts" } : {}),
  });
  db.prepare("UPDATE jobs SET output_path = ? WHERE id = ?").run(landed.path, job.id);
  fs.rmSync(stagedPath, { force: true });
  invalidateProjectModel(job.project_id);
  noteProjectChange(job.project_id);
  return landed;
}
