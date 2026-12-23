import { AsyncLocalStorage } from "node:async_hooks";
import { opError, refused } from "../errors";
import type Database from "better-sqlite3";
import type { WeightNeed } from "../models/required";
import { getSetting, setSetting } from "../db/accessors/settings";
import { estimateFromHistory, measuredOn } from "../cost";
import { estimateFalImageCost, estimateFalVideoCost, resolveFalImageResolution, resolveFalVideoResolution } from "../../providers/fal-cost";

/*
  Each project's budget: a cap on the known spend of that project's work since
  the budget was set or last reset, shown and changed in Settings. Every intake
  path, from the app or the film agent, reserves against the budget of the
  project it queues for. There is no app-wide budget. Unknown amounts (Modal
  before calibration, a job whose timing is incomplete) are reported but never
  block: the per-call `allow_unknown_cost`, which the app sends with a click, is
  the consent for them.
*/

/** The cap a newly registered project starts with; the user changes or removes it in Settings. */
export const DEFAULT_PROJECT_BUDGET_USD = 50;

const KEY_PREFIX = "project_budget:";
const keyOf = (projectId: string) => `${KEY_PREFIX}${projectId}`;

/**
 * A job built but not yet inserted, for the project it queues for; `reason`
 * says why an unknown estimate is unknown, and `need` names the connection and
 * graph its weights are checked against (`models/required.ts`) before anything
 * is inserted.
 */
export type StagedJob = {
  projectId: string;
  provider: string;
  estimate: number | null;
  reason?: string;
  need?: WeightNeed;
  insert: () => void;
};
export const intakeBatch = new AsyncLocalStorage<StagedJob[]>();

/** `carried_*` is spend whose job and event rows were deleted (Clear history) since the budget started. */
interface Budget {
  max_usd: number;
  started_at: string;
  carried_usd: number;
  carried_unknown: number;
}

export function jobEstimate(type: string, params: any, db?: Database.Database): number | null {
  if (params.cost?.estimated_usd !== undefined) return params.cost.estimated_usd;
  const provider = params.routing?.provider;
  if (provider === "local") return 0;
  if (measuredOn(provider) && db) return estimateFromHistory(db, provider, type, params).totalUsd;
  if (provider !== "fal") return null; // No calibrated GPU-time profile exists for these models yet.
  if (type === "image_generate")
    return estimateFalImageCost({
      resolution: params.resolution ?? resolveFalImageResolution(params.quality),
      quality: params.fal_quality ?? "low",
      aspectRatio: params.aspect_ratio,
      referenceCount: params.reference_images?.length ?? 0,
    }).totalUsd;
  if (type === "video_generate")
    return estimateFalVideoCost({
      modelId: params.routing.model_id,
      durationS: params.duration_s,
      resolution: params.resolution ?? resolveFalVideoResolution(params.quality),
      referenceCount: params.reference_images?.length ?? 0,
    }).totalUsd;
  return null;
}

function readBudget(db: Database.Database, projectId: string): Budget | null {
  const raw = getSetting(keyOf(projectId), db);
  if (!raw) return null;
  const budget = JSON.parse(raw) as Partial<Budget>;
  return {
    max_usd: budget.max_usd!,
    started_at: budget.started_at!,
    carried_usd: budget.carried_usd ?? 0,
    carried_unknown: budget.carried_unknown ?? 0,
  };
}

interface BudgetRow {
  id: string;
  type: string;
  status: string;
  started_at: string | null;
  cost_usd: number | null;
  provider: string | null;
  estimate: number | null;
  event_usd: number | null;
}

/** A project's cap, what its work spent since the budget started, and what its queued work is estimated at. */
export function getBudget(db: Database.Database, projectId: string) {
  const budget = readBudget(db, projectId);
  if (!budget)
    return {
      budget_usd: null,
      spent_usd: 0,
      committed_usd: 0,
      known_spent_usd: 0,
      known_committed_usd: 0,
      unknown_jobs: 0,
      started_at: null,
    };
  // json_extract keeps the graphs in params_json out of JavaScript. Queued and running work counts whenever it was queued.
  const rows = db
    .prepare(
      `SELECT j.id, j.type, j.status, j.started_at, j.cost_usd,
      json_extract(j.params_json, '$.routing.provider') AS provider,
      json_extract(j.params_json, '$.cost.estimated_usd') AS estimate,
      (SELECT json_extract(e.cost_json, '$.usd') FROM activity_events e
        WHERE e.job_id = j.id AND e.cost_json IS NOT NULL ORDER BY e.id DESC LIMIT 1) AS event_usd
    FROM jobs j WHERE j.project_id = ? AND (j.created_at >= ? OR j.status IN ('queued', 'running'))`,
    )
    .all(projectId, budget.started_at) as BudgetRow[];
  let knownSpent = budget.carried_usd,
    knownCommitted = 0,
    unknownSpent = budget.carried_unknown,
    unknownCommitted = 0;
  for (const row of rows) {
    if (["queued", "running"].includes(row.status)) {
      if (row.estimate === null) unknownCommitted++;
      else knownCommitted += row.estimate;
    } else {
      // Canceling a job before dispatch has no spend.
      const cost = row.provider === "local" || (row.status === "canceled" && !row.started_at) ? 0 : (row.cost_usd ?? row.event_usd);
      if (cost === null) unknownSpent++;
      else knownSpent += cost;
    }
  }
  // Modal boot and idle time recorded for this project but for no job is still its spend.
  for (const event of db
    .prepare(
      `SELECT json_extract(cost_json, '$.usd') AS usd FROM activity_events
      WHERE job_id IS NULL AND cost_json IS NOT NULL AND project_id = ? AND at >= ?`,
    )
    .all(projectId, budget.started_at) as Array<{ usd: number | null }>) {
    if (event.usd === null) unknownSpent++;
    else knownSpent += event.usd;
  }
  return {
    budget_usd: budget.max_usd,
    spent_usd: unknownSpent ? null : knownSpent,
    committed_usd: unknownCommitted ? null : knownCommitted,
    known_spent_usd: knownSpent,
    known_committed_usd: knownCommitted,
    unknown_jobs: unknownSpent + unknownCommitted,
    started_at: budget.started_at,
  };
}

/** Forget a project's budget: no cap, nothing counted. */
export function dropBudget(db: Database.Database, projectId: string) {
  db.prepare("DELETE FROM settings WHERE key = ?").run(keyOf(projectId));
}

/**
 * Set a project's cap, or remove it with null. Changing the cap keeps what was
 * spent since the budget started; `restart` (Reset in Settings) counts from now.
 * Queued work always counts.
 */
export function setBudget(db: Database.Database, projectId: string, maxUsd: number | null, options: { restart?: boolean } = {}) {
  if (maxUsd !== null && (!Number.isFinite(maxUsd) || maxUsd < 0)) throw refused("Budget must be nonnegative.");
  if (maxUsd === null) {
    dropBudget(db, projectId);
    return getBudget(db, projectId);
  }
  const current = readBudget(db, projectId);
  const kept = current && !options.restart ? current : { started_at: new Date().toISOString(), carried_usd: 0, carried_unknown: 0 };
  setSetting(keyOf(projectId), JSON.stringify({ ...kept, max_usd: maxUsd }), db);
  return getBudget(db, projectId);
}

function budgetedProjects(db: Database.Database): string[] {
  return (db.prepare("SELECT key FROM settings WHERE key LIKE ?").all(`${KEY_PREFIX}%`) as { key: string }[]).map((row) =>
    row.key.slice(KEY_PREFIX.length),
  );
}

/**
 * Delete job or cost rows without a budget forgetting what they spent. A
 * budget counts rows, so `remove` runs in a transaction between two readings
 * of every budget and the spend it took away is carried in each.
 */
export function keepBudgetSpend<T>(db: Database.Database, remove: () => T): T {
  return db.transaction(() => {
    const before = budgetedProjects(db).map((projectId) => ({
      projectId,
      budget: readBudget(db, projectId)!,
      reading: getBudget(db, projectId),
    }));
    const result = remove();
    for (const { projectId, budget, reading } of before) {
      const after = getBudget(db, projectId);
      setSetting(
        keyOf(projectId),
        JSON.stringify({
          ...budget,
          carried_usd: budget.carried_usd + reading.known_spent_usd - after.known_spent_usd,
          carried_unknown: budget.carried_unknown + reading.unknown_jobs - after.unknown_jobs,
        }),
        db,
      );
    }
    return result;
  })();
}

/**
 * Refuse work whose known estimate would take the project's known spend past
 * its cap. Work that adds no known cost (free Local work, or work of unknown
 * cost, which allow_unknown_cost guards) is never refused, even once spend is
 * already past the cap.
 */
export function checkBudget(db: Database.Database, projectId: string, knownEstimate: number) {
  if (!(knownEstimate > 0)) return;
  const budget = getBudget(db, projectId);
  if (budget.budget_usd === null) return;
  const total = knownEstimate + budget.known_spent_usd + budget.known_committed_usd;
  if (total > budget.budget_usd + 1e-9) {
    throw opError(
      402,
      `This project's budget of $${budget.budget_usd.toFixed(2)} would be exceeded: spent since ${budget.started_at!.slice(0, 10)}, queued and this work come to $${total.toFixed(2)}. Nothing was queued. Raise or reset the budget in Settings.`,
    );
  }
}

/** checkBudget for staged jobs, each against its own project's budget. */
export function checkStagedBudgets(db: Database.Database, staged: StagedJob[]) {
  const totals = new Map<string, number>();
  for (const job of staged) totals.set(job.projectId, (totals.get(job.projectId) ?? 0) + (job.estimate ?? 0));
  for (const [projectId, total] of totals) checkBudget(db, projectId, total);
}
