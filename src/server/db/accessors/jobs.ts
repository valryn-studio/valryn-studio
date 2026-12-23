import Database from "better-sqlite3";
import { getDb } from "../connection";

/**
 * How much work is outstanding, as the queue counts it.
 *
 * Jobs, not shots: image work has no shot. Counted rather than filtered out of
 * a listing, since the job list is capped at 50 and a long history would push
 * the live ones off its end.
 */
export function countPendingJobs(projectId?: string | null, db?: Database.Database): number {
  const targetDb = db || getDb();
  const row = projectId
    ? targetDb.prepare("SELECT COUNT(*) as n FROM jobs WHERE project_id = ? AND status IN ('queued','running')").get(projectId)
    : targetDb.prepare("SELECT COUNT(*) as n FROM jobs WHERE status IN ('queued','running')").get();

  return (row as { n: number }).n;
}
