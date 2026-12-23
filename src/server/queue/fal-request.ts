import type Database from "better-sqlite3";
import { logWarn } from "../logs";
import { cancelFalJob } from "../fal/client";
import { falEndpointOf } from "./dispatch-rules";
import type { WorkerContext } from "./job-context";
import type { QueueJob } from "./job-types";

/**
 * Record the request FAL accepted. A job canceled while it was still being
 * submitted had no id to cancel then, so its cancel is sent here, the moment
 * there is one; a cancel that fails leaves the id for recovery to send again.
 */
export function recordFalRequest(worker: WorkerContext, db: Database.Database, job: QueueJob, requestId: string, falKey: string): void {
  db.prepare("UPDATE jobs SET remote_id = ? WHERE id = ?").run(requestId, job.id);
  if (worker.isLive(db, job)) return;
  let endpoint: string;
  try {
    endpoint = falEndpointOf(job.type, JSON.parse(job.params_json || "{}"));
  } catch {
    return;
  }
  worker.track(
    cancelFalJob(endpoint, requestId, falKey)
      .then(() => {
        db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ? AND status = 'canceled'").run(job.id);
      })
      .catch((error) => logWarn("fal", `Could not cancel FAL request ${requestId}; recovery sends it again`, error?.message)),
  );
}
