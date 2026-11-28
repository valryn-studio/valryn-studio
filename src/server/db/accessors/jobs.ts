import Database from "better-sqlite3";
import { getDb } from "../connection";

/** A job the queue still owes work on. 'running' is one of these, not a third state. */
/**
 * How much work is outstanding, as the queue counts it.
 *
 * The header pill used to count *shots* in a queued or running status. Image
 * work has no shot, so three stills could be rendering while the pill read (0).
 * The queue's own rows are the only honest answer, and they are counted rather
 * than filtered out of a listing — the job list is capped at 50 for display,
 * and a long history would push the live ones off the end of it.
 */
export function countPendingJobs(projectId?: string | null, db?: Database.Database): number {
  const targetDb = db || getDb();
  const row = projectId
    ? targetDb
        .prepare("SELECT COUNT(*) as n FROM jobs WHERE project_id = ? AND status IN ('queued','running')")
        .get(projectId)
    : targetDb.prepare("SELECT COUNT(*) as n FROM jobs WHERE status IN ('queued','running')").get();

  return (row as { n: number }).n;
}

