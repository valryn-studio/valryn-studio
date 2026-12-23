import type Database from "better-sqlite3";
import { opError } from "../errors";
import { getFalBilling, resolveFalApiKey } from "../fal/client";
import { RunningHubClient } from "../runninghub/client";
import { runningHubApiKey, runningHubCreditUsd } from "../runninghub/jobs";
import type { StagedJob } from "../queue/budget";
import { RUNNINGHUB_COIN_USD } from "../../providers/fixtures";

/*
  What a provider says is left to spend, read before work is queued on it:
  RunningHub's credits (and coins, while an older balance lasts) and FAL's
  balance, which only an admin key may read. Both reads are free and run
  nothing. Modal reports no balance, and Local needs none. A balance that
  cannot be read is unknown: it never blocks and is never taken for zero.

  RunningHub is paid ahead, so work its balance cannot pay for fails there and
  is refused here. A FAL account may be billed after, so its balance only warns.
  Nothing is ever moved to another provider.
*/

export interface ProviderBalance {
  provider: "runninghub" | "fal";
  left_usd: number;
  needed_usd: number;
  warning?: string;
}

const CACHE_MS = 30_000;
let cached: { key: string; at: number; credits: number; coins: number } | null = null;
/** For tests: forget the last reading. */
export function forgetBalance(): void {
  cached = null;
}

async function runningHubLeft(key: string, db: Database.Database): Promise<number | null> {
  if (!cached || cached.key !== key || Date.now() - cached.at > CACHE_MS) {
    const account = await new RunningHubClient(key).account();
    if (account.credits === null) return null;
    cached = { key, at: Date.now(), credits: account.credits, coins: account.coins ?? 0 };
  }
  return cached.credits * runningHubCreditUsd(db) + cached.coins * RUNNINGHUB_COIN_USD;
}

async function left(provider: "runninghub" | "fal", db: Database.Database): Promise<number | null> {
  try {
    if (provider === "runninghub") {
      const key = runningHubApiKey(db);
      return key ? await runningHubLeft(key, db) : null;
    }
    const key = resolveFalApiKey(db);
    return key ? ((await getFalBilling(key))?.current_balance ?? null) : null;
  } catch {
    return null;
  }
}

/** What work queued or running on a provider, in every project, is estimated to spend. */
function committed(db: Database.Database, provider: string): number {
  return (
    db
      .prepare(
        `SELECT COALESCE(SUM(json_extract(params_json, '$.cost.estimated_usd')), 0) AS usd FROM jobs
    WHERE status IN ('queued', 'running') AND json_extract(params_json, '$.routing.provider') = ?`,
      )
      .get(provider) as { usd: number }
  ).usd;
}

const dollars = (usd: number) => `$${usd.toFixed(2)}`;

/** Read the balances of the providers these jobs run on; refuses RunningHub work it cannot pay for. */
export async function checkBalances(db: Database.Database, staged: StagedJob[]): Promise<ProviderBalance[]> {
  const found: ProviderBalance[] = [];
  for (const provider of ["runninghub", "fal"] as const) {
    const jobs = staged.filter((job) => job.provider === provider);
    if (!jobs.length) continue;
    const left_usd = await left(provider, db);
    if (left_usd === null) continue;
    const needed = committed(db, provider) + jobs.reduce((sum, job) => sum + (job.estimate ?? 0), 0);
    const short = left_usd <= 0 || needed > left_usd + 1e-9;
    const unpriced = jobs.some((job) => job.estimate === null) ? " or more (some of it has no price yet)" : "";
    const said = `${provider === "runninghub" ? "RunningHub" : "FAL"} has about ${dollars(Math.max(0, left_usd))} left; this work and what is already queued there is estimated at ${dollars(needed)}${unpriced}.`;
    if (short && provider === "runninghub")
      throw opError(402, `${said} Nothing was queued. Ask the user to top up RunningHub, or queue less.`);
    found.push({
      provider,
      left_usd: Math.round(left_usd * 100) / 100,
      needed_usd: Math.round(needed * 10_000) / 10_000,
      ...(short ? { warning: `${said} Tell the user: work may fail there for want of balance.` } : {}),
    });
  }
  return found;
}
