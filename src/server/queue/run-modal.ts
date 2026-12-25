import type Database from "better-sqlite3";
import { getBackend } from "../db/accessors/backends";
import { setSetting } from "../db/accessors/settings";
import { logWarn } from "../logs";
import type { ModalJobClient, ModalJobState } from "../modal/job-client";
import type { ProviderKind } from "../providers/connections";
import { JobCanceledError, type ComfyOutputClient, type Recovery, type WorkerContext } from "./job-context";
import { collectGraphInputs } from "./job-inputs";
import { PENDING_RELEASES_KEY, pendingReleases, RELEASE_RETRY_MS, type PendingRelease } from "./job-ledger";
import type { QueueJob } from "./job-types";
import { outputIsGone } from "./output-gone";
import { measuredModalCost, recordModalBoots } from "./modal-cost";

/**
 * A finished Modal render whose output could not be fetched. The output stays
 * on the Volume (it is released only after the local copy exists), so the job
 * stays running and recovery fetches it again rather than the render being
 * failed and bought a second time.
 */
export class ModalOutputPending extends Error {
  constructor(cause: unknown) {
    super(`The Modal output could not be fetched yet: ${(cause as Error)?.message ?? cause}`, { cause });
  }
}

/**
 * Modal keeps committed outputs only so an interrupted app can still collect
 * them. Once the local copy and its row exist that copy is dead weight on
 * the user's Volume. Best effort: a failure leaves a file behind, never a job.
 */
/*
  Releasing deletes Modal's copy, so it is called only after the local file
  and row exist. A release that fails is remembered and retried from idle
  ticks; job-control is the CPU service, so a retry never wakes a GPU.
*/
export async function releaseModalOutputs(
  worker: WorkerContext,
  modal: ModalJobClient,
  job: QueueJob,
  db: Database.Database,
): Promise<void> {
  try {
    await modal.release(job.id);
  } catch (err: any) {
    logWarn("modal", `Could not release Modal outputs for job ${job.id}; will retry`, err?.message);
    if (!job.backend_id) return;
    const pending = pendingReleases(db);
    if (!pending.some((item) => item.job_id === job.id)) {
      setSetting(PENDING_RELEASES_KEY, JSON.stringify([...pending, { job_id: job.id, backend_id: job.backend_id }]), db);
    }
  }
}

export async function retryPendingReleases(worker: WorkerContext, db: Database.Database): Promise<void> {
  if (Date.now() - worker.lastReleaseRetryAt < RELEASE_RETRY_MS) return;
  worker.lastReleaseRetryAt = Date.now();
  const pending = pendingReleases(db);
  if (pending.length === 0) return;
  const left: PendingRelease[] = [];
  for (const item of pending) {
    const backend = getBackend(item.backend_id, db);
    // A deleted connection cannot be reached again; its entry is dropped.
    if (!backend) continue;
    try {
      await worker.getModalJobClient(backend, db).release(item.job_id);
    } catch {
      left.push(item);
    }
  }
  setSetting(PENDING_RELEASES_KEY, JSON.stringify(left), db);
}

/**
 * A submit whose answer never arrived may still have started a paid GPU
 * call. The control plane knows calls by job id, so ask it: a recorded call
 * is adopted and collected like any other, and only a job it has never
 * heard of (404) is failed with the submit's own error. A claim still being
 * spawned, or a control plane that does not answer, is asked again for the
 * same five minutes a status read gets. If Modal still does not answer then,
 * the call may be rendering and billing, so null leaves the job running for
 * recovery to ask again (findInterruptedModalCall). A job canceled meanwhile is
 * looked up all the same: its call has to be known to be canceled.
 */
async function adoptSubmittedModalCall(
  worker: WorkerContext,
  modal: ModalJobClient,
  job: QueueJob,
  db: Database.Database,
  submitError: unknown,
): Promise<string | null> {
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    let unanswered: Error | null = null;
    try {
      const state = await modal.status(job.id);
      if (typeof state.call_id === "string") {
        logWarn("modal", `Modal accepted job ${job.id} though its submit failed; collecting it`, (submitError as Error)?.message);
        return state.call_id;
      }
    } catch (error) {
      if ((error as { status?: number })?.status === 404) {
        worker.assertLive(db, job);
        throw submitError;
      }
      unanswered = error as Error;
    }
    if (Date.now() >= deadline) {
      if (!unanswered) throw submitError;
      const reason = `Recovery paused: Modal did not say whether it accepted a job: ${unanswered.message}`;
      worker.setBackendAvailability(false, undefined, undefined, reason, "modal");
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, worker.modalPollMs));
  }
}

/** When a restart first found each job's claim without a call, so a spawn that never happened is not waited on for good. */
const unspawnedSince = new Map<string, number>();

/**
 * A job the app stopped on before its call id was recorded. The control plane
 * knows calls by job id, so ask it before giving up on one that may be
 * rendering and billing: the id found is recorded and collected like any
 * other. Null when Modal has no call for this job.
 */
export async function findInterruptedModalCall(
  worker: WorkerContext,
  job: QueueJob,
  backend: { url: string; name: string; kind: ProviderKind },
  db: Database.Database,
): Promise<{ callId: string } | Recovery | null> {
  let state: ModalJobState;
  try {
    state = await worker.getModalJobClient(backend, db).status(job.id);
  } catch (error) {
    if ((error as { status?: number })?.status === 404) return null;
    worker.setBackendAvailability(false, backend.name, backend.url, `Recovery paused: ${(error as Error).message}`, backend.kind);
    return "hold";
  }
  if (typeof state.call_id === "string") {
    unspawnedSince.delete(job.id);
    db.prepare("UPDATE jobs SET remote_id = ? WHERE id = ?").run(state.call_id, job.id);
    return { callId: state.call_id };
  }
  const since = unspawnedSince.get(job.id) ?? Date.now();
  unspawnedSince.set(job.id, since);
  if (Date.now() - since < 5 * 60_000) return "next";
  unspawnedSince.delete(job.id);
  return null;
}

/**
 * Cancel a durable call. A 404 or 409 says the control plane holds no such
 * call for this job (its record expired, or names another call), so nothing is
 * left to cancel; asking forever would hold the lane behind it.
 */
export async function cancelModalCall(modal: ModalJobClient, jobId: string, callId: string): Promise<void> {
  try {
    await modal.cancel(jobId, callId);
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status !== 404 && status !== 409) throw error;
    logWarn("modal", `Modal no longer holds call ${callId} of job ${jobId}; nothing is left to cancel`, (error as Error).message);
  }
}

export async function runDurableModalJob(
  worker: WorkerContext,
  job: QueueJob,
  graph: Record<string, any>,
  backend: { url: string },
  db: Database.Database,
): Promise<{ outputs: Record<string, any>; client: ComfyOutputClient } | null> {
  const modal = worker.getModalJobClient(backend, db);
  const inputs = collectGraphInputs(graph, job);
  let callId: string;
  try {
    callId = await modal.submit(job.id, graph, inputs);
  } catch (error) {
    const adopted = await adoptSubmittedModalCall(worker, modal, job, db, error);
    if (adopted === null) return null;
    callId = adopted;
  }
  db.prepare("UPDATE jobs SET remote_id = ? WHERE id = ?").run(callId, job.id);

  const absoluteDeadline = Date.now() + 45 * 60_000;
  let lastHeartbeatAt = Date.now();
  let lastUpdatedAt: string | undefined;
  let lastAttempt = 0;
  let lastProgress = -1;
  let lastStatusOkAt = Date.now();
  for (;;) {
    if (!worker.isLive(db, job)) {
      await cancelModalCall(modal, job.id, callId);
      db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ? AND status = 'canceled'").run(job.id);
      return null;
    }
    if (Date.now() >= absoluteDeadline) {
      await modal.cancel(job.id, callId);
      throw new Error("Modal generation exceeded the 45 minute execution ceiling and was canceled.");
    }

    /*
      A status read is a CPU call about a durable GPU call that keeps
      running whatever happens to this read. Failing the job on one timed-out
      poll abandoned a render that still completed, was billed, and was never
      downloaded or released. Transient read errors are retried for the same
      five minutes a silent heartbeat is. After that the job stays running
      with its call id and recovery collects it once Modal answers again:
      a cancel sent into the same outage cannot be confirmed, so failing
      here could leave a billed call running and invite a second purchase.
    */
    let state: ModalJobState;
    try {
      state = await modal.status(job.id);
      lastStatusOkAt = Date.now();
    } catch (err: any) {
      if (Date.now() - lastStatusOkAt >= 5 * 60_000) {
        worker.setBackendAvailability(
          false,
          undefined,
          undefined,
          `Recovery paused: Modal status could not be read for five minutes: ${err?.message ?? err}`,
          "modal",
        );
        return null;
      }
      logWarn("modal", `Modal status read failed for job ${job.id}; retrying`, err?.message);
      await new Promise((resolve) => setTimeout(resolve, worker.modalPollMs));
      continue;
    }
    recordModalBoots(db, job, state);
    if (state.gpu_attempts) {
      db.prepare("UPDATE jobs SET gpu_attempts_json = ? WHERE id = ?").run(JSON.stringify(state.gpu_attempts), job.id);
    }
    if (["completed", "failed", "canceled"].includes(state.status)) {
      const cost = measuredModalCost(state);
      db.prepare("UPDATE jobs SET cost_usd = ?, cost_basis = ?, cost_reason = ? WHERE id = ?").run(
        cost.usd,
        cost.basis,
        cost.reason,
        job.id,
      );
    }
    if (state.updated_at && state.updated_at !== lastUpdatedAt) {
      lastUpdatedAt = state.updated_at;
      lastHeartbeatAt = Date.now();
    }
    if (typeof state.attempt === "number" && state.attempt > lastAttempt) {
      if (lastAttempt > 0) {
        logWarn("modal", `Modal resumed job ${job.id} after preemption`, `GPU attempt ${state.attempt}`);
        worker.notify({
          jobId: job.id,
          status: "running",
          progress: Math.max(0, lastProgress),
          message: `GPU worker resumed after preemption (attempt ${state.attempt})`,
        });
      }
      lastAttempt = state.attempt;
    }
    const progress = typeof state.progress === "number" ? state.progress : 0;
    if (progress > lastProgress) {
      lastProgress = progress;
      db.prepare("UPDATE jobs SET progress = ? WHERE id = ?").run(progress, job.id);
      worker.notify({ jobId: job.id, status: "running", progress });
    }
    if (state.status === "completed") {
      if (!state.result?.outputs) throw new Error("Modal completed without an output manifest.");
      const outputClient = {
        downloadViewMedia: async (filename: string, destination: string, subfolder?: string, _type?: string, signal?: AbortSignal) => {
          try {
            return await modal.download(subfolder || job.id, filename, destination, signal);
          } catch (error) {
            if (signal?.aborted) throw error;
            throw new ModalOutputPending(error);
          }
        },
      };
      return { outputs: state.result.outputs, client: outputClient };
    }
    if (state.status === "failed") throw new Error(state.error || "Modal generation failed.");
    if (state.status === "canceled") throw new JobCanceledError();
    if (state.status === "running" && Date.now() - lastHeartbeatAt >= 5 * 60_000) {
      await modal.cancel(job.id, callId);
      throw new Error("Modal generation made no progress for five minutes and was canceled.");
    }
    await new Promise((resolve) => setTimeout(resolve, worker.modalPollMs));
  }
}

/** Ask the control plane after an interrupted job: send its owed cancel, collect what finished, or keep waiting. */
export async function recoverModalRun(
  worker: WorkerContext,
  job: QueueJob & { remote_id: string },
  backend: { url: string; name: string; kind: ProviderKind },
  db: Database.Database,
): Promise<Recovery> {
  try {
    const modal = worker.getModalJobClient(backend, db);
    if (job.status === "canceled") {
      await cancelModalCall(modal, job.id, job.remote_id);
      db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ? AND status = 'canceled'").run(job.id);
      worker.cancelRequested.delete(job.id);
      return "next";
    }
    const state = await modal.status(job.id);
    recordModalBoots(db, job, state);
    const recordedCost = measuredModalCost(state);
    db.prepare("UPDATE jobs SET cost_usd = ?, cost_basis = ?, cost_reason = ?, gpu_attempts_json = ? WHERE id = ?").run(
      recordedCost.usd,
      recordedCost.basis,
      recordedCost.reason,
      JSON.stringify(state.gpu_attempts ?? []),
      job.id,
    );
    // Still rendering there: asked again next tick, while the others are checked.
    if (state.status === "pending" || state.status === "running") return "next";
    if (state.status === "failed") {
      worker.failJob(db, job, state.error || "Durable Modal generation failed.");
      return "next";
    }
    if (state.status === "canceled") {
      worker.failJob(db, job, "Durable Modal generation was canceled before the app reconnected.");
      return "next";
    }
    if (!state.result?.outputs) {
      worker.failJob(db, job, "Durable Modal generation completed without an output manifest.");
      return "next";
    }
    const outputClient = {
      downloadViewMedia: (filename: string, destination: string, subfolder?: string, _type?: string, signal?: AbortSignal) =>
        modal.download(subfolder || job.id, filename, destination, signal),
    };
    const stored = db.prepare("SELECT 1 FROM jobs WHERE id = ? AND output_path IS NOT NULL").get(job.id);
    if (!stored) await worker.handleJobOutputs(job, state.result.outputs, outputClient, db);
    worker.finishJob(db, job, "done");
    worker.notify({ jobId: job.id, status: "done", progress: 1 });
    await releaseModalOutputs(worker, modal, job, db);
  } catch (err: any) {
    // A job canceled while it was being collected is no outage of Modal.
    if (err instanceof JobCanceledError || !worker.isLive(db, job)) return "hold";
    if (outputIsGone(job.id, err)) {
      worker.failJob(db, job, `Modal finished this job but its file is gone: ${err.message}`);
      return "next";
    }
    worker.setBackendAvailability(false, backend.name, backend.url, `Recovery paused: ${err.message}`, backend.kind);
    return "hold";
  }
  return "next";
}
