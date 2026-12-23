import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { getDb } from "../connection";
import { redactSecrets } from "../../providers/redact";

/*
  The weight install queue, for a local ComfyUI whose models folder Valryn
  knows.

  Separate from `jobs` on purpose. A job belongs to a project and runs on the
  render queue; an install belongs to a connection, has no project, and must
  not put a render behind 37 GB of downloading. The rows persist so a part file
  can be resumed after a restart instead of fetched again.
*/

export type DownloadStatus = "queued" | "running" | "done" | "failed" | "canceled";

export interface ModelDownload {
  id: string;
  model_id: string;
  /** Null for a host pack's entry, which installs on this machine for Valryn itself. */
  backend_id: string | null;
  pack: string;
  status: DownloadStatus;
  bytes_done: number;
  bytes_total: number;
  /** 1 verified, 0 failed verification, null not verified yet. */
  sha256_ok: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
}

const COLS = "id, model_id, backend_id, pack, status, bytes_done, bytes_total, sha256_ok, created_at, started_at, finished_at, error";

/**
 * Queue one weight, or report that it is already queued or running.
 *
 * The caller gets `queued: false` rather than an exception for an entry that is
 * already live, because asking twice is an ordinary thing to happen — two
 * clicks, or the agent after the app — and the honest answer is "that one is
 * already on its way", not a failure. The partial unique index in schema.sql is
 * what makes that true under a race rather than only when checked first.
 */
export function queueDownload(
  entry: { model_id: string; backend_id: string | null; pack: string; bytes_total: number },
  db?: Database.Database,
): { queued: boolean; id: string } {
  const targetDb = db || getDb();
  const live = targetDb
    .prepare("SELECT id FROM model_downloads WHERE backend_id IS ? AND model_id = ? AND status IN ('queued','running')")
    .get(entry.backend_id, entry.model_id) as { id: string } | undefined;
  if (live) return { queued: false, id: live.id };

  const id = randomUUID();
  try {
    targetDb
      .prepare(
        `INSERT INTO model_downloads (id, model_id, backend_id, pack, bytes_total, created_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))`,
      )
      .run(id, entry.model_id, entry.backend_id, entry.pack, entry.bytes_total);
    return { queued: true, id };
  } catch (error) {
    // Lost the race against another caller; the index refused the second row.
    if (/UNIQUE/i.test((error as Error).message)) {
      const existing = targetDb
        .prepare("SELECT id FROM model_downloads WHERE backend_id IS ? AND model_id = ? AND status IN ('queued','running')")
        .get(entry.backend_id, entry.model_id) as { id: string } | undefined;
      if (existing) return { queued: false, id: existing.id };
    }
    throw error;
  }
}

export function listDownloads(backendId?: string | null, db?: Database.Database): ModelDownload[] {
  const targetDb = db || getDb();
  return (
    backendId !== undefined
      ? targetDb.prepare(`SELECT ${COLS} FROM model_downloads WHERE backend_id IS ? ORDER BY rowid ASC`).all(backendId)
      : targetDb.prepare(`SELECT ${COLS} FROM model_downloads ORDER BY rowid ASC`).all()
  ) as ModelDownload[];
}

/**
 * The next install this machine has to perform, oldest first.
 *
 * A local connection's, or a host entry's (no connection). A Modal row is staged by Modal itself, so there
 * is nothing here to run for it — and without this filter the local worker
 * would pick one up and try to fetch 20 GB into a folder that connection does
 * not have.
 */
export function nextQueuedDownload(db?: Database.Database): ModelDownload | null {
  const targetDb = db || getDb();
  return (
    (targetDb
      .prepare(
        `SELECT d.id, d.model_id, d.backend_id, d.pack, d.status, d.bytes_done, d.bytes_total,
                d.sha256_ok, d.created_at, d.started_at, d.finished_at, d.error
           FROM model_downloads d LEFT JOIN backends b ON b.id = d.backend_id
          WHERE d.status = 'queued' AND (b.kind = 'local' OR d.backend_id IS NULL)
          ORDER BY d.rowid ASC LIMIT 1`,
      )
      .get() as ModelDownload) || null
  );
}

/**
 * Settle a remote connection's rows against what is actually on it.
 *
 * Staging on Modal runs on Modal, so nothing here watches it; what this
 * machine can do is compare the rows it recorded against the weights the
 * Volume reports and close the ones that have landed. Called on every read of
 * the pack list, which is also what measures presence, so a row cannot say
 * "installing" about a weight the same response shows as present.
 *
 * `presentIds` must come from a real measurement. Passing an empty set because
 * a probe failed would mark everything still running, which is the honest
 * outcome — but passing one because nothing was measured would be a lie, so
 * the caller only calls this when it has measured.
 */
export function reconcileRemoteDownloads(backendId: string, presentIds: ReadonlySet<string>, db?: Database.Database): number {
  const targetDb = db || getDb();
  const live = targetDb
    .prepare("SELECT id, model_id FROM model_downloads WHERE backend_id = ? AND status IN ('queued','running')")
    .all(backendId) as Array<{ id: string; model_id: string }>;
  const landed = live.filter((row) => presentIds.has(row.model_id));
  const finish = targetDb.prepare(
    `UPDATE model_downloads
        SET status = 'done', finished_at = datetime('now'), bytes_done = bytes_total
      WHERE id = ?`,
  );
  /*
    A row still missing after the staging's own timeout never lands: the Modal
    function was stopped, failed or never ran. Without an end it read as
    installing for ever and kept the Models table polling.
  */
  const expire = targetDb.prepare(
    `UPDATE model_downloads
        SET status = 'failed', finished_at = datetime('now'),
            error = 'The Modal staging ended without this weight on the Volume. Install it again; its logs are in the Modal dashboard.'
      WHERE backend_id = ? AND status IN ('queued','running')
        AND datetime(COALESCE(started_at, created_at)) <= datetime('now', ?)`,
  );
  return targetDb.transaction(() => {
    for (const row of landed) finish.run(row.id);
    return landed.length + expire.run(backendId, `-${REMOTE_STAGING_TIMEOUT_S} seconds`).changes;
  })();
}

/**
 * How long a Modal staging may run: `download_models`' timeout in
 * modal/modal_app.py, plus a margin for the Volume commit and verification.
 */
export const REMOTE_STAGING_TIMEOUT_S = 6 * 60 * 60 + 15 * 60;

export function countActiveDownloads(backendId?: string | null, db?: Database.Database): number {
  const targetDb = db || getDb();
  const row =
    backendId !== undefined
      ? targetDb
          .prepare("SELECT COUNT(*) AS n FROM model_downloads WHERE backend_id IS ? AND status IN ('queued','running')")
          .get(backendId)
      : targetDb.prepare("SELECT COUNT(*) AS n FROM model_downloads WHERE status IN ('queued','running')").get();
  return (row as { n: number }).n;
}

export function markDownloadRunning(id: string, db?: Database.Database): void {
  const targetDb = db || getDb();
  targetDb.prepare("UPDATE model_downloads SET status = 'running', started_at = datetime('now'), error = NULL WHERE id = ?").run(id);
}

/** Record progress. Deliberately not a status change: a paused transfer is still running. */
export function recordDownloadProgress(id: string, bytesDone: number, db?: Database.Database): void {
  const targetDb = db || getDb();
  targetDb.prepare("UPDATE model_downloads SET bytes_done = ? WHERE id = ? AND status = 'running'").run(bytesDone, id);
}

/**
 * Finish an install.
 *
 * `sha256_ok` stays null for a folder entry, which has no single hash to check,
 * so a caller can tell "verified" from "nothing to verify" rather than reading
 * an absent check as a failed one.
 */
export function finishDownload(
  id: string,
  outcome: {
    status: Extract<DownloadStatus, "done" | "failed" | "canceled">;
    error?: string | null;
    sha256_ok?: boolean | null;
    bytes_done?: number;
  },
  db?: Database.Database,
): void {
  const targetDb = db || getDb();
  targetDb
    .prepare(
      `UPDATE model_downloads
         SET status = ?, finished_at = datetime('now'), error = ?,
             sha256_ok = COALESCE(?, sha256_ok),
             bytes_done = COALESCE(?, bytes_done)
       WHERE id = ?`,
    )
    .run(
      outcome.status,
      // A CLI's or host's own words, which may echo a credential.
      outcome.error ? redactSecrets(outcome.error) : null,
      outcome.sha256_ok === undefined || outcome.sha256_ok === null ? null : outcome.sha256_ok ? 1 : 0,
      outcome.bytes_done ?? null,
      id,
    );
}

/**
 * Cancel what has not finished.
 *
 * A running row is marked canceled here and the worker stops it; the part file
 * is left on disk on purpose, so resuming later costs the remainder rather than
 * the whole weight. Nothing already `done` is touched — this cancels a
 * download, it does not delete a weight.
 */
export function cancelDownloads(filter: { backend_id: string | null; id?: string; pack?: string }, db?: Database.Database): number {
  const targetDb = db || getDb();
  const clauses = ["backend_id IS ?", "status IN ('queued','running')"];
  const params: unknown[] = [filter.backend_id];
  if (filter.id) {
    clauses.push("id = ?");
    params.push(filter.id);
  }
  if (filter.pack) {
    clauses.push("pack = ?");
    params.push(filter.pack);
  }
  const result = targetDb
    .prepare(`UPDATE model_downloads SET status = 'canceled', finished_at = datetime('now') WHERE ${clauses.join(" AND ")}`)
    .run(...params);
  return result.changes;
}

/**
 * Reset a local connection's rows, and host rows, left `running` by a process that went away.
 *
 * Called only by the installer lease holder as it takes the lease, when none
 * of them can be running. A row that says running with nothing running is
 * never picked up again and blocks a fresh request for the same weight through
 * the unique index. Requeued rather than failed, because the part file on disk
 * is still a valid prefix to resume from. A Modal row is staged by Modal and
 * never reset here: nothing on this machine runs it.
 */
export function requeueInterruptedDownloads(db?: Database.Database): number {
  const targetDb = db || getDb();
  return targetDb
    .prepare(
      `UPDATE model_downloads SET status = 'queued', started_at = NULL
      WHERE status = 'running' AND (backend_id IS NULL OR backend_id IN (SELECT id FROM backends WHERE kind = 'local'))`,
    )
    .run().changes;
}
