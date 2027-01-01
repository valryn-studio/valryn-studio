import crypto from "crypto";
import Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { getBackend } from "../db/accessors/backends";
import { getSetting } from "../db/accessors/settings";
import { ComfyClient } from "../comfy/client";
import { ModalJobClient } from "../modal/job-client";
import { RunningHubClient, RUNNINGHUB_ORIGIN } from "../runninghub/client";
import { RUNNINGHUB_POLL_MS, runningHubApiKey, runningHubFull } from "../runninghub/jobs";
import type { ProviderKind } from "../providers/connections";
import { redactSecrets, toolFailure } from "../providers/redact";
import { logCost, logError, logInfo, logWarn } from "../logs";
import { jobCostTitle, SCALEDOWN_WINDOW_S } from "../cost";
import { clampDuration } from "../../media/dims";
import { resolveFalApiKey, cancelFalJob } from "../fal/client";
import { withFingerprints } from "../prompt/snapshot";
import { deriveJobOperationalState, type RoutingSnapshot } from "../providers/routing";
import { HOST_ONLY_REFUSAL, isMediaJob, refusedOnFal } from "./media-jobs";
import { recordModalCostJob } from "./modal-cost";
import type { ProgressListener, QueueEvent, QueueJob } from "./job-types";
import { falEndpointOf, validateWorkerDispatch } from "./dispatch-rules";
import {
  clipSecondsOf,
  costKind,
  jobLabel,
  jobProvider,
  jobShotId,
  logModalJobCost,
  logRunningHubJobCost,
  requestIdOf,
} from "./job-ledger";
import { holdQueueLease, LEASE_RENEW_MS, LEASE_STALE_MS, readQueueLease } from "./lease";
import { JOB_PROVIDER_SQL, laneOf, QUEUE_LANES, type QueueLane } from "./lanes";
import { laneConcurrency, laneSlots } from "./concurrency";
import { JobCanceledError, type ComfyOutputClient, type WorkerContext } from "./job-context";
import { jobInputFiles } from "./job-inputs";
import { handleJobOutputs, insertGeneration } from "./job-outputs";
import { LOCAL_RELEASE_GRACE_MS, localConnectionOf, releaseLocalMemory } from "./release-memory";
import { transcribeLanded, transcribesOnLanding } from "./auto-transcribe";
import { awaitCompletion, recoverComfyRun, runComfyJob, uploadGraphInputs } from "./run-comfy";
import { recoverFalRun, runFalJob } from "./run-fal";
import { processAssembleJob, processMediaJob } from "./run-local";
import { cancelModalCall, findInterruptedModalCall, recoverModalRun, retryPendingReleases, runDurableModalJob } from "./run-modal";
import { cancelRunningHubTask, recoverRunningHubRun, runRunningHubJob } from "./run-runninghub";
import { hasActiveQueueWork, KeepAwake } from "./keep-awake";
import { startAutoUpdateCheck } from "../update/updater";

/** Whether a restart already started this job again; its result, once it finishes, takes the mark's place. */
function wasInterrupted(db: Database.Database, id: string): boolean {
  const row = db.prepare("SELECT result_json FROM jobs WHERE id = ?").get(id) as { result_json: string | null } | undefined;
  return !!row?.result_json && JSON.parse(row.result_json).interrupted === true;
}

const JOB_COLUMNS = `id, project_id, backend_id, type, status, params_json,
   remote_id, progress, error, created_at, started_at, finished_at,
   wake_ms, exec_ms`;

/** A queued video or other long GPU job that has waited this long since the lane last ran one goes next before short jobs. */
export const VIDEO_WAIT_MS = 20 * 60_000;

/** Long-running job types that yield to short jobs (speech, stills) within a lane until VIDEO_WAIT_MS passes since the lane last ran one. */
const LONG_JOB_TYPES = new Set(["video_generate", "video_upscale", "face_fix", "video_matte"]);

export class JobQueueWorker implements WorkerContext {
  /** When this instance was created; it runs the code of that moment (see getQueueWorker). */
  readonly createdAtMs = Date.now();
  private listeners = new Set<ProgressListener>();
  private isProcessing = false;
  private pollInterval: NodeJS.Timeout | null = null;
  public cancelRequested = new Set<string>();
  private downloads = new Map<string, AbortController>();

  /** Last checkpoint actually loaded on the backend — drives dispatch grouping. */
  public lastCheckpoint: string | null = null;

  /** The Local connections this worker's jobs ran on since their ComfyUI was last asked to free its memory. */
  private usedLocal = new Set<string>();
  /** Since when the lane has found no work while Local still holds models; null while it has work. */
  private localIdleSince: number | null = null;
  /** How long Local may sit idle before its memory is freed (release-memory.ts). */
  public localReleaseGraceMs = LOCAL_RELEASE_GRACE_MS;

  /** Cold-start duration of the most recent wake, in ms. See src/server/cost.ts. */
  public lastWakeMs: number | null = null;

  /**
   * When the in-flight job began, as a monotonic-ish epoch.
   *
   * The QueueJob object was read from the DB *before* startJob stamped
   * started_at, so it still carries null — deriving elapsed time from it
   * silently produced no exec_ms at all.
   */
  public currentJobStartedMs: number | null = null;

  /*
    Cost bookkeeping. A slot is serial, so it has exactly one container and
    exactly one of each of these at a time. A Modal lane with several slots
    keeps one idle stretch per slot, an estimate of each container's tail.
  */
  /** True while the active backend bills by the second. Local costs electricity. */
  private billing = false;
  /*
    Whether the job in flight is one that actually rents that container.

    `billing` describes the BACKEND and survives between jobs, which is what
    made it the wrong thing to price a job with: a background removal, a MOV
    export or a FAL generation all dispatch before the ComfyUI branch is
    reached, so once any Modal job had run in the process every one of them
    logged "generation complete - Estimated $0.21" at Modal's GPU+CPU+RAM rate
    for work that woke no container. This is set per job, false by default, and
    only the ComfyUI dispatch path raises it.
  */
  public currentJobBilled = false;
  public currentJobFalCost: { usd: number | null; details: string } | null = null;
  /** The job `currentJobFalCost` was worked out for. */
  public falCostJobId: string | null = null;
  /** When the container went idle after the last job, or null while one runs. */
  private idleStartedAt: number | null = null;
  /** The job the open idle stretch follows; idle is recorded in its project. */
  private idleAfter: { id: string; project_id: string } | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  private backendAvailable = true;
  private backendReason: string | null = null;
  private backendKind: ProviderKind = "local";
  private backendName: string | undefined;

  /**
   * A worker is one serial slot of a lane (lanes.ts), or, with no lane, every
   * job in one line. The server's worker (`getQueueWorker`) is neither: it
   * holds the slots of every lane, ticks them beside each other, and is what
   * callers subscribe to and cancel through. FAL and Modal run as many slots
   * at once as the concurrency setting allows (concurrency.ts); the rest run one.
   */
  private readonly lanes: JobQueueWorker[] = [];
  /** On the server's worker: each job a slot has taken, and that slot, so no sibling runs or recovers it too. */
  private readonly heldJobs = new Map<string, JobQueueWorker>();
  /** When this worker's backend state last changed, so the server reports the newest. */
  private backendChangedAt = 0;

  /** Keeps the computer awake (display still sleeps) while the queue owner has active runnable/running work. */
  private readonly keepAwake = new KeepAwake(
    process.env.VITEST ? () => ({ kill: () => true, stdin: null, unref: () => undefined, on: () => undefined }) as any : undefined,
  );

  constructor(
    poll = true,
    private readonly lane: QueueLane | null = null,
    private readonly parent: JobQueueWorker | null = null,
    private readonly slot = 0,
  ) {
    if (poll) this.startPolling();
  }

  /** The server's worker: serial slots for each lane. */
  public static withLanes(poll = true): JobQueueWorker {
    const worker = new JobQueueWorker(false);
    for (const lane of QUEUE_LANES) {
      for (let slot = 0; slot < laneSlots(lane); slot++) worker.lanes.push(new JobQueueWorker(false, lane, worker, slot));
    }
    if (poll) worker.startPolling();
    return worker;
  }

  /** Whether a job row is this worker's to run. */
  private mine(row: { type: string; provider?: string | null }): boolean {
    return this.lane === null || laneOf(row.type, row.provider) === this.lane;
  }

  /** The slot running a job, else the first slot of its lane, when this worker holds lanes. */
  private laneFor(row: { id: string; type: string; provider?: string | null }): JobQueueWorker {
    return this.heldJobs.get(row.id) ?? this.lanes.find((worker) => worker.mine(row)) ?? this;
  }

  /** Whether a sibling slot holds a job. */
  private heldElsewhere(jobId: string): boolean {
    const holder = this.parent?.heldJobs.get(jobId);
    return !!holder && holder !== this;
  }

  /** Take a job for this slot until its tick ends; false when a sibling slot has it. */
  private claim(jobId: string): boolean {
    if (!this.parent) return true;
    if (this.heldElsewhere(jobId)) return false;
    this.parent.heldJobs.set(jobId, this);
    return true;
  }

  /** Whether this slot holds a job: what it dispatched or recovers. A worker without lanes holds whatever it runs. */
  private holds(jobId: string): boolean {
    return this.parent ? this.parent.heldJobs.get(jobId) === this : true;
  }

  private releaseClaims() {
    if (!this.parent) return;
    for (const [jobId, holder] of this.parent.heldJobs) if (holder === this) this.parent.heldJobs.delete(jobId);
  }

  // -------------------------------------------------------------------------
  // Subscribers
  // -------------------------------------------------------------------------

  public subscribe(listener: ProgressListener): () => void {
    this.listeners.add(listener);
    // A late subscriber still needs to know the backend is down.
    const state = this.getBackendState();
    if (!state.available) {
      try {
        listener({ backend: { available: false, reason: state.reason || undefined } });
      } catch {}
    }
    return () => this.listeners.delete(listener);
  }

  /** jobId -> projectId for dispatched jobs, so their events name their project. */
  private jobProjects = new Map<string, string>();

  public notify(event: QueueEvent) {
    if (event.jobId && this.cancelRequested.has(event.jobId) && event.status !== "canceled") return;
    // Lets each workspace ignore finished work from other projects instead of reloading for it.
    if (event.jobId && !event.projectId && this.jobProjects.has(event.jobId))
      event = { ...event, projectId: this.jobProjects.get(event.jobId) };
    // A lane has no subscribers of its own: its events go out through the server's worker.
    if (this.parent) {
      this.parent.notify(event);
      return;
    }
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        console.error("Error in queue listener:", err);
      }
    }
  }

  /** When a job last finished. Used to infer container warmth without probing. */
  public lastActivityAt: number | null = null;

  private touchActivity() {
    this.lastActivityAt = Date.now();
    if (this.parent) this.parent.lastActivityAt = this.lastActivityAt;
  }

  /** How often a running Modal job's CPU status is read. */
  public modalPollMs = 5_000;
  public runningHubPollMs = RUNNINGHUB_POLL_MS;

  /*
    The three cost events, logged as they happen.

    There is no cost screen: reconciling a derived total against Modal's own
    dashboard is work with no payoff, and the dashboard is better at it. What is
    missing from a dashboard is which of OUR actions bought which seconds, and
    that is exactly what a line in the activity log carries.
  */

  /** Close the idle stretch that was running, if any, and say what it cost. */
  private endIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.idleStartedAt === null) return;

    const startedAt = this.idleStartedAt;
    const seconds = Math.min((Date.now() - startedAt) / 1000, SCALEDOWN_WINDOW_S);
    const after = this.idleAfter;
    this.idleStartedAt = null;
    this.idleAfter = null;
    if (!this.billing || !after) return;
    try {
      // Timed here, not by Modal: the container's own scale-down is not observable.
      recordModalCostJob(getDb(), {
        type: "modal_idle",
        projectId: after.project_id,
        seconds,
        finishedAt: startedAt + seconds * 1000,
        forJobId: after.id,
      });
    } catch (error: any) {
      logWarn("modal", "Could not record Modal idle", error?.message);
    }
  }

  /**
   * Start the idle stretch that follows every job.
   *
   * It ends one of two ways, and both are billed the same: the scaledown window
   * expires and the container goes away, or the next job arrives first and the
   * container never left. The timer covers the first; `endIdle` from the next
   * dispatch covers the second.
   */
  private beginIdle(job: { id: string; project_id: string }) {
    // Gated on the JOB, not the backend: a local ffmpeg export finishing does
    // not start a container's idle tail, because it never took the container.
    if (!this.currentJobBilled) return;
    // Defensive: a job finishing means no idle stretch should be open, since
    // the dispatch that started it closed one. Never log a second line for it.
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleStartedAt = Date.now();
    this.idleAfter = { id: job.id, project_id: job.project_id };
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.endIdle();
    }, SCALEDOWN_WINDOW_S * 1000);
    // Node should not be held open by a billing clock.
    this.idleTimer.unref?.();
  }

  public getBackendState(): { available: boolean; reason: string | null; kind: ProviderKind; name: string | undefined } {
    if (this.lanes.length) {
      // A lane that is down is what the user must hear about; otherwise the lane that spoke last.
      const newest = [...this.lanes].sort((x, y) => y.backendChangedAt - x.backendChangedAt);
      return (newest.find((worker) => !worker.backendAvailable) ?? newest[0]).getBackendState();
    }
    return {
      available: this.backendAvailable,
      reason: this.backendReason,
      kind: this.backendKind,
      name: this.backendName,
    };
  }

  /** Current availability of one lane's backend (in-memory only, never probes). Uses the lane's newest reported slot state. */
  public getLaneBackendState(lane: QueueLane): { available: boolean; reason: string | null } {
    if (this.lanes.length) {
      const spoken = this.lanes
        .filter((worker) => worker.lane === lane && worker.backendChangedAt > 0)
        .sort((x, y) => y.backendChangedAt - x.backendChangedAt);
      if (!spoken.length) return { available: true, reason: null };
      const latest = spoken[0];
      return { available: latest.backendAvailable, reason: latest.backendAvailable ? null : latest.backendReason };
    }
    return { available: this.backendAvailable, reason: this.backendReason };
  }

  public setBackendAvailability(available: boolean, name?: string, url?: string, reason?: string, kind?: ProviderKind) {
    reason = reason === undefined ? undefined : redactSecrets(reason);
    const nextReason = reason || null;
    const changed = this.backendAvailable !== available || this.backendReason !== nextReason;
    // Always stamp when this slot spoke so a newer success supersedes an older failure on a sibling slot.
    this.backendChangedAt = Date.now();
    if (!changed) return;
    this.backendAvailable = available;
    this.backendReason = nextReason;
    if (kind) this.backendKind = kind;
    if (name) this.backendName = name;
    this.notify({ backend: { available, name, url, reason, kind } });
  }

  // -------------------------------------------------------------------------
  // Loop
  // -------------------------------------------------------------------------

  public startPolling() {
    if (this.pollInterval) return;
    this.pollInterval = setInterval(() => {
      this.tick().catch((err) => console.error("Queue tick error:", err));
    }, 1500);
  }

  public stopPolling() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    this.keepAwake.release();
  }

  public getClient(backend: { url: string; kind?: string }, db: Database.Database): ComfyClient {
    // Credentials go to a Modal backend only; a local ComfyUI is never sent them.
    const isModal = backend.kind === "modal";
    const modalTokenId = isModal ? getSetting("modal_token_id", db) : null;
    const modalTokenSecret = isModal ? getSetting("modal_token_secret", db) : null;
    return new ComfyClient(backend.url, {
      modalTokenId,
      modalTokenSecret,
    });
  }

  public getModalJobClient(backend: { url: string }, db: Database.Database): ModalJobClient {
    return new ModalJobClient(backend.url, {
      modalTokenId: getSetting("modal_token_id", db),
      modalTokenSecret: getSetting("modal_token_secret", db),
    });
  }

  /** When this worker last renewed the queue lease, and on which database. */
  private leaseRenewedAt: number | null = null;
  private leaseDb: Database.Database | null = null;
  private leaseRefusalLogged = false;

  /**
   * Whether this process runs the queue (see lease.ts). Checked before every
   * tick, renewed every LEASE_RENEW_MS, including while a job runs: the poll
   * keeps ticking then, and returns at the processing guard after this.
   */
  private ownsQueue(): boolean {
    if (this.parent) return this.parent.ownsQueue();
    const db = getDb();
    const now = Date.now();
    if (this.leaseDb === db && this.leaseRenewedAt !== null && now - this.leaseRenewedAt < LEASE_RENEW_MS) return true;
    let held = false;
    try {
      held = holdQueueLease(db, { now });
    } catch (error: any) {
      // A busy database is a missed renewal, not a lost lease, until the lease is old enough for another server to take.
      logWarn("queue", "Could not renew the queue lease", error?.message);
      return this.leaseDb === db && this.leaseRenewedAt !== null && now - this.leaseRenewedAt < LEASE_STALE_MS;
    }
    this.leaseDb = db;
    this.leaseRenewedAt = held ? now : null;
    if (!held && !this.leaseRefusalLogged) {
      const holder = readQueueLease(db);
      logWarn(
        "queue",
        "Another Valryn server runs the queue for this data folder",
        `Process ${holder?.pid ?? "unknown"} holds it; this server (process ${process.pid}) queues work for it and runs none.`,
      );
    }
    this.leaseRefusalLogged = !held;
    return held;
  }

  /** The tick in progress, if any. */
  private ticking: Promise<void> | null = null;

  /** Resolves once no tick is running: a test closing its database waits for the work it started. */
  public whenIdle(): Promise<void> {
    if (this.lanes.length) return Promise.all(this.lanes.map((worker) => worker.whenIdle())).then(() => undefined);
    return Promise.all([this.ticking, ...this.background]).then(() => undefined);
  }

  /** Work a finished job set off (queueing its transcript), which `whenIdle` waits for too. */
  private readonly background = new Set<Promise<unknown>>();

  public track(work: Promise<unknown>): void {
    this.background.add(work);
    void work.finally(() => this.background.delete(work));
  }

  public async tick() {
    if (this.lanes.length) {
      // Only the server that owns the queue keeps the computer awake.
      if (this.ownsQueue()) {
        try {
          this.keepAwake.sync(hasActiveQueueWork(getDb(), (lane) => this.getLaneBackendState(lane).available));
        } catch {}
      } else {
        this.keepAwake.release();
        return;
      }
      // Each lane guards its own slot; one that fails must not stop the others.
      await Promise.all(this.lanes.map((worker) => worker.tick().catch((err) => console.error(`Queue tick error (${worker.lane}):`, err))));
      return;
    }
    if (!this.ownsQueue()) {
      if (!this.parent) this.keepAwake.release();
      return;
    }
    if (!this.parent) {
      try {
        this.keepAwake.sync(hasActiveQueueWork(getDb(), (lane) => this.getLaneBackendState(lane).available));
      } catch {}
    }
    if (this.isProcessing) return;
    // Slots past the lane's concurrency setting stay idle.
    if (this.lane && this.slot >= laneConcurrency(getDb(), this.lane)) return;
    /*
      Claim the slot BEFORE the first await, not after.

      Any tick that arrived during an earlier await would pass the guard and
      process the same job again. Waking Modal takes seconds, long enough for
      the 1.5s interval to ingest one finished video many times over.
    */
    this.isProcessing = true;
    let finished!: () => void;
    this.ticking = new Promise<void>((resolve) => {
      finished = resolve;
    });
    this.dispatched = null;
    try {
      await this.tickInner();
    } finally {
      this.ticking = null;
      this.releaseClaims();
      finished();
      this.isProcessing = false;
      // A cancellation only suppresses callbacks while its executor can still
      // emit them. Durable state, not an ever-growing set, owns the outcome.
      this.cancelRequested.clear();
      this.tickAgainIfEnded();
    }
  }

  /** The job this slot's tick took, if any. */
  private dispatched: string | null = null;

  /*
    A slot that just finished a job looks for its next one at once instead of
    at the next poll, up to 1.5 s later (about 0.9 s a job on Local, measured
    over a film's 1,700 back-to-back jobs). Only when the job it took has
    finished, failed or been canceled: one that stays queued (its connection
    paused) or running (its output not yet collected) waits for the poll, so
    nothing spins or asks a provider again at once; and only on a polling
    worker, the server's.
  */
  private tickAgainIfEnded() {
    const jobId = this.dispatched;
    this.dispatched = null;
    if (!jobId || !(this.parent ?? this).pollInterval) return;
    let status: string | undefined;
    try {
      status = (getDb().prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as { status: string } | undefined)?.status;
    } catch {
      return;
    }
    if (status !== "done" && status !== "failed" && status !== "canceled") return;
    setImmediate(() => {
      this.tick().catch((err) => console.error(`Queue tick error (${this.lane ?? "queue"}):`, err));
    });
  }

  private async tickInner() {
    const db = getDb();

    // Recovery is work even without a newly queued job. Idle ticks never wake
    // compute; only a recorded in-flight prompt justifies contacting it.
    if (await this.reconcileInFlight(db)) return;

    const nextJob = this.selectNextJob(db);
    if (!nextJob) {
      // Releases are owed to Modal, so the Modal lane retries them.
      if (this.lane === null || (this.lane === "modal" && this.slot === 0)) await retryPendingReleases(this, db);
      // Out of work for a while: what Local's ComfyUI still holds goes back to the machine.
      if (this.usedLocal.size) {
        this.localIdleSince ??= Date.now();
        if (Date.now() - this.localIdleSince >= this.localReleaseGraceMs) {
          this.localIdleSince = null;
          this.lastCheckpoint = null;
          await releaseLocalMemory(this, this.usedLocal, db);
        }
      }
      return;
    }
    this.localIdleSince = null;
    if (!this.claim(nextJob.id)) return;
    this.dispatched = nextJob.id;
    const local = localConnectionOf(nextJob);
    if (local) this.usedLocal.add(local);
    if (this.jobProjects.size > 500) this.jobProjects.clear();
    this.jobProjects.set(nextJob.id, nextJob.project_id);

    // Nothing is billed until a metered dispatch says otherwise. Every branch
    // below this line either returns or is the ComfyUI path that raises it.
    this.currentJobBilled = false;
    // Nor has it started: a job refused before its dispatch starts the clock records no time, not the last job's.
    this.currentJobStartedMs = null;

    if (nextJob.type === "assemble") {
      await this.processAssembleJob(nextJob, db);
      return;
    }

    if (isMediaJob(nextJob.type)) {
      await processMediaJob(this, nextJob, db);
      return;
    }

    let routing: RoutingSnapshot | undefined;
    let nextJobParams: any = {};
    try {
      nextJobParams = JSON.parse(nextJob.params_json || "{}");
      routing = nextJobParams?.routing;
    } catch {}

    if (!routing) {
      this.failJob(db, nextJob, "This job has no routing snapshot. Queue it again.");
      return;
    }
    // The snapshot names its provider; one that does not is refused, never sent to a paid default.
    if (routing.provider !== "fal" && routing.provider !== "modal" && routing.provider !== "local" && routing.provider !== "runninghub") {
      this.failJob(db, nextJob, "This job's routing names no provider. Queue it again.");
      return;
    }
    const targetProvider: ProviderKind = routing.provider;
    const targetConnectionId: string | undefined = routing.connection_id;

    try {
      validateWorkerDispatch(nextJob.type, nextJobParams, targetProvider);
    } catch (error: any) {
      this.failJob(db, nextJob, error.message);
      return;
    }

    if (targetConnectionId) {
      const pinned = getBackend(targetConnectionId, db);
      const configuredFalDefault = targetProvider === "fal" && targetConnectionId === "fal-default";
      if (!pinned && !configuredFalDefault) {
        const reason = "The pinned backend connection for this job was deleted or is unavailable.";
        logWarn("queue", "Job paused", reason);
        this.setBackendAvailability(false, undefined, undefined, reason, targetProvider);
        return;
      }
    }

    if (targetProvider === "fal") {
      const falKey = resolveFalApiKey(db);
      if (!falKey) {
        const reason = "FAL API key is not configured in Settings — queue paused.";
        logWarn("backend", "FAL.AI queue paused", reason);
        this.setBackendAvailability(false, "FAL.ai", "https://fal.ai", reason, "fal");
        return;
      }
      this.setBackendAvailability(true, "FAL.ai", "https://fal.ai", undefined, "fal");

      const falBackend = targetConnectionId ? getBackend(targetConnectionId, db) : null;

      if (targetConnectionId && !falBackend && targetConnectionId !== "fal-default") {
        const reason = "The pinned backend connection for this job was deleted or is unavailable.";
        logWarn("queue", "Job paused", reason);
        this.setBackendAvailability(false, undefined, undefined, reason, "fal");
        return;
      }

      // `fal-default` is the credential-backed compatibility choice and may
      // not have a persisted connection row yet. Do not write that synthetic
      // ID into the FK-backed job column.
      const effectiveFalBackendId = falBackend?.id || null;
      await this.processFalJob(nextJob, db, effectiveFalBackendId, falKey);
      return;
    }

    if (targetProvider === "runninghub") {
      const key = runningHubApiKey(db);
      if (!key) {
        const reason = "RunningHub API key is not configured in Settings — queue paused.";
        logWarn("backend", "RunningHub queue paused", reason);
        this.setBackendAvailability(false, "RunningHub", RUNNINGHUB_ORIGIN, reason, "runninghub");
        return;
      }
      // Every slot of the plan was busy a moment ago; the job waits queued.
      if (runningHubFull()) return;
      this.setBackendAvailability(true, "RunningHub", RUNNINGHUB_ORIGIN, undefined, "runninghub");
      await this.processRunningHubJob(nextJob, db, new RunningHubClient(key));
      return;
    }

    // Modal / local dispatch

    const backend = targetConnectionId ? getBackend(targetConnectionId, db) : null;

    if (!backend) {
      const reason = targetConnectionId
        ? "The pinned backend connection for this job was deleted or is unavailable."
        : "No pinned Modal/ComfyUI connection is configured for this job.";
      this.setBackendAvailability(false, undefined, undefined, reason, targetProvider);
      return;
    }

    // A stale or corrupted connection id must not wake a different worker.
    // In particular, a Modal job sent to a local host spends the Modal wake
    // before its routing check gets a chance to refuse it.
    if (backend.kind !== targetProvider) {
      this.failJob(db, nextJob, `Queued routing targets '${targetProvider}', but pinned connection '${backend.id}' is '${backend.kind}'.`);
      return;
    }

    const client = this.getClient(backend, db);

    if (backend.kind === "modal") {
      // The durable Function call is the wake. Probing the former ComfyUI web
      // server first was a second GPU input and recreated the spend hazard this
      // control plane exists to remove.
      this.lastWakeMs = null;
      this.billing = true;
      this.endIdle();
      this.setBackendAvailability(true, backend.name, backend.url, undefined, backend.kind);
      if (!this.isLive(db, nextJob)) return;
      this.currentJobBilled = true;
      await this.processJob(nextJob, db, client, backend.id, targetProvider);
      return;
    }

    /*
      There IS work, so the container is about to be woken regardless and
      `/system_stats` costs nothing extra. The free edge check is for the idle
      case and for the Test button — see comfy/availability.ts.
    */
    const wakeStartedAt = Date.now();
    try {
      await client.getSystemStats();
      // This call is what wakes a scaled-to-zero container, so its duration is
      // the cold start -- the one cost input the app cannot get any other way.
      this.lastWakeMs = Date.now() - wakeStartedAt;
      this.setBackendAvailability(true, backend.name, backend.url, undefined, backend.kind);

      /*
        A container that had to be woken is a container that was gone: the idle
        stretch before it ended when the scaledown window did, which the timer
        has already logged. Anything still open belongs to a container that
        stayed up, and it ends here, at the moment the next job takes over.
      */
      this.billing = false;
      this.endIdle();
    } catch (err: any) {
      const reason = `${backend.name} (${backend.url}) is not responding: ${err.message}`;
      logWarn("backend", `${backend.name} did not answer — queue paused`, reason);
      this.setBackendAvailability(false, backend.name, backend.url, reason, backend.kind);
      return;
    }

    if (!this.isLive(db, nextJob)) return;
    this.currentJobBilled = false;
    await this.processJob(nextJob, db, client, backend.id, targetProvider);
  }

  /** When this lane last ran a long job (video, upscale, face fix, matte), read from SQLite so it survives restarts. */
  private lastLongJobMs(db: Database.Database): number | null {
    const stmt = db.prepare(
      `SELECT type, ${JOB_PROVIDER_SQL} AS provider, COALESCE(finished_at, started_at) AS at
       FROM jobs
       WHERE type IN ('video_generate', 'video_upscale', 'face_fix', 'video_matte')
         AND status IN ('running', 'done', 'failed')
         AND COALESCE(finished_at, started_at) IS NOT NULL
       ORDER BY COALESCE(finished_at, started_at) DESC`,
    );
    for (const row of stmt.iterate() as Iterable<{ type: string; provider: string | null; at: string }>) {
      if (!this.mine(row)) continue;
      const ms = Date.parse(row.at);
      if (Number.isFinite(ms)) return ms;
    }
    return null;
  }

  /**
   * Only this worker's lane is considered. Dispatch order is grouped by checkpoint, default on. Ref2VA, FL2VA and
   * Qwen Image are separate 33B-class checkpoints and a swap costs 30–60s, so a
   * mixed 40-shot batch can burn more time swapping than generating.
   *
   * This reorders the QUEUE only. The shot list stays in story order.
   */
  /*
    Long jobs (videos, upscales, face fixes, mattes) yield to short jobs
    (stills, speech) within a lane so short work never starves behind a long
    backlog. Once VIDEO_WAIT_MS has passed since this lane last ran a long job
    (and since the oldest queued long job was created), one long job runs so
    backlogs still progress under a steady stream of short jobs.
  */
  private selectNextJob(db: Database.Database): QueueJob | undefined {
    // Routing and checkpoint decide the order. The graphs in params_json stay in SQLite until one job is chosen.
    const queued = (
      db
        .prepare(
          `SELECT id, type, backend_id, ${JOB_PROVIDER_SQL} AS provider,
          CASE WHEN json_valid(params_json) THEN json_object('routing', json_extract(params_json, '$.routing')) ELSE '{}' END AS params_json,
          CASE WHEN json_valid(params_json) THEN json_extract(params_json, '$.checkpoint') END AS checkpoint, created_at
        FROM jobs WHERE status = 'queued' ORDER BY created_at ASC`,
        )
        .all() as Array<{
        id: string;
        type: string;
        backend_id: string | null;
        provider: string | null;
        params_json: string;
        checkpoint: string | null;
        created_at: string;
      }>
    ).filter((row) => this.mine(row) && !this.heldElsewhere(row.id));

    if (queued.length === 0) return undefined;
    const load = (row: { id: string }) =>
      db.prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ? AND status = 'queued'`).get(row.id) as QueueJob | undefined;

    const strictOrder = getSetting("dispatch_strict_order", db) === "true";
    if (strictOrder) {
      const head = queued[0];
      const opState = deriveJobOperationalState(head, db);
      if (opState.paused) return undefined;
      return load(head);
    }

    const eligible = queued.filter((job) => {
      const opState = deriveJobOperationalState(job, db);
      return !opState.paused && opState.ready;
    });

    if (eligible.length === 0) {
      const head = queued[0];
      const headOp = deriveJobOperationalState(head, db);
      if (headOp.paused) {
        this.setBackendAvailability(false, undefined, undefined, headOp.reason, headOp.reason?.includes("FAL") ? "fal" : undefined);
      }
      return undefined;
    }

    const longJobs = eligible.filter((job) => LONG_JOB_TYPES.has(job.type));
    const shortJobs = eligible.filter((job) => !LONG_JOB_TYPES.has(job.type));
    const oldestLong = longJobs[0];
    let longWaited = false;
    if (oldestLong && shortJobs.length > 0) {
      const waitSince = Math.max(Date.parse(oldestLong.created_at), this.lastLongJobMs(db) ?? 0);
      longWaited = Date.now() - waitSince >= VIDEO_WAIT_MS;
    }
    const pool = longWaited ? [oldestLong] : shortJobs.length ? shortJobs : longJobs;

    if (!this.lastCheckpoint) return load(pool[0]);

    const sameCheckpoint = pool.find((job) => job.checkpoint === this.lastCheckpoint);

    return load(sameCheckpoint || pool[0]);
  }

  /**
   * Recover this lane's ComfyUI work from its recorded backend before dispatching anything
   * new. A running job in another lane, or held by a sibling slot, is theirs: it may be mid-flight there. Non-resumable executors fail explicitly rather than being purchased
   * twice; missing history alone is never permission to resubmit a prompt.
   */
  private async reconcileInFlight(db: Database.Database): Promise<boolean> {
    const running = (
      db
        .prepare(
          `SELECT ${JOB_COLUMNS}, ${JOB_PROVIDER_SQL} AS provider FROM jobs WHERE status = 'running'
        OR (status = 'canceled' AND remote_id IS NOT NULL) ORDER BY created_at, rowid`,
        )
        .all() as Array<QueueJob & { provider: string | null }>
    ).filter((row) => this.mine(row));

    let recovered = 0;
    for (const job of running) {
      // Taken one at a time: a job a sibling slot holds is in flight or recovering there, and one held here waits for this slot.
      if (!this.claim(job.id)) continue;
      recovered++;
      this.currentJobBilled = false;
      this.currentJobStartedMs = null;
      const local = localConnectionOf(job);
      if (local) this.usedLocal.add(local);
      const backend = job.backend_id ? getBackend(job.backend_id, db) : null;

      let jobProvider = backend?.kind;
      if (!jobProvider) {
        try {
          const r = JSON.parse(job.params_json)?.routing;
          if (r?.provider) jobProvider = r.provider;
        } catch {}
      }

      if (job.status === "running" && refusedOnFal(job.type, jobProvider)) {
        // Never asked after at FAL: these jobs have no FAL route any more.
        this.failJob(db, job, HOST_ONLY_REFUSAL);
        continue;
      }

      if (jobProvider === "runninghub") {
        if ((await recoverRunningHubRun(this, job, db)) === "hold") return true;
        continue;
      }

      if (jobProvider === "fal") {
        if ((await recoverFalRun(this, job, db)) === "hold") return true;
        continue;
      }

      /*
        What ComfyUI or a durable Modal call rendered (stills, takes, speech,
        music, sound) is collected below. Work on this machine is free, so it
        starts again, once: a job that was running at two stops in a row may be
        what stops Valryn. A canceled job of any type still owes its backend the
        cancel, so it goes on: left here it would hold its remote id, and the
        queue behind it, for good.
      */
      const collectable = ["image_generate", "video_generate", "audio_tts", "audio_generate"].includes(job.type);
      if (!collectable && job.status !== "canceled") {
        if (jobProvider === "local" && !wasInterrupted(db, job.id)) {
          // Its own ComfyUI prompt may still run there; the job queues another.
          if (backend && job.remote_id)
            await this.getClient(backend, db)
              .cancelPrompt(job.remote_id)
              .catch(() => undefined);
          db.prepare("UPDATE jobs SET result_json = ? WHERE id = ?").run(JSON.stringify({ interrupted: true }), job.id);
          this.requeue(db, job, "Valryn stopped while this job ran; it starts again.");
          continue;
        }
        this.failJob(
          db,
          job,
          jobProvider === "local"
            ? `Valryn stopped twice while this job ran, so it was not started a third time. Local work is free: queue it again${job.type === "video_upscale" ? "; an upscale picks up after its finished segments" : ""}.`
            : "The app restarted during this job. Its result cannot be recovered automatically; check the provider before retrying paid work.",
        );
        continue;
      }
      if (backend?.kind === "modal" && !job.remote_id && job.status === "running") {
        const found = await findInterruptedModalCall(this, job, backend, db);
        if (found === "hold") return true;
        if (found === "next") continue;
        job.remote_id = found?.callId ?? null;
      }
      if (!backend || !job.remote_id) {
        if (job.status === "canceled") {
          db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ?").run(job.id);
        } else {
          this.failJob(db, job, "The interrupted job has no recoverable backend/prompt ID. Check the original backend before retrying.");
        }
        continue;
      }

      if (backend.kind === "modal") {
        if ((await recoverModalRun(this, job as QueueJob & { remote_id: string }, backend, db)) === "hold") return true;
        continue;
      }

      if ((await recoverComfyRun(this, job as QueueJob & { remote_id: string }, backend, db)) === "hold") return true;
    }
    return recovered > 0;
  }

  // -------------------------------------------------------------------------
  // Job state transitions
  // -------------------------------------------------------------------------

  public requeue(db: Database.Database, job: QueueJob, reason: string) {
    if (!this.isLive(db, job)) return;
    db.prepare("UPDATE jobs SET status = 'queued', remote_id = NULL, started_at = NULL, progress = 0, error = ? WHERE id = ?").run(
      reason,
      job.id,
    );
    this.notify({ jobId: job.id, status: "queued", progress: 0, error: reason });
  }

  public failJob(db: Database.Database, job: QueueJob, message: string) {
    if (!this.isLive(db, job)) return;
    // Job errors are returned by list_jobs and the queue; a provider's text may echo a credential.
    message = redactSecrets(message);
    // A failed job still burned GPU seconds; recording them is the difference
    // between a cost view and a success-only highlight reel.
    const failedAt = new Date().toISOString();
    db.prepare("UPDATE jobs SET status = 'failed', error = ?, finished_at = ?, exec_ms = ? WHERE id = ?").run(
      message,
      failedAt,
      this.elapsedJobMs(),
      job.id,
    );
    this.touchActivity();
    // The job keeps the whole message, command line included; the log shows what the program said.
    logError("queue", `${job.type} failed`, toolFailure(message));

    /*
      A failure keeps both lines, and that is not an inconsistency with the
      merge above. The two carry different levels: the error belongs in the
      error filter and the cost belongs in the ledger, and folding one into the
      other would drop it out of whichever filter it lost. A failed job still
      burned the seconds, and is exactly the case where knowing that matters.
    */
    const failedExecMs = this.elapsedJobMs();
    if (jobProvider(job) === "modal") {
      logModalJobCost(db, job, "failed");
    } else if (jobProvider(job) === "runninghub") {
      logRunningHubJobCost(db, job, "failed");
    } else if (this.currentJobFalCost) {
      logCost(
        {
          system: "fal",
          kind: costKind(job.type),
          status: "failed",
          usd: null,
          render_s: failedExecMs === null ? undefined : failedExecMs / 1000,
          job_id: job.id,
          request_id: requestIdOf(db, job),
          formula: `Price if charged: ${this.currentJobFalCost.details}`,
          project_id: job.project_id,
          shot_id: jobShotId(job),
        },
        `${jobLabel(job.type)} failed · cost unavailable`,
        job.id,
      );
      this.currentJobFalCost = null;
    } else if ((job.type === "video_generate" || job.type === "image_generate") && jobProvider(job) === "local") {
      logCost(
        {
          system: "local",
          kind: costKind(job.type),
          status: "failed",
          usd: 0,
          basis: "measured",
          render_s: failedExecMs === null ? undefined : failedExecMs / 1000,
          job_id: job.id,
          request_id: requestIdOf(db, job),
          project_id: job.project_id,
          shot_id: jobShotId(job),
        },
        `${jobLabel(job.type)} failed · free`,
        job.id,
      );
    }
    this.beginIdle(job);
    this.notify({ jobId: job.id, status: "failed", progress: 0, error: message });
  }

  /** Wall time the in-flight job has been running, in ms. */
  private elapsedJobMs(): number | null {
    if (this.currentJobStartedMs === null) return null;
    return Math.max(0, Date.now() - this.currentJobStartedMs);
  }

  public finishJob(db: Database.Database, job: QueueJob, status: "done" | "canceled") {
    if (!this.isLive(db, job)) throw new JobCanceledError();
    // This slot's clock, price and idle stretch belong to the job it holds, never to another one ended through it.
    const own = this.holds(job.id);
    const finishedAt = new Date().toISOString();
    const changed = db
      .prepare("UPDATE jobs SET status = ?, progress = ?, finished_at = ?, exec_ms = ? WHERE id = ? AND status IN ('queued', 'running')")
      .run(status, status === "done" ? 1 : 0, finishedAt, own ? this.elapsedJobMs() : null, job.id);
    if (!changed.changes) throw new JobCanceledError();
    // Any terminal job means a container was awake just now, which is how
    // container warmth is inferred without a probe that would wake it.
    this.touchActivity();
    /*
      One event, one line.

      What a job cost and the fact that it finished are the same event - they
      were logged from here twice, a tick apart, under two sources, saying the
      same thing about the same id. Where there is money to report the cost line
      carries the completion; where there is not - a cancel, or a local ComfyUI
      that bills electricity rather than dollars - the queue line stands alone.
    */
    const execMs = own ? this.elapsedJobMs() : null;
    const falCost = own ? this.currentJobFalCost : null;
    if (jobProvider(job) === "modal" && status === "done") {
      logModalJobCost(db, job, "done");
    } else if (jobProvider(job) === "runninghub" && status === "done") {
      logRunningHubJobCost(db, job, "done");
    } else if (falCost && status === "done") {
      db.prepare("UPDATE jobs SET cost_usd = ?, cost_basis = 'estimated' WHERE id = ?").run(falCost.usd, job.id);
      // FAL bills whole seconds, so the per-second figure uses the billed clip.
      const clip = clipSecondsOf(job);
      logCost(
        {
          system: "fal",
          kind: costKind(job.type),
          status: "done",
          usd: falCost.usd,
          basis: falCost.usd === null ? null : "estimated",
          clip_s: clip === null ? undefined : clampDuration(clip),
          render_s: execMs === null ? undefined : execMs / 1000,
          job_id: job.id,
          request_id: requestIdOf(db, job),
          formula: falCost.details,
          project_id: job.project_id,
          shot_id: jobShotId(job),
        },
        jobCostTitle(jobLabel(job.type), falCost.usd, clip === null ? null : clampDuration(clip)),
        `FAL.AI ${falCost.details} · ${job.id}`,
      );
    } else if (status === "done" && (job.type === "video_generate" || job.type === "image_generate") && jobProvider(job) === "local") {
      logCost(
        {
          system: "local",
          kind: costKind(job.type),
          status: "done",
          usd: 0,
          basis: "measured",
          clip_s: clipSecondsOf(job) ?? undefined,
          render_s: execMs === null ? undefined : execMs / 1000,
          job_id: job.id,
          request_id: requestIdOf(db, job),
          project_id: job.project_id,
          shot_id: jobShotId(job),
        },
        `${jobLabel(job.type)} · free`,
        job.id,
      );
    } else {
      logInfo("queue", `${job.type} ${status}`, job.id);
    }
    // A canceled FAL job's price must not carry over to the next job.
    if (own) this.currentJobFalCost = null;
    if (own) this.beginIdle(job);
    // What it landed is heard on the transcribe lane now, beside the work still queued (auto-transcribe.ts).
    if (status === "done" && transcribesOnLanding(job)) {
      this.track(transcribeLanded(db, job).catch(() => null));
    }
  }

  /**
   * Cancel every queued and running job, optionally within one project.
   * Queued jobs go first, so the serial slot a running cancellation frees is
   * never handed to work that is about to be canceled. Returns the ids canceled.
   */
  public async cancelAll(projectId?: string | null): Promise<string[]> {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT id FROM jobs WHERE status IN ('queued', 'running') ${projectId ? "AND project_id = ?" : ""}
       ORDER BY CASE status WHEN 'queued' THEN 0 ELSE 1 END, created_at`,
      )
      .all(...(projectId ? [projectId] : [])) as Array<{ id: string }>;
    const canceled: string[] = [];
    for (const { id } of rows) {
      if (await this.cancelJob(id)) canceled.push(id);
    }
    return canceled;
  }

  /**
   * Cancel a job. A slot holds at most one job, so an in-flight cancel is a
   * single interrupt at its backend; anything else is a queue-local state change.
   */
  public async cancelJob(jobId: string): Promise<boolean> {
    const db = getDb();
    const job = db.prepare(`SELECT ${JOB_COLUMNS}, ${JOB_PROVIDER_SQL} AS provider FROM jobs WHERE id = ?`).get(jobId) as
      (QueueJob & { provider: string | null }) | undefined;
    if (!job || !["queued", "running"].includes(job.status)) return false;
    // The lane running the job holds its download and suppresses its late events.
    if (this.lanes.length) return this.laneFor(job).cancelJob(jobId);

    /*
      A queued job is only a row. It goes through no slot's bookkeeping: the
      slot this lands on may be running another job, whose price, clock and
      idle stretch are not this one's.
    */
    if (job.status === "queued") {
      const changed = db
        .prepare("UPDATE jobs SET status = 'canceled', progress = 0, finished_at = ? WHERE id = ? AND status = 'queued'")
        .run(new Date().toISOString(), jobId);
      if (!changed.changes) return false;
      this.cancelRequested.add(jobId);
      logInfo("queue", `${job.type} canceled`, job.id);
      this.notify({ jobId, status: "canceled", progress: 0 });
      return true;
    }

    this.cancelRequested.add(jobId);
    this.downloads.get(jobId)?.abort();
    try {
      this.finishJob(db, job, "canceled");
    } catch (error) {
      // It finished, failed or was canceled elsewhere since it was read.
      if (error instanceof JobCanceledError) return false;
      throw error;
    }
    this.notify({ jobId, status: "canceled", progress: 0 });

    if (job.status === "running") {
      // The in-flight loop checks durable state and keeps the serial slot
      // until the original backend confirms the prompt is no longer executing.
      const backend = job.backend_id ? getBackend(job.backend_id, db) : null;
      let provider = backend?.kind;
      if (!provider) {
        try {
          provider = JSON.parse(job.params_json)?.routing?.provider;
        } catch {}
      }

      if (provider === "runninghub" && job.remote_id) {
        const key = runningHubApiKey(db);
        // Without a key the task id stays, and recovery sends the cancel once one is saved.
        if (key) await cancelRunningHubTask(this, new RunningHubClient(key), job, job.remote_id, db);
      } else if (backend?.kind === "modal" && job.remote_id) {
        try {
          await cancelModalCall(this.getModalJobClient(backend, db), job.id, job.remote_id);
          db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ? AND status = 'canceled'").run(job.id);
        } catch (err) {
          console.error("Modal Function cancellation failed:", err);
        }
      } else if (backend && backend.kind !== "fal" && job.remote_id) {
        try {
          await this.getClient(backend, db).cancelPrompt(job.remote_id);
        } catch (err) {
          console.error("Interrupt failed:", err);
        }
      } else if ((backend?.kind === "fal" || provider === "fal") && job.remote_id) {
        try {
          const falKey = resolveFalApiKey(db);
          if (falKey) {
            let params: any = {};
            try {
              params = JSON.parse(job.params_json);
            } catch {}
            await cancelFalJob(falEndpointOf(job.type, params), job.remote_id, falKey);
            db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ? AND status = 'canceled'").run(job.id);
          }
        } catch (err) {
          console.error("FAL cancel failed:", err);
          // Retain remote_id on failure so reconcileInFlight can retry
        }
      }
    }

    return true;
  }

  public isLive(db: Database.Database, job: QueueJob): boolean {
    const row = db.prepare("SELECT status FROM jobs WHERE id = ?").get(job.id) as { status: string } | undefined;
    return !!row && (row.status === "queued" || row.status === "running");
  }

  public async download<T>(job: QueueJob, db: Database.Database, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertLive(db, job);
    const controller = new AbortController();
    this.downloads.set(job.id, controller);
    const timer = setInterval(() => {
      if (!this.isLive(db, job)) controller.abort();
    }, 500);
    try {
      return await operation(controller.signal);
    } finally {
      clearInterval(timer);
      this.downloads.delete(job.id);
    }
  }

  public assertLive(db: Database.Database, job: QueueJob): void {
    if (!this.isLive(db, job)) throw new JobCanceledError();
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  /** When the Modal releases owed were last retried. */
  public lastReleaseRetryAt = 0;

  /** A FAL job, with every file it names hashed once, streamed, before its checks run. */
  private processFalJob(job: QueueJob, db: Database.Database, backendId: string | null, falKey: string) {
    return withFingerprints(jobInputFiles(job), () => runFalJob(this, job, db, backendId, falKey));
  }

  /** A ComfyUI or Modal job, with every file it names hashed once, streamed, before its checks run. */
  private processJob(job: QueueJob, db: Database.Database, client: ComfyClient, backendId: string, backendKind: "modal" | "local") {
    return withFingerprints(jobInputFiles(job), () => runComfyJob(this, job, db, client, backendId, backendKind));
  }

  private processRunningHubJob(job: QueueJob, db: Database.Database, client: RunningHubClient) {
    return withFingerprints(jobInputFiles(job), () => runRunningHubJob(this, job, db, client));
  }

  private processAssembleJob(job: QueueJob, db: Database.Database) {
    return processAssembleJob(this, job, db);
  }

  public runDurableModalJob(job: QueueJob, graph: Record<string, any>, backend: { url: string }, db: Database.Database) {
    return runDurableModalJob(this, job, graph, backend, db);
  }

  public uploadGraphInputs(graph: Record<string, any>, client: ComfyClient, job: QueueJob, db: Database.Database) {
    return uploadGraphInputs(this, graph, client, job, db);
  }

  public awaitCompletion(job: QueueJob, client: ComfyClient, promptId: string, clientId: string, db: Database.Database) {
    return awaitCompletion(this, job, client, promptId, clientId, db);
  }

  public handleJobOutputs(job: QueueJob, outputs: Record<string, any>, client: ComfyOutputClient, db: Database.Database) {
    return handleJobOutputs(this, job, outputs, client, db);
  }

  public insertGeneration(db: Database.Database, job: QueueJob, params: any, relativePath: string, hasAudio: boolean) {
    return insertGeneration(this, db, job, params, relativePath, hasAudio);
  }
}

// Global singleton worker.
/*
  Pinned to globalThis, and this one matters more than it looks.

  Next bundles route handlers separately, so a module-scoped singleton is
  created once per bundle. Two sets of lane workers would each run their own
  1.5s poll against the same SQLite queue and could claim the same job — the
  one-in-flight-per-lane guarantee this whole design rests on is a property of
  there being exactly ONE worker per lane.

  The cost of that, and it catches people every time: the pinned INSTANCE
  survives HMR, so its methods are the ones from the bundle that created it.
  Editing this file in a running dev server changes nothing until the server is
  restarted — the code reloads, the object does not. If a change here appears to
  do nothing, restart `npm run dev` before believing it.
*/
declare global {
  // eslint-disable-next-line no-var
  var __valrynQueueWorker: JobQueueWorker | undefined;
}

export function getQueueWorker(): JobQueueWorker {
  if (!globalThis.__valrynQueueWorker) {
    globalThis.__valrynQueueWorker = JobQueueWorker.withLanes();
    if (!process.env.VITEST && process.env.NODE_ENV !== "test") startAutoUpdateCheck(getDb());
  }
  return globalThis.__valrynQueueWorker;
}

/** The server's worker if it runs, without creating one. */
export function runningQueueWorker(): JobQueueWorker | undefined {
  return globalThis.__valrynQueueWorker;
}

/** When the running worker was created, without creating one. */
export function queueWorkerCreatedAt(): number | null {
  return globalThis.__valrynQueueWorker?.createdAtMs ?? null;
}

export function queueJob(
  jobData: {
    project_id: string;
    type: QueueJob["type"];
    params: any;
    backend_id?: string | null;
  },
  db?: Database.Database,
  options?: { notify?: boolean; id?: string },
): string {
  const targetDb = db || getDb();
  const id = options?.id ?? crypto.randomUUID();
  const now = new Date().toISOString();

  const rawBackendId = jobData.backend_id !== undefined ? jobData.backend_id : jobData.params?.routing?.connection_id || null;

  let backendId: string | null = null;
  if (rawBackendId) {
    const exists = targetDb.prepare("SELECT 1 FROM backends WHERE id = ?").get(rawBackendId);
    if (exists) {
      backendId = rawBackendId;
    }
  }

  targetDb
    .prepare(
      `INSERT INTO jobs (id, project_id, backend_id, type, status, params_json, progress, created_at)
       VALUES (?, ?, ?, ?, 'queued', ?, 0, ?)`,
    )
    .run(id, jobData.project_id, backendId, jobData.type, JSON.stringify(jobData.params), now);

  if (options?.notify !== false) {
    const worker = getQueueWorker();
    worker.notify({
      jobId: id,
      projectId: jobData.project_id,
      type: jobData.type,
      status: "queued",
      progress: 0,
    });

    worker.tick().catch((err) => console.error("Queue tick error:", err));
  }

  return id;
}
