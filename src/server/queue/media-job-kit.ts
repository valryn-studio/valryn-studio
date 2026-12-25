import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import type Database from "better-sqlite3";
import { fal } from "@fal-ai/client";
import type { RoutingSnapshot } from "../providers/routing";
import { landFolderMedia, readId, type FolderJobTarget } from "../project-fs/land";
import type { SidecarFile } from "../project-fs/format";
import type { QueueJob } from "./job-types";
import { isTerminalFalError } from "../fal/client";
import { falErrorMessage } from "../fal/error-message";

/*
  What every editor utility job (media-jobs.ts) shares: the hooks the worker
  lends it, FAL submission with the request id recorded first, where its
  output lands, and a scratch folder.
*/

/** What the worker lends a job: its state, its cancellation, FAL, and landing. */
export interface MediaJobHooks {
  db: Database.Database;
  job: QueueJob;
  params: { routing: RoutingSnapshot; source: string } & Record<string, any>;
  /** The project folder's real path. */
  root: string;
  /** Aborts when the job is canceled: pass it to every child process and download. */
  signal: AbortSignal;
  progress(fraction: number): void;
  assertLive(): void;
  falKey(): string;
  /** Record a FAL request id before waiting on it, so a restart recovers the request. */
  recordRequest(requestId: string): void;
  download(url: string, destination: string): Promise<void>;
  /** The estimated charge of a FAL job, for the cost ledger. */
  setFalCost(usd: number | null, details: string): void;
  /**
   * Run a server-built graph on the job's local ComfyUI (inputs uploaded,
   * preflighted, the prompt id recorded) and fetch every file it saved into
   * `into`, in the order ComfyUI lists them.
   */
  comfy(graph: Record<string, any>, into: string): Promise<string[]>;
}

export interface MediaJobResult {
  output_path: string;
  result?: Record<string, unknown>;
}

export interface MediaJobHandler {
  run(hooks: MediaJobHooks): Promise<MediaJobResult>;
  /** Land a FAL request that finished while the app was not running. */
  recover(hooks: MediaJobHooks, data: unknown): Promise<MediaJobResult>;
}

/** Every URL in a FAL result, by the key that holds it. */
export function falUrls(value: unknown, found: Array<{ key: string; url: string }> = [], at = ""): Array<{ key: string; url: string }> {
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (key === "url" && typeof entry === "string") found.push({ key: at, url: entry });
      else falUrls(entry, found, Array.isArray(value) ? at : key);
    }
  }
  return found;
}

/**
 * A FAL request that was accepted but could not be waited on or collected (a
 * dropped connection, an expired poll, a failed download). FAL keeps running
 * it and bills it, so the job stays running and the worker's recovery
 * collects the result, instead of the job failing and being paid for again.
 */
export class FalRequestPending extends Error {
  constructor(
    readonly requestId: string,
    cause: unknown,
  ) {
    super(`FAL request ${requestId} is still to be collected: ${(cause as Error)?.message ?? cause}`);
  }
}

/** Submit to FAL with the request id recorded on enqueue; resolves with the result's data. */
export async function falRun(hooks: MediaJobHooks, endpoint: string, input: Record<string, unknown>): Promise<unknown> {
  if (hooks.params.routing.model_id !== endpoint) throw new Error("The FAL endpoint disagrees with the job's routing.");
  fal.config({ credentials: hooks.falKey() });
  hooks.assertLive();
  let accepted: string | null = null;
  try {
    const result = await fal.subscribe(endpoint, {
      input: input as never,
      logs: false,
      abortSignal: hooks.signal,
      onEnqueue: (requestId) => {
        accepted = requestId;
        hooks.recordRequest(requestId);
      },
      onQueueUpdate: (update) => {
        if (update.status === "IN_PROGRESS") hooks.progress(0.5);
      },
    });
    return result.data;
  } catch (error) {
    if (accepted && !hooks.signal.aborted && !isTerminalFalError(error)) throw new FalRequestPending(accepted, error);
    throw isTerminalFalError(error) ? new Error(falErrorMessage(error), { cause: error }) : error;
  }
}

/** Upload a local file to FAL storage. */
export async function falUpload(hooks: MediaJobHooks, file: string, type: string): Promise<string> {
  fal.config({ credentials: hooks.falKey() });
  return fal.storage.upload(new File([await fs.openAsBlob(file)], path.basename(file), { type }));
}

/**
 * Where a file made from `source` lands: in the folder that owns the source,
 * under `subfolder` (a shot's or scene's `audio/`, the cut's `cut/audio/`),
 * else in `unassigned/`.
 */
/** A source's effects (the source less DeepFilterNet's voice, from writeEffectsLocally) landed beside it as effects-NN.wav. Made locally, so free. */
export function landEffects(root: string, source: string, file: string, jobId?: string) {
  return landFolderMedia(root, besideSource(root, source, "audio", "effects"), file, {
    kind: "audio",
    ...(jobId ? { job_id: jobId } : {}),
    provider: "local",
    parent: source,
    prompt_mode: "separate_effects",
    settings: { engine: "deepfilternet3", source, less: "voice", sample_rate: 48000 },
    cost: { usd: 0, basis: "measured" as const },
  });
}

export function besideSource(
  root: string,
  source: string,
  subfolder: FolderJobTarget["subfolder"],
  role: SidecarFile["role"],
): FolderJobTarget {
  const shot = /^scenes\/([^/]+)\/shots\/([^/]+)\//.exec(source);
  if (shot) {
    const id = readId(path.join(root, "scenes", shot[1], "shots", shot[2], "shot.json"));
    if (id) return { target_id: id, target_kind: "shot", subfolder, role };
  }
  const scene = /^scenes\/([^/]+)\//.exec(source);
  if (scene) {
    const id = readId(path.join(root, "scenes", scene[1], "scene.json"));
    if (id) return { target_id: id, target_kind: "scene", subfolder, role };
  }
  if (source.startsWith("cut/") && subfolder === "audio") return { target_id: null, target_kind: null, subfolder: "cut", role };
  return { target_id: null, target_kind: null, subfolder, role };
}

export async function staging(): Promise<string> {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), "valryn-media-job-"));
}

/**
 * Run FFmpeg (or another tool) under the job's cancellation. `killTree` also
 * ends the tool's child processes on cancel (Windows), for tools such as
 * Topaz's neuroserver that hand the GPU work to workers of their own.
 */
export function runTool(
  hooks: MediaJobHooks,
  command: string,
  args: string[],
  timeout = 1_800_000,
  env?: NodeJS.ProcessEnv,
  cwd?: string,
  killTree = false,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { timeout, signal: hooks.signal, maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) },
      (error) => {
        hooks.signal?.removeEventListener("abort", stopTree);
        error ? reject(error) : resolve();
      },
    );
    function stopTree() {
      if (child.pid && process.platform === "win32") execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => {});
    }
    if (killTree) hooks.signal?.addEventListener("abort", stopTree, { once: true });
  });
}

/** Work in a scratch folder that is always removed. */
export async function inStaging<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await staging();
  try {
    return await work(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}
