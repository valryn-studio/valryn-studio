import type Database from "better-sqlite3";
import { getDb } from "../../db/connection";
import { notFound, refused } from "../../errors";
import { allMedia } from "../../project-fs/model";
import { currentTake, type ScannedProject, scanProject } from "../../project-fs/scan";
import { redactProviderMessage } from "../../providers/redact";
import { laneOf } from "../../queue/lanes";
import { getQueueWorker, runningQueueWorker } from "../../queue/worker";
import { folderContext, type FolderContext } from "../generation/context";

/* A project's jobs: read, waited for and canceled from SQLite only. Nothing here calls a provider. */

/*
  A wait sends no response headers until it returns, and common HTTP clients
  (Node's fetch among them) give up after 300 seconds without them, so the cap
  stays well under that.
*/
export const WAIT_MAX_SECONDS = 240;

// The columns jobView reads; params_json carries whole graphs and is never needed here.
const JOB_COLUMNS = `id, type, status, progress, error, output_path, created_at, started_at, finished_at,
  cost_usd, cost_basis, cost_reason, gpu_attempts_json, result_json, progress_at, json_extract(params_json, '$.routing.provider') AS provider,
  json_extract(params_json, '$.requested_duration_s') AS requested_duration_s, json_extract(params_json, '$.batch_id') AS batch_id,
  COALESCE(json_extract(params_json, '$.shot_id'), json_extract(params_json, '$.folder.target_id'), json_extract(params_json, '$.scene_id')) AS target_id,
  json_extract(params_json, '$.source') AS source`;

interface JobRow {
  id: string;
  type: string;
  status: string;
  progress: number | null;
  error: string | null;
  output_path: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  cost_usd: number | null;
  cost_basis: string | null;
  cost_reason: string | null;
  gpu_attempts_json: string | null;
  result_json: string | null;
  provider: string | null;
  requested_duration_s: number | null;
  batch_id: string | null;
  progress_at: string | null;
  target_id: string | null;
  source: string | null;
}

const TERMINAL = new Set(["done", "failed", "canceled"]);

/** Why a job has no recorded cost, when the row itself does not say. Never a guess at the amount. */
function missingCostReason(row: JobRow): string {
  if (!TERMINAL.has(row.status)) return "Cost is recorded when the job finishes.";
  if (row.status === "canceled" && !row.started_at) return "Canceled before it ran; nothing was billed.";
  if (row.provider === "modal") return "This job finished before per-job Modal timing was recorded, so its GPU cost is unknown.";
  if (row.provider === "fal") return "No FAL charge was recorded for this job.";
  if (row.provider === "runninghub") return "RunningHub reported no credits for this job.";
  return "No cost was recorded for this job.";
}

/** A running job whose progress has not moved for this long is reported stalled, and its ETA as unknown. */
export const STALL_SECONDS = 600;

function jobView(row: JobRow) {
  const elapsed = row.started_at ? Math.max(0, (Date.now() - Date.parse(row.started_at)) / 1000) : null;
  const moved = row.progress_at ?? row.started_at;
  const still = row.status === "running" && moved ? Math.max(0, (Date.now() - Date.parse(moved)) / 1000) : null;
  const stalled = still !== null && still >= STALL_SECONDS;
  const eta =
    !stalled && row.status === "running" && elapsed !== null && (row.progress ?? 0) > 0 && (row.progress ?? 0) < 1
      ? (elapsed * (1 - row.progress!)) / row.progress!
      : null;
  const laneState = row.status === "queued" ? runningQueueWorker()?.getLaneBackendState(laneOf(row.type, row.provider)) : null;
  const waitingReason = laneState && !laneState.available && laneState.reason ? laneState.reason : null;
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    ...(row.provider ? { provider: row.provider } : {}),
    ...(row.batch_id ? { batch_id: row.batch_id } : {}),
    ...(waitingReason ? { waiting_reason: waitingReason } : {}),
    progress: row.status === "running" ? (row.progress ?? 0) : undefined,
    ...(stalled
      ? {
          stalled: true,
          stalled_for_seconds: Math.round(still!),
          stall_note: `Progress has not moved for ${Math.round(still! / 60)} min. It may still finish; cancel_jobs stops it, and nothing is retried on its own.`,
        }
      : {}),
    output_path: row.output_path,
    error: row.error ? redactProviderMessage(row.error) : null,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    // Measured from the queue's own start and finish stamps: how long it ran, or has run so far.
    run_seconds: row.started_at
      ? Math.round(((row.finished_at ? Date.parse(row.finished_at) : Date.now()) - Date.parse(row.started_at)) / 1000)
      : null,
    cost_usd: row.cost_usd,
    cost_basis: row.cost_basis,
    cost_reason: row.cost_reason ?? (row.cost_usd === null ? missingCostReason(row) : null),
    // An attempt's own `complete` is renamed so it is never read as the wait's top-level `complete`.
    gpu_attempts: (row.gpu_attempts_json ? (JSON.parse(row.gpu_attempts_json) as Array<Record<string, unknown>>) : []).map(
      ({ complete, ...attempt }) => (complete === undefined ? attempt : { ...attempt, gpu_attempt_complete: complete }),
    ),
    eta_seconds: eta === null || !Number.isFinite(eta) ? null : Math.round(eta),
    eta_basis: eta === null ? null : "estimated",
    ...(row.result_json ? { result: JSON.parse(row.result_json) as Record<string, unknown> } : {}),
    ...(row.requested_duration_s != null ? { requested_duration_s: row.requested_duration_s } : {}),
  };
}

/** An output shorter than this share of the length asked for is reported as short. */
const SHORT_OUTPUT_SHARE = 0.5;

/**
 * What a finished job left behind, read from the folder once it has landed:
 * the output's measured length (a model may return less than was asked for,
 * e.g. the music models treat duration_s as a maximum), and for a take, which
 * take is now its shot's current one (pinned, else newest).
 */
/**
 * What a job works on, so a wait's results can be matched to shots without
 * relying on queue order: the shot, scene or asset it writes into, by id and
 * folder, or the file it reads (an upscale's take, a composition).
 */
function jobTarget(scan: ScannedProject, row: JobRow): { target?: { id: string | null; path: string | null } } {
  if (row.target_id) {
    const owner = [
      ...scan.characters,
      ...scan.locations,
      ...scan.objects,
      ...scan.scenes,
      ...scan.scenes.flatMap((scene) => scene.shots),
    ].find((entry) => entry.data.id === row.target_id);
    return { target: { id: row.target_id, path: owner?.path ?? null } };
  }
  return typeof row.source === "string" ? { target: { id: null, path: row.source } } : {};
}

async function withLandedOutput(ctx: FolderContext, jobs: ReturnType<typeof jobView>[]) {
  if (!jobs.some((job) => job.status === "done" && job.output_path)) return jobs;
  const scan = await scanProject(ctx.scan.root);
  const media = new Map([...allMedia(scan), ...scan.exports].map((item) => [item.path, item]));
  return jobs.map((job) => {
    if (job.status !== "done" || !job.output_path) return job;
    const duration = media.get(job.output_path)?.sidecar?.duration_s;
    const shot =
      job.type === "video_generate"
        ? scan.scenes.flatMap((scene) => scene.shots).find((entry) => job.output_path!.startsWith(`${entry.path}/takes/`))
        : undefined;
    const current = shot ? (currentTake(shot)?.path ?? null) : undefined;
    const measured = typeof duration === "number" ? duration : null;
    const asked = "requested_duration_s" in job ? (job.requested_duration_s as number) : null;
    return {
      ...job,
      output_duration_s: measured,
      // Kept like any output, but named: a model may stop far short of the length asked for.
      ...(measured !== null && asked && measured < asked * SHORT_OUTPUT_SHARE
        ? { short_output: `${measured.toFixed(1)} s of the ${asked} s asked for. Listen before using it; generating again is a new call.` }
        : {}),
      ...(shot ? { current_take: current, is_current_take: current === job.output_path } : {}),
    };
  });
}

/**
 * How much of a batch is left, estimated from this batch's own finished jobs:
 * the serial queue runs the rest one at a time, each at the mean duration of
 * finished jobs of its own type (a still is not a take), else of all of them,
 * less what the running job has done. Null until one job has finished.
 */
function batchRemaining(rows: JobRow[], jobs: ReturnType<typeof jobView>[]) {
  const finished = rows
    .filter((row) => row.status === "done" && row.started_at && row.finished_at)
    .map((row) => ({ type: row.type, seconds: (Date.parse(row.finished_at!) - Date.parse(row.started_at!)) / 1000 }))
    .filter((job) => job.seconds > 0);
  const counts = {
    queued: jobs.filter((job) => job.status === "queued").length,
    running: jobs.filter((job) => job.status === "running").length,
  };
  if (!finished.length || counts.queued + counts.running === 0)
    return { ...counts, remaining_eta_seconds: null, remaining_eta_basis: null };
  const mean = (list: typeof finished) => list.reduce((sum, job) => sum + job.seconds, 0) / list.length;
  const overall = mean(finished);
  const meanFor = (type: string) => {
    const same = finished.filter((job) => job.type === type);
    return same.length ? mean(same) : overall;
  };
  const remaining = jobs.reduce(
    (sum, job) =>
      job.status === "queued" ? sum + meanFor(job.type) : job.status === "running" ? sum + (job.eta_seconds ?? meanFor(job.type)) : sum,
    0,
  );
  return { ...counts, remaining_eta_seconds: Math.round(remaining), remaining_eta_basis: "estimated" as const };
}

export interface JobFilter {
  status?: string[];
  type?: string[];
  provider?: string;
  batch_id?: string;
  since?: string;
  limit?: number;
}

/** This project's jobs, newest first, narrowed by status, type, provider, batch or creation time. */
export async function listProjectJobs(project: string, db: Database.Database = getDb(), filter: JobFilter = {}) {
  const ctx = await folderContext(project, db);
  const where = ["project_id = ?"];
  const params: unknown[] = [ctx.projectId];
  if (filter.status?.length) {
    where.push(`status IN (${filter.status.map(() => "?").join(", ")})`);
    params.push(...filter.status);
  }
  if (filter.type?.length) {
    where.push(`type IN (${filter.type.map(() => "?").join(", ")})`);
    params.push(...filter.type);
  }
  if (filter.provider) {
    where.push("json_extract(params_json, '$.routing.provider') = ?");
    params.push(filter.provider);
  }
  if (filter.batch_id) {
    where.push("json_extract(params_json, '$.batch_id') = ?");
    params.push(filter.batch_id);
  }
  if (filter.since) {
    where.push("created_at >= ?");
    params.push(filter.since);
  }
  const rows = db
    .prepare(
      `SELECT ${JOB_COLUMNS}
    FROM jobs WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ?`,
    )
    .all(...params, filter.limit ?? 100) as JobRow[];
  // Each job names what it works on (a shot, scene or asset by id and folder, or the file it reads), as wait_for_jobs does.
  return { jobs: rows.map((row) => ({ ...jobView(row), ...jobTarget(ctx.scan, row) })) };
}

/**
 * Wait until every listed job (mode `all`, the default) or the first of them
 * (mode `any`) is finished, or the timeout passes. `batchIds` adds every job
 * the generation calls that returned those batch ids queued.
 */
export async function waitForJobs(
  project: string,
  jobIds: string[],
  timeoutSeconds = 30,
  db: Database.Database = getDb(),
  options: {
    mode?: "any" | "all";
    signal?: AbortSignal;
    batchIds?: string[];
  } = {},
) {
  const ctx = await folderContext(project, db);
  const mode = options.mode ?? "all";
  // A job or batch id may be given whole or by a unique prefix of 8 or more characters, as ops print them short.
  const prefix = (id: string) => `${id.replace(/[!%_]/g, (mark) => `!${mark}`)}%`;
  jobIds = jobIds.map((id) => {
    if (id.length >= 36 || id.length < 8) return id;
    const found = ctx.db
      .prepare(`SELECT id FROM jobs WHERE project_id = ? AND id LIKE ? ESCAPE '!' LIMIT 2`)
      .all(ctx.projectId, prefix(id)) as Array<{ id: string }>;
    if (found.length > 1) throw refused(`Job id ${id} is the start of more than one job of this project; give more of it.`);
    return found[0]?.id ?? id;
  });
  for (const named of options.batchIds ?? []) {
    let batchId = named;
    if (named.length >= 8 && named.length < 36) {
      const found = ctx.db
        .prepare(
          `SELECT DISTINCT json_extract(params_json, '$.batch_id') AS batch_id FROM jobs WHERE project_id = ? AND json_valid(params_json) AND json_extract(params_json, '$.batch_id') LIKE ? ESCAPE '!' LIMIT 2`,
        )
        .all(ctx.projectId, prefix(named)) as Array<{ batch_id: string }>;
      if (found.length > 1) throw refused(`Batch id ${named} is the start of more than one batch of this project; give more of it.`);
      if (found.length) batchId = found[0].batch_id;
    }
    const rows = ctx.db
      .prepare(
        `SELECT id FROM jobs WHERE project_id = ? AND json_valid(params_json) AND json_extract(params_json, '$.batch_id') = ? ORDER BY created_at, rowid`,
      )
      .all(ctx.projectId, batchId) as Array<{ id: string }>;
    if (!rows.length) throw notFound(`No job of this project has batch_id ${named}.`);
    jobIds = [...jobIds, ...rows.map((row) => row.id).filter((id) => !jobIds.includes(id))];
  }
  if (!jobIds.length) throw refused("Name job_ids or batch_ids to wait for.");
  const deadline = Date.now() + Math.min(WAIT_MAX_SECONDS, Math.max(1, timeoutSeconds)) * 1000;
  const select = db.prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ? AND project_id = ?`);
  for (;;) {
    const rows = jobIds.map((id) => select.get(id, ctx.projectId) as JobRow | undefined);
    if (rows.some((row) => !row)) throw notFound("Job not found in this project.");
    const jobs = (rows as JobRow[]).map((row) => ({ ...jobView(row), ...jobTarget(ctx.scan, row) }));
    const finished = jobs.filter((job) => TERMINAL.has(job.status)).length;
    const complete = mode === "any" ? finished > 0 : finished === jobs.length;
    if (options.signal?.aborted) throw new Error("Wait canceled.");
    if (complete || Date.now() >= deadline) {
      return {
        complete,
        mode,
        finished,
        total: jobs.length,
        ...batchRemaining(rows as JobRow[], jobs),
        jobs: await withLandedOutput(ctx, jobs),
      };
    }
    await jobFinishes(jobIds, 1000, options.signal);
  }
}

/**
 * Resolves when one of `jobIds` reports a finished status, or after `ms`:
 * a wait returns as its job lands instead of up to a second later, and the
 * timer still reads SQLite when the event comes from another process (a second
 * dev server) or the queue is not running here.
 */
function jobFinishes(jobIds: string[], ms: number, signal?: AbortSignal): Promise<void> {
  const watched = new Set(jobIds);
  return new Promise((resolve) => {
    let unsubscribe = () => {};
    // A request the caller dropped ends the wait at once; the loop then reports it canceled.
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    unsubscribe =
      runningQueueWorker()?.subscribe((event) => {
        if (event.jobId && watched.has(event.jobId) && event.status && TERMINAL.has(event.status)) done();
      }) ?? unsubscribe;
    if (signal?.aborted) done();
  });
}

/**
 * Cancel jobs of this project by id, or all of its open jobs (only the queued
 * ones with `queuedOnly`). Each result says what the job was doing, so a job
 * that had already started (and may have been billed) is told apart.
 */
export async function cancelJobs(
  project: string,
  input: { job_ids?: string[]; all?: boolean; batchId?: string; queuedOnly?: boolean },
  db: Database.Database = getDb(),
) {
  const ctx = await folderContext(project, db);
  const open = input.queuedOnly ? "('queued')" : "('queued', 'running')";
  // Queued jobs first: a slot a running job's cancel frees is never handed to work about to be canceled.
  const ids =
    input.all || input.batchId
      ? (
          db
            .prepare(
              `SELECT id FROM jobs WHERE project_id = ? AND status IN ${open} AND (? IS NULL OR json_extract(params_json, '$.batch_id') = ?)
        ORDER BY CASE status WHEN 'queued' THEN 0 ELSE 1 END, created_at`,
            )
            .all(ctx.projectId, input.batchId ?? null, input.batchId ?? null) as Array<{ id: string }>
        ).map((row) => row.id)
      : (input.job_ids ?? []);
  const results = [];
  for (const id of ids) {
    const owned = db.prepare("SELECT status, started_at FROM jobs WHERE id = ? AND project_id = ?").get(id, ctx.projectId) as
      { status: string; started_at: string | null } | undefined;
    if (!owned) {
      results.push({ id, canceled: false, reason: "Not a job of this project." });
      continue;
    }
    results.push({ id, canceled: await getQueueWorker().cancelJob(id), was: owned.status, started: !!owned.started_at });
  }
  return { results };
}
