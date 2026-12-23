import type Database from "better-sqlite3";
import { getBackendByKind } from "../db/accessors/backends";
import { logWarn } from "../logs";
import { validateSnapshotInputs, type GenerationSnapshot } from "../prompt/snapshot";
import { RUNNINGHUB_INSTANCE } from "../../providers/fixtures";
import { isUnanswered, RunningHubClient, RunningHubQueueFull, RUNNINGHUB_ORIGIN, type RunningHubTaskState } from "../runninghub/client";
import { prepareRunningHubGraph } from "../runninghub/graph";
import {
  markRunningHubFull,
  RUNNINGHUB_DEADLINE_MS,
  RUNNINGHUB_UNREACHABLE_MS,
  runningHubApiKey,
  runningHubCreditUsd,
  runningHubCost,
  runningHubOutputs,
  runningHubWorkflowId,
  uploadOnce,
} from "../runninghub/jobs";
import { validateImageFingerprints, validateWorkerDispatch } from "./dispatch-rules";
import { JobCanceledError, type Recovery, type WorkerContext } from "./job-context";
import { collectGraphInputs } from "./job-inputs";
import type { QueueJob } from "./job-types";
import { outputIsGone } from "./output-gone";

/** A finished RunningHub task whose file could not be fetched yet; its CDN link stays, so recovery fetches it again. */
class RunningHubOutputPending extends Error {
  constructor(cause: unknown) {
    super(`The RunningHub output could not be fetched yet: ${(cause as Error)?.message ?? cause}`, { cause });
  }
}

/*
  Inputs are uploaded while the job is queued. It is marked running just
  before its graph is submitted, so an app that stops mid-submit leaves a
  running job with no task id, which recovery fails rather than submits (and
  pays for) again. A plan with every slot busy refuses the submit and the job
  goes back to waiting. Its start and task id are recorded once accepted.
*/
export async function runRunningHubJob(worker: WorkerContext, job: QueueJob, db: Database.Database, client: RunningHubClient) {
  const params = JSON.parse(job.params_json);
  let taskId: string;
  // Not started until RunningHub accepts the task: a refused submit records no time.
  worker.currentJobStartedMs = null;
  try {
    validateWorkerDispatch(job.type, params, "runninghub");
    validateImageFingerprints(job, params);
    if (params.snapshot) validateSnapshotInputs(params.snapshot as GenerationSnapshot, job.project_id);
    if (!params.promptGraph || typeof params.promptGraph !== "object") {
      throw new Error("Job has no ComfyUI graph. This is a bug in the dispatcher, not a backend problem.");
    }
    // A take's references go up side by side, not one after another.
    const uploaded = new Map<string, string>(
      await Promise.all(
        [...collectGraphInputs(params.promptGraph, job)].map(
          async ([value, localPath]) => [value, await uploadOnce(client, localPath)] as [string, string],
        ),
      ),
    );
    const graph = prepareRunningHubGraph(params.promptGraph, uploaded);
    if (
      !db
        .prepare("UPDATE jobs SET status = 'running', backend_id = ? WHERE id = ? AND status = 'queued'")
        .run(getBackendByKind("runninghub", db)?.id ?? null, job.id).changes
    )
      return;
    try {
      taskId = await client.create(graph, { workflowId: runningHubWorkflowId(db), instanceType: RUNNINGHUB_INSTANCE });
    } catch (error) {
      if (error instanceof RunningHubQueueFull) {
        markRunningHubFull();
        db.prepare("UPDATE jobs SET status = 'queued' WHERE id = ? AND status = 'running' AND remote_id IS NULL").run(job.id);
        return;
      }
      if (isUnanswered(error)) {
        throw new Error(
          `RunningHub did not answer the submit, so a task may have started and be billing. Check runninghub.ai before queueing this again. (${(error as Error).message})`,
        );
      }
      throw error;
    }
  } catch (err: any) {
    worker.failJob(db, job, err.message);
    return;
  }

  const started = db
    .prepare("UPDATE jobs SET started_at = ?, remote_id = ?, error = NULL WHERE id = ? AND status = 'running'")
    .run(new Date().toISOString(), taskId, job.id);
  if (!started.changes) {
    // Canceled while the task was being submitted: it is stopped there too.
    // The task id is kept on the canceled row first, so a failed cancel is sent again by recovery.
    db.prepare("UPDATE jobs SET remote_id = ? WHERE id = ? AND status = 'canceled' AND remote_id IS NULL").run(taskId, job.id);
    await cancelRunningHubTask(worker, client, job, taskId, db);
    return;
  }
  worker.currentJobStartedMs = Date.now();
  worker.notify({ jobId: job.id, status: "running", progress: 0.02 });
  if (params.checkpoint) worker.lastCheckpoint = params.checkpoint;

  const deadline = Date.now() + RUNNINGHUB_DEADLINE_MS;
  let lastReadAt = Date.now();
  for (;;) {
    if (!worker.isLive(db, job)) {
      await cancelRunningHubTask(worker, client, job, taskId, db);
      return;
    }
    if (Date.now() >= deadline) {
      await client.cancel(taskId).catch(() => {});
      worker.failJob(db, job, "RunningHub did not finish this task within an hour, so it was canceled.");
      return;
    }
    let state: RunningHubTaskState;
    try {
      state = await client.state(taskId);
      lastReadAt = Date.now();
    } catch (err: any) {
      if (Date.now() - lastReadAt >= RUNNINGHUB_UNREACHABLE_MS) {
        // The task keeps running there; recovery collects it once RunningHub answers again.
        worker.setBackendAvailability(false, "RunningHub", RUNNINGHUB_ORIGIN, `Recovery paused: ${err.message}`, "runninghub");
        return;
      }
      logWarn("runninghub", `Status read failed for job ${job.id}; retrying`, err?.message);
      await new Promise((resolve) => setTimeout(resolve, worker.runningHubPollMs));
      continue;
    }
    if (await settleRunningHubTask(worker, job, db, client, state)) return;
    const progress = state.status === "running" ? 0.1 : 0.03;
    db.prepare("UPDATE jobs SET progress = ? WHERE id = ? AND progress < ?").run(progress, job.id, progress);
    await new Promise((resolve) => setTimeout(resolve, worker.runningHubPollMs));
  }
}

/**
 * Land a task that has finished there: record its cost, then store its
 * files or fail the job. False while it is still queued or running. Files
 * that cannot be fetched keep the job running; recovery fetches them again
 * from RunningHub's CDN rather than buying the render a second time.
 */
async function settleRunningHubTask(
  worker: WorkerContext,
  job: QueueJob,
  db: Database.Database,
  client: RunningHubClient,
  state: RunningHubTaskState,
): Promise<boolean> {
  if (state.status === "failed") {
    db.prepare("UPDATE jobs SET cost_usd = 0, cost_basis = 'measured', cost_reason = ? WHERE id = ?").run(
      "RunningHub does not bill a task that fails.",
      job.id,
    );
    worker.failJob(db, job, `RunningHub: ${state.error}`);
    return true;
  }
  if (state.status !== "completed") return false;
  const cost = runningHubCost(state.credits, state.seconds, runningHubCreditUsd(db), state.coins ?? null);
  db.prepare("UPDATE jobs SET cost_usd = ?, cost_basis = ?, cost_reason = ? WHERE id = ?").run(cost.usd, cost.basis, cost.reason, job.id);
  if (!state.files.length) {
    worker.failJob(db, job, "RunningHub finished the task but returned no files.");
    return true;
  }
  const { outputs, urls } = runningHubOutputs(state.files);
  const outputClient = {
    downloadViewMedia: async (filename: string, destination: string, _subfolder?: string, _type?: string, signal?: AbortSignal) => {
      const url = urls.get(filename);
      if (!url) throw new Error(`RunningHub listed no link for ${filename}.`);
      try {
        return await client.download(url, destination, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new RunningHubOutputPending(error);
      }
    },
  };
  try {
    const stored = db.prepare("SELECT 1 FROM jobs WHERE id = ? AND output_path IS NOT NULL").get(job.id);
    if (!stored) await worker.handleJobOutputs(job, outputs, outputClient, db);
    worker.finishJob(db, job, "done");
    worker.notify({ jobId: job.id, status: "done", progress: 1 });
  } catch (err: any) {
    if (err instanceof JobCanceledError) return true;
    if (err instanceof RunningHubOutputPending && worker.isLive(db, job)) {
      if (outputIsGone(job.id, err)) {
        worker.failJob(
          db,
          job,
          `RunningHub finished this task but its file is gone: ${(err.cause as Error).message} Check task ${job.remote_id ?? ""} on runninghub.ai.`,
        );
        return true;
      }
      logWarn("runninghub", `Output of job ${job.id} could not be fetched; it will be fetched again`, err.message);
      worker.setBackendAvailability(false, "RunningHub", RUNNINGHUB_ORIGIN, `Recovery paused: ${err.message}`, "runninghub");
      return true;
    }
    worker.failJob(db, job, err.message);
  }
  return true;
}

/** Stop a canceled job's task. A failed cancel keeps the task id, and recovery sends it again. */
export async function cancelRunningHubTask(
  worker: WorkerContext,
  client: RunningHubClient,
  job: QueueJob,
  taskId: string,
  db: Database.Database,
): Promise<void> {
  try {
    await client.cancel(taskId);
    db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ? AND status = 'canceled'").run(job.id);
    worker.cancelRequested.delete(job.id);
  } catch (err: any) {
    logWarn("runninghub", `Could not cancel task ${taskId} of job ${job.id}; will retry`, err?.message);
  }
}

/** Ask RunningHub after an interrupted job: send its owed cancel, or land what finished. */
export async function recoverRunningHubRun(worker: WorkerContext, job: QueueJob, db: Database.Database): Promise<Recovery> {
  if (!job.remote_id) {
    if (job.status === "canceled") return "next";
    worker.failJob(
      db,
      job,
      "The app restarted before RunningHub confirmed this task. Check runninghub.ai before queueing it again, so it is not paid for twice.",
    );
    return "next";
  }
  const key = runningHubApiKey(db);
  if (!key) {
    const reason = "RunningHub API key is not configured in Settings — recovery paused.";
    logWarn("runninghub", `Recovery paused for job ${job.id} (task ${job.remote_id})`, reason);
    worker.setBackendAvailability(false, "RunningHub", RUNNINGHUB_ORIGIN, reason, "runninghub");
    return "hold";
  }
  const client = new RunningHubClient(key);
  if (job.status === "canceled") {
    await cancelRunningHubTask(worker, client, job, job.remote_id, db);
    return "next";
  }
  try {
    if (job.started_at) worker.currentJobStartedMs = Date.parse(job.started_at);
    const state = await client.state(job.remote_id);
    worker.setBackendAvailability(true, "RunningHub", RUNNINGHUB_ORIGIN, undefined, "runninghub");
    // Still rendering there: asked again next tick. The others are checked meanwhile, and a running row keeps this slot busy.
    await settleRunningHubTask(worker, job, db, client, state);
  } catch (err: any) {
    worker.setBackendAvailability(false, "RunningHub", RUNNINGHUB_ORIGIN, `Recovery paused: ${err.message}`, "runninghub");
    return "hold";
  }
  return "next";
}
