import type Database from "better-sqlite3";
import type { ComfyClient } from "../comfy/client";
import type { ModalJobClient } from "../modal/job-client";
import type { ProviderKind } from "../providers/connections";
import type { QueueEvent, QueueJob } from "./job-types";

/** All that landing a finished job's files needs of the provider holding them. */
export type ComfyOutputClient = Pick<ComfyClient, "downloadViewMedia">;

/*
  What a provider's runner (run-fal.ts, run-comfy.ts, run-modal.ts,
  run-runninghub.ts, run-local.ts) uses of the slot running its job. The worker
  owns a job's state changes, its live check and the cost it is building up;
  the runners own how a provider's work is sent, waited on and collected.
*/
export interface WorkerContext {
  readonly cancelRequested: Set<string>;
  lastCheckpoint: string | null;
  lastWakeMs: number | null;
  currentJobStartedMs: number | null;
  currentJobBilled: boolean;
  currentJobFalCost: { usd: number | null; details: string } | null;
  falCostJobId: string | null;
  lastReleaseRetryAt: number;
  modalPollMs: number;
  runningHubPollMs: number;
  notify(event: QueueEvent): void;
  /** Work left running that `whenIdle` waits for; it must not reject. */
  track(work: Promise<unknown>): void;
  setBackendAvailability(available: boolean, name?: string, url?: string, reason?: string, kind?: ProviderKind): void;
  requeue(db: Database.Database, job: QueueJob, reason: string): void;
  failJob(db: Database.Database, job: QueueJob, message: string): void;
  finishJob(db: Database.Database, job: QueueJob, status: "done" | "canceled"): void;
  isLive(db: Database.Database, job: QueueJob): boolean;
  assertLive(db: Database.Database, job: QueueJob): void;
  download<T>(job: QueueJob, db: Database.Database, operation: (signal: AbortSignal) => Promise<T>): Promise<T>;
  getClient(backend: { url: string; kind?: string }, db: Database.Database): ComfyClient;
  getModalJobClient(backend: { url: string }, db: Database.Database): ModalJobClient;
  runDurableModalJob(
    job: QueueJob,
    graph: Record<string, any>,
    backend: { url: string },
    db: Database.Database,
  ): Promise<{ outputs: Record<string, any>; client: ComfyOutputClient } | null>;
  uploadGraphInputs(graph: Record<string, any>, client: ComfyClient, job: QueueJob, db: Database.Database): Promise<void>;
  awaitCompletion(
    job: QueueJob,
    client: ComfyClient,
    promptId: string,
    clientId: string,
    db: Database.Database,
  ): Promise<Record<string, any> | null>;
  handleJobOutputs(job: QueueJob, outputs: Record<string, any>, client: ComfyOutputClient, db: Database.Database): Promise<void>;
  insertGeneration(db: Database.Database, job: QueueJob, params: any, relativePath: string, hasAudio: boolean): Promise<void>;
}

/** What recovering one interrupted job leaves the lane to do: "hold" the slot, or go on to the "next" job. */
export type Recovery = "hold" | "next";

export class JobCanceledError extends Error {
  constructor() {
    super("Job was canceled or removed.");
  }
}
