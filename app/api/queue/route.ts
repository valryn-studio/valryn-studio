import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { countPendingJobs } from "@/src/server/db/accessors/jobs";
import { getQueueWorker } from "@/src/server/queue/worker";
import { logError } from "@/src/server/logs";
import { redactProviderMessage } from "@/src/server/providers/redact";
import { keepBudgetSpend } from "@/src/server/queue/budget";
import { deriveJobOperationalState } from "@/src/server/providers/routing";

/** Finished jobs the Jobs table opens with; older ones load when it is paged or filtered to them. */
const RECENT_JOBS = 500;
/** Jobs one `ids` read answers, SQLite's variables allowing many more. */
const MAX_IDS = 200;

const JOB_COLUMNS = `id, project_id, backend_id, type, status, params_json,
   remote_id, progress, error, created_at, started_at, finished_at, exec_ms`;

/*
  The whole history's params cut down to what the Jobs table and a job's place
  read. It lists every job there is, and the full params (prompts, snapshots,
  graphs) of a year's jobs are tens of megabytes to send and parse.
*/
const HISTORY_COLUMNS = `id, project_id, backend_id, type, status,
   CASE WHEN json_valid(params_json) THEN json_object(
     'routing', json_object('provider', json_extract(params_json, '$.routing.provider')),
     'folder', json_extract(params_json, '$.folder'),
     'width', COALESCE(json_extract(params_json, '$.width'), json_extract(params_json, '$.snapshot.output.width')),
     'height', COALESCE(json_extract(params_json, '$.height'), json_extract(params_json, '$.snapshot.output.height')),
     'duration_s', COALESCE(json_extract(params_json, '$.duration_s'), json_extract(params_json, '$.snapshot.output.duration_s'))
   ) ELSE '{}' END AS params_json,
   remote_id, progress, error, created_at, started_at, finished_at, exec_ms`;

/**
 * A job as the listings send it: its params without the ComfyUI graph. No
 * screen reads the graph, and the Jobs table lists every job there is.
 */
function withoutGraph<T extends { params_json?: string }>(job: T): T {
  try {
    const { promptGraph, ...params } = JSON.parse(job.params_json || "{}");
    return promptGraph === undefined ? job : { ...job, params_json: JSON.stringify(params) };
  } catch {
    return job;
  }
}

const IN_ORDER = `ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at DESC`;

/**
 * What the Jobs table opens with: everything waiting or running, the newest
 * finished jobs, and older ones whose cost was recorded since. `since` is the
 * time the listing is complete from, or null when it is the whole history.
 */
function recentHistory(db: ReturnType<typeof getDb>, projectId: string | null) {
  const scope = projectId ? "project_id = ? AND " : "";
  const args = projectId ? [projectId] : [];
  const oldest = db
    .prepare(
      `SELECT created_at FROM jobs WHERE ${scope}status NOT IN ('running', 'queued') ORDER BY created_at DESC LIMIT 1 OFFSET ${RECENT_JOBS}`,
    )
    .get(...args) as { created_at: string } | undefined;
  const since = oldest?.created_at ?? null;
  const jobs = db
    .prepare(
      `SELECT ${HISTORY_COLUMNS} FROM jobs WHERE ${scope}(status IN ('running', 'queued') OR created_at >= ?
         OR id IN (SELECT job_id FROM activity_events WHERE cost_json IS NOT NULL AND at >= ?)) ${IN_ORDER}`,
    )
    .all(...args, since ?? "", since ?? "");
  return { jobs, since };
}

/** The named jobs as the Jobs table lists them; one that is gone, or another project's, is left out. */
function historyOf(db: ReturnType<typeof getDb>, projectId: string | null, ids: string | null) {
  const wanted = (ids ?? "").split(",").filter(Boolean).slice(0, MAX_IDS);
  const jobs = db
    .prepare(
      `SELECT ${HISTORY_COLUMNS} FROM jobs WHERE id IN (${wanted.map(() => "?").join(",")})${projectId ? " AND project_id = ?" : ""} ${IN_ORDER}`,
    )
    .all(...wanted, ...(projectId ? [projectId] : []));
  return { jobs };
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const projectId = searchParams.get("projectId");
    const history = searchParams.get("history");
    const fullHistory = history === "all";

    const db = getDb();
    if (history === "recent" || history === "ids") {
      return NextResponse.json(history === "recent" ? recentHistory(db, projectId) : historyOf(db, projectId, searchParams.get("ids")));
    }
    const activeQuery =
      projectId && fullHistory
        ? `SELECT ${HISTORY_COLUMNS} FROM jobs WHERE project_id = ?
         ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at DESC`
        : fullHistory
          ? `SELECT ${HISTORY_COLUMNS} FROM jobs
         ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at DESC`
          : projectId
            ? `SELECT ${JOB_COLUMNS} FROM (
           SELECT ${JOB_COLUMNS} FROM jobs WHERE project_id = ? AND status IN ('running', 'queued')
           UNION ALL
           SELECT ${JOB_COLUMNS} FROM (
             SELECT ${JOB_COLUMNS} FROM jobs WHERE project_id = ? AND status NOT IN ('running', 'queued')
             ORDER BY created_at DESC LIMIT 50
           )
         ) ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at DESC`
            : `SELECT ${JOB_COLUMNS} FROM (
           SELECT ${JOB_COLUMNS} FROM jobs WHERE status IN ('running', 'queued')
           UNION ALL
           SELECT ${JOB_COLUMNS} FROM (
             SELECT ${JOB_COLUMNS} FROM jobs WHERE status NOT IN ('running', 'queued')
             ORDER BY created_at DESC LIMIT 50
           )
         ) ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at DESC`;

    const jobs = projectId
      ? db.prepare(activeQuery).all(...(fullHistory ? [projectId] : [projectId, projectId]))
      : db.prepare(activeQuery).all();

    const enrichedJobs = (jobs as any[]).map((j) => ({
      ...withoutGraph(j),
      // Only waiting work can be paused; a finished job's connection no longer matters.
      operational_state: j.status === "queued" || j.status === "running" ? deriveJobOperationalState(j, db) : null,
    }));

    return NextResponse.json({
      jobs: enrichedJobs,
      // Counted, not derived from the capped listing above — and counted over
      // jobs rather than shots, because image work has no shot.
      pending: countPendingJobs(projectId, db),
      backend: getQueueWorker().getBackendState(),
    });
  } catch (error: any) {
    // Route failures belong in the log, with their cause.
    logError("queue", error?.message || "Queue request failed", error?.stack?.split("\n")[0]);
    const status = Number(error?.statusCode || error?.status);
    return NextResponse.json(
      { error: redactProviderMessage(error?.message) || "Queue request failed" },
      { status: status >= 400 && status < 500 ? status : 500 },
    );
  }
}

/*
  The app-wide queue across every project, for the Logs drawer: the listing
  with each job's operational state, Cancel all, and Clear history. No op
  covers these, since ops act on one project or the studio's settings.
  Queuing work and canceling one job are ops (`src/server/ops`), reached
  through /api/ops by the app and the film agent alike.
*/

export async function DELETE(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    if (searchParams.get("history") === "1") {
      /*
        Finished jobs and their cost records only; queued and running work, media and sidecars are untouched.
        A canceled job still holding its remote id has a provider cancel pending, which recovery can send
        only while the row exists, so it stays. Each project's budget keeps what the cleared rows spent.
      */
      const projectId = searchParams.get("projectId");
      const db = getDb();
      const scope = projectId ? " AND project_id = ?" : "";
      const args = projectId ? [projectId] : [];
      const kept = `SELECT id FROM jobs WHERE status IN ('queued', 'running') OR (status = 'canceled' AND remote_id IS NOT NULL)`;
      const cleared = keepBudgetSpend(db, () => {
        db.prepare(
          `DELETE FROM activity_events WHERE cost_json IS NOT NULL${scope}
          AND (job_id IS NULL OR job_id NOT IN (${kept}))`,
        ).run(...args);
        return db
          .prepare(
            `DELETE FROM jobs WHERE status IN ('done', 'failed', 'canceled')
          AND NOT (status = 'canceled' AND remote_id IS NOT NULL)${scope}`,
          )
          .run(...args).changes;
      });
      return NextResponse.json({ success: true, cleared });
    }
    if (searchParams.get("all") === "1") {
      // One project's jobs are the cancel_jobs op's (all: true); this cancels across every project.
      if (searchParams.get("projectId")) {
        return NextResponse.json({ error: "Cancel one project's jobs with its cancel_jobs op (all: true)." }, { status: 400 });
      }
      const canceled = await getQueueWorker().cancelAll();
      return NextResponse.json({ success: true, canceled });
    }
    // One job is canceled with the cancel_jobs op; this route clears history and cancels the whole queue.
    return NextResponse.json({ error: "Use history=1 or all=1. Cancel one job with the cancel_jobs op." }, { status: 400 });
  } catch (error: any) {
    // Route failures belong in the log, with their cause.
    logError("queue", error?.message || "Queue request failed", error?.stack?.split("\n")[0]);
    return NextResponse.json({ error: redactProviderMessage(error?.message) || "Queue request failed" }, { status: 500 });
  }
}
