import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { estimateFromHistory, measuredOn } from "../../cost";
import { generationCall } from "../../providers/call";
import { checkBudget, checkStagedBudgets, intakeBatch, jobEstimate, type StagedJob } from "../budget";
import { getQueueWorker, queueJob as insertJob } from "../worker";

/*
  How every intake file puts a job in the queue: priced, checked against the
  budget of the project it is for, then inserted. Only the files in this folder
  use it; callers go through ../intake.
*/

// All intake paths reserve against the budget of the project they queue for, including UI calls.
export const queueJob: typeof insertJob = (job, db, options) => {
  if (!db) throw new Error("Intake requires its database.");
  // Every job of one generation call carries the call's batch id, which wait_for_jobs can name.
  const batchId = generationCall.getStore()?.batchId;
  if (batchId) job.params.batch_id = batchId;
  const batch = intakeBatch.getStore();
  if (batch) {
    const id = randomUUID();
    const estimate = jobEstimate(job.type, job.params, db);
    job.params.cost = {
      ...job.params.cost,
      estimated_usd: estimate,
      ...(measuredOn(job.params.routing?.provider)
        ? { details: estimateFromHistory(db, job.params.routing.provider, job.type, job.params).reason, basis: "estimated" }
        : {}),
    };
    const reason = estimate === null ? (job.params.cost as { details?: string } | undefined)?.details : undefined;
    const need = {
      backendId: job.backend_id ?? job.params.routing?.connection_id ?? null,
      provider: job.params.routing?.provider ?? "",
      graph: job.params.promptGraph,
    };
    batch.push({
      projectId: job.project_id,
      provider: job.params.routing?.provider ?? "",
      estimate,
      reason,
      need,
      insert: () => {
        insertJob(job, db, { ...options, id, notify: false });
      },
    });
    return id;
  }
  return db.transaction(() => {
    const estimate = jobEstimate(job.type, job.params, db);
    checkBudget(db, job.project_id, estimate ?? 0);
    job.params.cost = {
      ...job.params.cost,
      estimated_usd: estimate,
      ...(measuredOn(job.params.routing?.provider)
        ? { details: estimateFromHistory(db, job.params.routing.provider, job.type, job.params).reason, basis: "estimated" }
        : {}),
    };
    return insertJob(job, db, options);
  })();
};

/** Build all variants before committing any job or notifying the worker. */
export function queueBatch(db: Database.Database, notify: boolean, build: () => string[]): string[] {
  if (intakeBatch.getStore()) return build();
  const staged: StagedJob[] = [];
  const ids = intakeBatch.run(staged, build);
  db.transaction(() => {
    checkStagedBudgets(db, staged);
    for (const job of staged) job.insert();
  })();
  if (notify) {
    const worker = getQueueWorker();
    for (const id of ids) worker.notify({ jobId: id, status: "queued", progress: 0 });
    void worker.tick().catch((error) => console.error("Queue tick error:", error));
  }
  return ids;
}

export function clampCount(count: number | undefined): number {
  return Math.max(1, Math.min(4, Math.trunc(count ?? 1)));
}
