import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { costBreakdownOnGpu, costOnGpu, modalGpuRate } from "../cost";
import { formatUsd } from "../../providers/money";
import { logCost } from "../logs";
import type { ModalJobState } from "../modal/job-client";

/*
  A Modal job's cost from the GPU attempts the durable call recorded, at the
  container's full billed rate (GPU, CPU and memory, as boot and idle are
  priced). Container boot and scale-down are logged as their own events, so
  they are not counted here.

  Every attempt timed to completion is measured. A preempted attempt only
  reported heartbeats, so its last heartbeat is a lower bound and the total is
  an estimate. Missing timing, or a final attempt that never finished, is
  unknown.
*/
export function measuredModalCost(state: Pick<ModalJobState, "attempt" | "gpu_attempts">): {
  usd: number | null;
  basis: "measured" | "estimated" | null;
  reason: string | null;
} {
  const attempts = state.gpu_attempts;
  if (
    !attempts?.length ||
    attempts.length !== state.attempt ||
    !attempts[attempts.length - 1].complete ||
    attempts.some((entry, index) => entry.attempt !== index + 1 || !Number.isFinite(entry.gpu_seconds) || entry.gpu_seconds < 0)
  ) {
    return { usd: null, basis: null, reason: "Complete GPU timing is unavailable for one or more attempts." };
  }
  // Each attempt at the rate of the GPU it ran on; a redeploy can move a resumed call.
  const unknownGpu = attempts.find((entry) => !modalGpuRate(entry.gpu));
  if (unknownGpu) return { usd: null, basis: null, reason: `No published Modal rate for GPU '${unknownGpu.gpu}'.` };
  const usd = attempts.reduce((sum, entry) => sum + costOnGpu(entry.gpu_seconds, entry.gpu)!, 0);
  if (attempts.every((entry) => entry.complete)) return { usd, basis: "measured", reason: null };
  return { usd, basis: "estimated", reason: "A preempted attempt is timed to its last heartbeat, so the true cost may be higher." };
}

/** The arithmetic of a Modal job's cost, per GPU its attempts ran on. */
export function modalJobFormula(attempts: ModalJobState["gpu_attempts"]): string | null {
  if (!attempts?.length) return null;
  const byGpu = new Map<string, { gpu?: string; seconds: number }>();
  for (const entry of attempts) {
    const key = modalGpuRate(entry.gpu)?.label ?? entry.gpu ?? "";
    const current = byGpu.get(key) ?? { gpu: entry.gpu, seconds: 0 };
    current.seconds += entry.gpu_seconds;
    byGpu.set(key, current);
  }
  const lines = [...byGpu.values()].map(({ gpu, seconds }) => costBreakdownOnGpu(seconds, gpu));
  return lines.every(Boolean) ? lines.join(" + ") : null;
}

/*
  Modal warm-up and idle are recorded as finished jobs of their own, in the
  project of the job they served or followed, with their cost on the row and a
  cost event naming that row. They are never queued or dispatched.
*/
export function recordModalCostJob(
  db: Database.Database,
  entry: {
    type: "modal_warmup" | "modal_idle";
    projectId: string;
    seconds: number;
    finishedAt?: number;
    forJobId?: string;
    attempt?: number;
    /** The GPU the container ran on. Idle without one takes the GPU of the job it followed. */
    gpu?: string | null;
  },
): string | null {
  if (!Number.isFinite(entry.seconds) || entry.seconds < 0) return null;
  if (!db.prepare("SELECT 1 FROM project_roots WHERE project_id = ?").get(entry.projectId)) return null;
  const id = randomUUID();
  const finished = entry.finishedAt ?? Date.now();
  const started = new Date(finished - entry.seconds * 1000).toISOString();
  let gpu = entry.gpu;
  if (gpu === undefined && entry.forJobId) {
    const row = db.prepare("SELECT gpu_attempts_json FROM jobs WHERE id = ?").get(entry.forJobId) as
      { gpu_attempts_json: string | null } | undefined;
    try {
      gpu = (JSON.parse(row?.gpu_attempts_json ?? "[]") as Array<{ gpu?: string }>).at(-1)?.gpu;
    } catch {
      gpu = undefined;
    }
  }
  const usd = costOnGpu(entry.seconds, gpu);
  const formula = costBreakdownOnGpu(entry.seconds, gpu) ?? `No published Modal rate for GPU '${gpu}'.`;
  const params = {
    routing: { provider: "modal" },
    for_job_id: entry.forJobId,
    attempt: entry.attempt,
    seconds: entry.seconds,
    ...(gpu ? { gpu } : {}),
  };
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, progress, created_at, started_at, finished_at,
      exec_ms, cost_usd, cost_basis, cost_reason) VALUES (?, ?, ?, 'done', ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    entry.projectId,
    entry.type,
    JSON.stringify(params),
    new Date().toISOString(),
    started,
    new Date(finished).toISOString(),
    Math.round(entry.seconds * 1000),
    usd,
    usd === null ? null : "estimated",
    entry.type === "modal_warmup"
      ? "Timed inside the container from boot to ComfyUI ready; the restore before it is billed but not observable."
      : "Timed by the queue; the container scale-down itself is not observable.",
  );
  const kind = entry.type === "modal_warmup" ? "boot" : "idle";
  logCost(
    {
      system: "modal",
      kind,
      status: "done",
      usd,
      basis: usd === null ? null : "estimated",
      render_s: entry.seconds,
      formula,
      job_id: id,
      project_id: entry.projectId,
      ...(entry.forJobId ? { for_job_id: entry.forJobId } : {}),
      ...(entry.attempt ? { attempt: entry.attempt } : {}),
    },
    `Modal ${kind === "boot" ? "warm-up" : "idle"} · ${usd === null ? "cost unavailable" : formatUsd(usd)}`,
    formula,
  );
  return id;
}

/* Each container warm-up a job caused, recorded once per attempt. */
export function recordModalBoots(
  db: Database.Database,
  job: { id: string; project_id: string },
  state: Pick<ModalJobState, "boots">,
): void {
  for (const boot of state.boots ?? []) {
    const recorded = db
      .prepare(
        `SELECT 1 FROM jobs WHERE type = 'modal_warmup'
      AND json_extract(params_json, '$.for_job_id') = ? AND json_extract(params_json, '$.attempt') = ?`,
      )
      .get(job.id, boot.attempt);
    if (recorded) continue;
    recordModalCostJob(db, {
      type: "modal_warmup",
      projectId: job.project_id,
      seconds: boot.boot_seconds,
      forJobId: job.id,
      attempt: boot.attempt,
      gpu: boot.gpu ?? null,
    });
  }
}
