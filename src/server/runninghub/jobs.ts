import fs from "fs";
import path from "path";
import type Database from "better-sqlite3";
import { setBounded } from "../bounded-map";
import { getSetting } from "../db/accessors/settings";
import { RUNNINGHUB_CARRIER_WORKFLOW_ID, RUNNINGHUB_COIN_USD, RUNNINGHUB_CREDIT_USD } from "../../providers/fixtures";
import type { RunningHubClient, RunningHubFile } from "./client";

/*
  What the queue worker needs around a RunningHub task that is not the worker's
  own business: the settings it reads, the cost of a finished task, its files in
  the shape ComfyUI's history gives, and uploads it can reuse.
*/

export function runningHubApiKey(db: Database.Database): string | null {
  return getSetting("runninghub_api_key", db)?.trim() || null;
}

export function runningHubWorkflowId(db: Database.Database): string {
  return getSetting("runninghub_workflow_id", db)?.trim() || RUNNINGHUB_CARRIER_WORKFLOW_ID;
}

/** Dollars per credit: the setting when it is a positive number, else the Basic plan's price. */
export function runningHubCreditUsd(db: Database.Database): number {
  const set = Number(getSetting("runninghub_credit_usd", db));
  return Number.isFinite(set) && set > 0 ? set : RUNNINGHUB_CREDIT_USD;
}

/**
 * A finished task's cost. The credits are RunningHub's own count, so the cost is
 * measured; with no count it is unknown, never guessed. A failed task is not billed.
 * A task settled from an older coin balance reports coins instead, priced at the coin's rate.
 */
export function runningHubCost(
  credits: number | null,
  seconds: number | null,
  creditUsd: number,
  coins: number | null = null,
): { usd: number | null; basis: "measured" | null; reason: string } {
  const ran = seconds === null ? "" : ` (${seconds} s on the 24 GB tier, model loading included)`;
  if (credits === null && coins !== null) {
    const usd = Math.round(coins * RUNNINGHUB_COIN_USD * 1_000_000) / 1_000_000;
    return { usd, basis: "measured", reason: `${coins} coins × $${RUNNINGHUB_COIN_USD.toFixed(6)} per coin${ran}` };
  }
  if (credits === null) return { usd: null, basis: null, reason: "RunningHub reported no credits for this task, so its cost is unknown." };
  const usd = Math.round(credits * creditUsd * 1_000_000) / 1_000_000;
  return { usd, basis: "measured", reason: `${credits} credits × $${creditUsd.toFixed(6)} per credit${ran}` };
}

/**
 * A task's files as ComfyUI history outputs, keyed by the node that saved
 * them, with a lookup from each file name back to its link. The worker stores
 * outputs from that shape for every ComfyUI provider.
 */
export function runningHubOutputs(files: RunningHubFile[]): { outputs: Record<string, any>; urls: Map<string, string> } {
  const outputs: Record<string, any> = {};
  const urls = new Map<string, string>();
  files.forEach((file, index) => {
    const name = decodeURIComponent(path.posix.basename(new URL(file.url).pathname)) || `output_${index}`;
    urls.set(name, file.url);
    const node = file.nodeId ?? `file_${index}`;
    const entry = (outputs[node] ??= { images: [] });
    entry.images.push({ filename: name, subfolder: "", type: "output" });
  });
  return { outputs, urls };
}

/*
  Uploads are kept by file content stamp for an hour, so a job that waited for
  a free slot, or several takes from the same references, do not upload the
  same bytes again. An hour is well inside the time RunningHub keeps an input.
*/
const UPLOAD_TTL_MS = 60 * 60_000;
const UPLOADS_MAX = 2_000;
const uploads = new Map<string, { name: string; at: number }>();

export async function uploadOnce(client: RunningHubClient, filePath: string): Promise<string> {
  const stat = await fs.promises.stat(filePath);
  const key = `${path.resolve(filePath)}|${stat.size}|${stat.mtimeMs}`;
  const hit = uploads.get(key);
  if (hit && Date.now() - hit.at < UPLOAD_TTL_MS) return hit.name;
  const name = await client.upload(filePath);
  setBounded(uploads, key, { name, at: Date.now() }, UPLOADS_MAX);
  return name;
}

/** For tests: forget every upload. */
export function forgetRunningHubUploads(): void {
  uploads.clear();
}

/*
  Every slot of the plan busy: the submit is refused there and nothing is
  kept. The lane leaves its job queued and waits this long before trying
  again, so a full plan is not asked every tick.
*/
export const RUNNINGHUB_FULL_WAIT_MS = 5_000;
let fullUntil = 0;
export const runningHubFull = () => Date.now() < fullUntil;
export const markRunningHubFull = () => {
  fullUntil = Date.now() + RUNNINGHUB_FULL_WAIT_MS;
};

/** How often a running task is asked after. Status reads are free. */
export const RUNNINGHUB_POLL_MS = 5_000;
/** A task still unfinished after this long is canceled and failed. */
export const RUNNINGHUB_DEADLINE_MS = 60 * 60_000;
/** Status reads failing this long pause the lane; the job stays running and is collected later. */
export const RUNNINGHUB_UNREACHABLE_MS = 5 * 60_000;
