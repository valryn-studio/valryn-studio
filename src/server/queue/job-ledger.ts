import type Database from "better-sqlite3";
import { getSetting } from "../db/accessors/settings";
import { logCost, type CostEvent } from "../logs";
import { jobCostTitle } from "../cost";
import { measuredModalCost, modalJobFormula } from "./modal-cost";
import type { QueueJob } from "./job-types";

/*
  How a job is named and costed in the ledger and the log, and the Modal
  releases still owed for outputs already saved locally.
*/

/** What the user calls this kind of job, for a line they read rather than parse. */
export function jobLabel(type: string): string {
  if (type === "audio_generate") return "Music / SFX";
  if (type === "audio_tts") return "Speech";
  if (type === "audio_enhance") return "Clean voice";
  if (type === "audio_transcribe") return "Transcript";
  if (type === "face_check") return "Face check";
  if (type === "face_fix") return "Face fix";
  return type === "image_generate"
    ? "Image"
    : type === "video_generate"
      ? "Video"
      : type === "video_matte"
        ? "Remove BG"
        : type === "video_upscale"
          ? "Upscale"
          : type === "motion_render"
            ? "Motion"
            : type === "assemble"
              ? "Assemble"
              : type === "modal_warmup"
                ? "Modal warm-up"
                : type === "modal_idle"
                  ? "Modal idle"
                  : type;
}

export function costKind(type: string): CostEvent["kind"] {
  if (type === "video_generate") return "video";
  if (type === "image_generate") return "image";
  if (type.startsWith("audio_")) return "audio";
  return "other";
}

export function jobProvider(job: QueueJob): string | undefined {
  try {
    return JSON.parse(job.params_json || "{}").routing?.provider;
  } catch {
    return undefined;
  }
}

export function jobShotId(job: QueueJob): string | undefined {
  try {
    const params = JSON.parse(job.params_json || "{}");
    return params.shot_id || (params.folder?.target_kind === "shot" ? params.folder.target_id : undefined) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The provider request (FAL request, Modal call, ComfyUI prompt) as stored now.
 * The job object was read at dispatch, before the request existed.
 */
export function requestIdOf(db: Database.Database, job: QueueJob): string | undefined {
  try {
    const row = db.prepare("SELECT remote_id FROM jobs WHERE id = ?").get(job.id) as { remote_id: string | null } | undefined;
    return row?.remote_id ?? job.remote_id ?? undefined;
  } catch {
    return job.remote_id ?? undefined;
  }
}

export const PENDING_RELEASES_KEY = "modal_pending_releases";
export const RELEASE_RETRY_MS = 10 * 60 * 1000;
export type PendingRelease = { job_id: string; backend_id: string };

/** Modal outputs already saved locally whose release failed and is still owed. */
export function pendingReleases(db: Database.Database): PendingRelease[] {
  try {
    const parsed = JSON.parse(getSetting(PENDING_RELEASES_KEY, db) || "[]");
    return Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.job_id === "string" && typeof item.backend_id === "string")
      : [];
  } catch {
    return [];
  }
}

/** Seconds of video a job produced, for the per-second cost; null for stills. */
export function clipSecondsOf(job: QueueJob): number | null {
  if (job.type !== "video_generate") return null;
  try {
    const params = JSON.parse(job.params_json || "{}");
    const seconds = Number(params.snapshot?.output?.duration_s ?? params.duration_s);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}

/** Ledger line for a finished Modal job, from the cost its GPU attempts recorded on the row. */
export function logModalJobCost(db: Database.Database, job: QueueJob, status: "done" | "failed"): void {
  db.prepare("UPDATE jobs SET cost_reason = COALESCE(cost_reason, ?) WHERE id = ? AND cost_usd IS NULL").run(
    measuredModalCost({}).reason,
    job.id,
  );
  const recorded = db.prepare("SELECT cost_usd, cost_basis, cost_reason, gpu_attempts_json FROM jobs WHERE id = ?").get(job.id) as {
    cost_usd: number | null;
    cost_basis: "measured" | "estimated" | null;
    cost_reason: string | null;
    gpu_attempts_json: string | null;
  };
  let formula: string | null = null;
  try {
    formula = modalJobFormula(JSON.parse(recorded.gpu_attempts_json ?? "[]"));
  } catch {
    formula = null;
  }
  logCost(
    {
      system: "modal",
      kind: costKind(job.type),
      status,
      usd: recorded.cost_usd,
      basis: recorded.cost_usd === null ? null : recorded.cost_basis,
      job_id: job.id,
      project_id: job.project_id,
      request_id: requestIdOf(db, job),
      formula: recorded.cost_reason ?? formula ?? "GPU seconds across all attempts × billed container rate",
    },
    status === "done" ? jobCostTitle(jobLabel(job.type), recorded.cost_usd, clipSecondsOf(job)) : `${jobLabel(job.type)} failed`,
    recorded.cost_reason ?? job.id,
  );
}

/** Ledger line for a finished RunningHub job, from the credits its task reported and recorded on the row. */
export function logRunningHubJobCost(db: Database.Database, job: QueueJob, status: "done" | "failed"): void {
  const recorded = db.prepare("SELECT cost_usd, cost_basis, cost_reason FROM jobs WHERE id = ?").get(job.id) as {
    cost_usd: number | null;
    cost_basis: "measured" | "estimated" | null;
    cost_reason: string | null;
  };
  logCost(
    {
      system: "runninghub",
      kind: costKind(job.type),
      status,
      usd: recorded.cost_usd,
      basis: recorded.cost_usd === null ? null : recorded.cost_basis,
      clip_s: clipSecondsOf(job) ?? undefined,
      job_id: job.id,
      project_id: job.project_id,
      request_id: requestIdOf(db, job),
      formula: recorded.cost_reason ?? "Credits the task used × the plan's price per credit",
    },
    status === "done" ? jobCostTitle(jobLabel(job.type), recorded.cost_usd, clipSecondsOf(job)) : `${jobLabel(job.type)} failed`,
    recorded.cost_reason ?? job.id,
  );
}
