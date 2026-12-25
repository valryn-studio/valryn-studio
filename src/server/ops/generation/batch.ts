import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { MusicEngine, SpeechEngine } from "../../../providers/fixtures";
import { getDb } from "../../db/connection";
import { opError, refused } from "../../errors";
import { assertWeightsPresent } from "../../models/required";
import { checkBalances, type ProviderBalance } from "../../providers/balance";
import { generationCall } from "../../providers/call";
import { listProviders, type ProviderKind } from "../../providers/connections";
import { redactProviderMessage } from "../../providers/redact";
import { getRememberedProvider } from "../../providers/routing";
import { checkBudget, checkStagedBudgets, intakeBatch, type StagedJob } from "../../queue/budget";
import { getQueueWorker } from "../../queue/worker";
import type { FolderContext } from "./context";

/*
  How every paid generation op runs. Each call first plans every item (queue,
  skip, wait, or refuse), prices the planned items, checks the caller's spend
  limit, and only then enqueues, through intake.ts, into the one queue the
  worker runs.

  Skips are the default: an item with output or queued work is reported and
  left alone. `rerender: true` is the caller's intent to make another where
  output exists, and `queue_behind: true` to queue another where work is still
  queued: the agent's second, separate call after asking, or a click in the
  app. A retried call never pays twice for work already on its way.
*/

/*
  The paid generation ops (`./index.ts`). Each call first plans every item (queue, skip, wait,
  or refuse), prices the planned items, checks the caller's spend limit, and
  only then enqueues — through intake.ts, into the one queue the worker runs.

  Skips are the default: an item with output or queued work is reported and
  left alone. `rerender: true` is the caller's intent to make another where
  output exists, and `queue_behind: true` to queue another where work is still
  queued: the agent's second, separate call after asking, or a click in the
  app. A retried call never pays twice for work already on its way.
*/

export const RERENDER_HINT =
  "To render again, call once more with rerender: true when another version is wanted (the user asked, or your review failed this one within the brief and budget).";

/** A target named again in one call is not bought again; several of one are asked for with count. */
export const NAMED_TWICE = "Named more than once in this call.";

export const QUEUE_BEHIND_HINT =
  "Wait for it with wait_for_jobs. To queue another behind it, call once more with queue_behind: true when another version is wanted.";

export type ItemStatus = "queued" | "skipped" | "waiting" | "failed";

export interface GenerationItemResult {
  target: string;
  status: ItemStatus;
  reason?: string;
  /** For an agent: what would change the outcome. */
  hint?: string;
  job_ids?: string[];
  prompt?: string;
  estimate_usd?: number | null;
  /** Why estimate_usd is null, when the estimator says. */
  cost_reason?: string;
  notes?: string[];
}

export interface GenerationBatchResult {
  provider: string;
  /** Names every job this call queued, for wait_for_jobs; absent when it queued none. */
  batch_id?: string;
  /** Sum of the queued items' estimates; null when any queued item has no price. */
  estimate_usd: number | null;
  /** What the providers this work runs on say is left, where they say (RunningHub; FAL with an admin key). */
  balances?: ProviderBalance[];
  /** How many items each status holds; failed > 0 alongside queued items is a partial result. */
  queued: number;
  skipped: number;
  waiting: number;
  failed: number;
  items: GenerationItemResult[];
  /** generate_speech: the engine every line of this call speaks with; generate_music: the music engine (lyria on FAL). */
  engine?: SpeechEngine | MusicEngine | "lyria";
}

export interface SpendOptions {
  /** Render this call on this provider in place of the selected one. */
  provider?: ProviderKind;
  max_usd?: number;
  allow_unknown_cost?: boolean;
  rerender?: boolean;
  queue_behind?: boolean;
  seed?: number;
  quality?: "draft" | "final";
}

export function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}

function checkSpend(items: GenerationItemResult[], options: SpendOptions): void {
  const queued = items.filter((item) => item.status === "queued");
  const unknown = queued.filter((item) => item.estimate_usd === null || item.estimate_usd === undefined);
  const knownTotal = round(queued.reduce((sum, item) => sum + (item.estimate_usd ?? 0), 0));
  if (unknown.length && !options.allow_unknown_cost) {
    const reasons = [...new Set(unknown.map((item) => item.cost_reason).filter(Boolean))];
    throw refused(
      `The cost of ${unknown.map((item) => item.target).join(", ")} is unknown before it runs${reasons.length ? `: ${reasons.join(" ")}` : "."} Nothing was queued. Ask the user, then pass allow_unknown_cost: true.`,
    );
  }
  if (options.max_usd !== undefined && knownTotal > options.max_usd) {
    throw refused(`Estimated cost $${knownTotal.toFixed(4)} exceeds max_usd $${options.max_usd.toFixed(4)}. Nothing was queued.`);
  }
}

export function fail(target: string, error: unknown): GenerationItemResult {
  const waiting = (error as { waiting?: boolean })?.waiting === true || (error as { status?: number })?.status === 409;
  return {
    target,
    status: waiting ? "waiting" : "failed",
    reason: redactProviderMessage((error as Error)?.message) || "Could not queue.",
  };
}

export async function run(
  ctx: FolderContext,
  options: SpendOptions,
  plan: GenerationItemResult[],
  enqueue: Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string; notes?: string[] }>>,
): Promise<GenerationBatchResult> {
  const provider = getRememberedProvider(ctx.db).provider;
  checkBudget(
    ctx.db,
    ctx.projectId,
    plan.filter((item) => item.status === "queued").reduce((sum, item) => sum + (item.estimate_usd ?? 0), 0),
  );
  const staged: StagedJob[] = [];
  await intakeBatch.run(staged, async () => {
    for (const item of plan) {
      const start = enqueue.get(item);
      if (item.status !== "queued" || !start) continue;
      const before = staged.length;
      try {
        const queued = await start();
        item.job_ids = queued.job_ids;
        const built = staged.slice(before);
        item.estimate_usd = built.some((job) => job.estimate === null) ? null : round(built.reduce((sum, job) => sum + job.estimate!, 0));
        const reason = built.find((job) => job.estimate === null)?.reason;
        if (reason) item.cost_reason = reason;
        if (queued.prompt !== undefined) item.prompt = queued.prompt;
        if (queued.notes?.length) item.notes = queued.notes;
      } catch (error) {
        staged.splice(before);
        Object.assign(item, fail(item.target, error), { estimate_usd: undefined, job_ids: undefined });
      }
    }
  });
  // A connection measured to lack a weight these jobs name refuses the whole call: nothing is queued.
  await assertWeightsPresent(
    staged.flatMap((job) => (job.need ? [job.need] : [])),
    ctx.db,
  );
  // A call that queued nothing because every item was refused is a failure, not a result with failures in it.
  if (plan.length && plan.every((item) => item.status === "failed")) {
    throw opError(
      400,
      plan.length === 1
        ? (plan[0].reason ?? "Could not queue.")
        : `Nothing was queued: all ${plan.length} items failed (data.items says why); the first: ${plan[0].reason}`,
      { items: plan },
    );
  }
  checkSpend(plan, options);
  // Last, once everything else has passed: work a provider's balance cannot pay for is refused before any of it is queued.
  const balances = await checkBalances(ctx.db, staged);
  // Re-check against what intake actually built, then commit every job or none.
  const committedEstimate = ctx.db.transaction(() => {
    const actual = staged.some((job) => job.estimate === null) ? null : round(staged.reduce((sum, job) => sum + job.estimate!, 0));
    const known = staged.reduce((sum, job) => sum + (job.estimate ?? 0), 0);
    if (options.max_usd !== undefined && known > options.max_usd + 1e-9)
      throw refused("Actual planned estimate exceeds max_usd. Nothing was queued.");
    checkStagedBudgets(ctx.db, staged);
    for (const job of staged) job.insert();
    return actual;
  })();
  if (plan.some((item) => item.job_ids?.length))
    void getQueueWorker()
      .tick()
      .catch((error) => console.error("Queue tick error:", error));
  const count = (status: ItemStatus) => plan.filter((item) => item.status === status).length;
  const batchId = generationCall.getStore()?.batchId;
  return {
    provider,
    ...(batchId && staged.length ? { batch_id: batchId } : {}),
    estimate_usd: committedEstimate,
    ...(balances.length ? { balances } : {}),
    queued: count("queued"),
    skipped: count("skipped"),
    waiting: count("waiting"),
    failed: count("failed"),
    items: plan,
  };
}

/*
  The provider one generation call renders on, and its batch id (call.ts).
  A provider the caller names must be available, and the whole call runs on
  it. Otherwise the call runs on the selected provider.
*/
async function onItsProvider<Result extends GenerationBatchResult>(args: unknown[], work: () => Promise<Result>): Promise<Result> {
  const input = args.find((arg): arg is SpendOptions => !!arg && typeof arg === "object" && !("prepare" in arg)) ?? {};
  const db = (args.find((arg) => !!arg && typeof arg === "object" && "prepare" in arg) as Database.Database | undefined) ?? getDb();
  const batchId = randomUUID();
  const on = (provider?: ProviderKind) => generationCall.run({ provider, batchId }, work);
  if (input.provider) {
    const item = listProviders(db).find((entry) => entry.provider === input.provider);
    if (item?.status !== "available")
      throw opError(
        409,
        `${item?.name ?? input.provider} is not available${item?.statusDetail ? `: ${item.statusDetail}` : "."} Nothing was queued.`,
      );
    return on(input.provider);
  }
  return on();
}

/*
  One generation call per project at a time. A call plans (what already has
  output, what is already queued), then reads the disk or asks a connection for
  its weights, then queues. Two calls in flight together both planned against
  the queue before either had added to it, so a request sent twice bought the
  work twice. Valryn is one server process, so a queue per project is the whole
  lock; the second call plans after the first has queued and reports its work
  as already queued.
*/
const generationLocks = new Map<string, Promise<unknown>>();

export function onePerProject<Args extends [project: string, ...rest: any[]], Result extends GenerationBatchResult>(
  work: (...args: Args) => Promise<Result>,
) {
  return async (...args: Args): Promise<Result> => {
    const key = args[0].toLowerCase();
    const before = generationLocks.get(key) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(() => onItsProvider(args, () => work(...args)));
    const tail = run.catch(() => undefined);
    generationLocks.set(key, tail);
    try {
      return await run;
    } finally {
      if (generationLocks.get(key) === tail) generationLocks.delete(key);
    }
  };
}
