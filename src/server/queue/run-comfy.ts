import path from "path";
import crypto from "crypto";
import WebSocket from "ws";
import fs from "fs";
import type Database from "better-sqlite3";
import { withKitchenAttention } from "../comfy/attention";
import { ComfyTimeoutError, type ComfyClient } from "../comfy/client";
import { comfyHistoryError } from "../comfy/history-error";
import { assertGraphRunnable, PreflightError } from "../comfy/preflight";
import { getBackend } from "../db/accessors/backends";
import { logError, logWarn } from "../logs";
import { FOLDER_MEDIA_PREFIX, resolveProjectMediaPath } from "../media/paths";
import { computeFileFingerprint, validateSnapshotInputs, type GenerationSnapshot } from "../prompt/snapshot";
import type { ProviderKind } from "../providers/connections";
import { validateImageFingerprints, validateWorkerDispatch } from "./dispatch-rules";
import { JobCanceledError, type Recovery, type WorkerContext } from "./job-context";
import { resolveGraphInputPath } from "./job-inputs";
import type { QueueJob } from "./job-types";
import { isMediaJob } from "./media-jobs";
import { partitionNodeOutput } from "./outputs";
import { processAssembleJob, processMediaJob } from "./run-local";
import { ModalOutputPending, releaseModalOutputs } from "./run-modal";
import { outputIsGone } from "./output-gone";
import { MODAL_INSTRUMENTAL_REFUSAL, plannedYuE2Score, yue2RenderGraph, yue2ScoreRecord } from "./yue2-instrumental";

const LOCAL_COMFY_MAX_EXECUTION_TIME_MS = 30 * 60 * 1000;
/** How long a local ComfyUI may stay unreachable mid-prompt before the job fails as lost. One that is only slow to answer is waited for. */
const LOCAL_COMFY_LOST_MS = 60 * 1000;

export async function runComfyJob(
  worker: WorkerContext,
  job: QueueJob,
  db: Database.Database,
  client: ComfyClient,
  backendId: string,
  backendKind: "modal" | "local",
) {
  if (job.type === "assemble") {
    return processAssembleJob(worker, job, db);
  }
  if (isMediaJob(job.type)) {
    return processMediaJob(worker, job, db);
  }
  const now = new Date().toISOString();
  /*
    The wake belongs to the job that triggered it, and to that job only.
    Clearing it afterwards is what keeps a warm second job in a batch from
    being charged for a cold start it did not cause — which would make batches
    look linearly expensive when their whole point is amortising the boot.
  */
  db.prepare("UPDATE jobs SET status = 'running', backend_id = ?, started_at = ?, wake_ms = ?, error = NULL WHERE id = ?").run(
    backendId,
    now,
    worker.lastWakeMs,
    job.id,
  );
  worker.lastWakeMs = null;
  worker.currentJobStartedMs = Date.now();
  worker.notify({ jobId: job.id, status: "running", progress: 0.02 });

  const params = JSON.parse(job.params_json);

  try {
    validateWorkerDispatch(job.type, params, backendKind);
    validateImageFingerprints(job, params);
    if (params.snapshot) {
      validateSnapshotInputs(params.snapshot as GenerationSnapshot, job.project_id);
    }
    if (!params.promptGraph || typeof params.promptGraph !== "object") {
      throw new Error("Job has no ComfyUI graph. This is a bug in the dispatcher, not a backend problem.");
    }
    // The attention RunningHub runs too, chosen in the graph rather than by ComfyUI's launch flags.
    params.promptGraph = withKitchenAttention(params.promptGraph);

    if (backendKind === "modal") {
      const backend = getBackend(backendId, db);
      if (!backend) throw new Error("The queued Modal backend no longer exists.");
      // One durable call per job: the planner alone would land as the music. Refused before anything is sent.
      if (params.yue2_instrumental) throw new Error(MODAL_INSTRUMENTAL_REFUSAL);
      const durable = await worker.runDurableModalJob(job, params.promptGraph, backend, db);
      if (durable === null) return;
      if (params.checkpoint) worker.lastCheckpoint = params.checkpoint;
      await worker.handleJobOutputs(job, durable.outputs, durable.client, db);
      worker.finishJob(db, job, "done");
      worker.notify({ jobId: job.id, status: "done", progress: 1 });
      await releaseModalOutputs(worker, worker.getModalJobClient(backend, db), job, db);
      return;
    }

    // Upload local reference files into ComfyUI's input dir, rewriting the
    // graph to the names ComfyUI gave them back.
    await worker.uploadGraphInputs(params.promptGraph, client, job, db);
    worker.assertLive(db, job);

    // Preflight with /object_info before queueing: a named error beats a 400.
    await assertGraphRunnable(params.promptGraph, client);
    worker.assertLive(db, job);

    const clientId = `valryn_${crypto.randomUUID().slice(0, 8)}`;
    const promptResult = await client.queuePrompt(params.promptGraph, clientId);

    if (promptResult.node_errors && Object.keys(promptResult.node_errors).length > 0) {
      throw new Error(`ComfyUI rejected the graph: ${JSON.stringify(promptResult.node_errors)}`);
    }

    const promptId = promptResult.prompt_id;
    db.prepare("UPDATE jobs SET remote_id = ? WHERE id = ?").run(promptId, job.id);
    if (params.checkpoint) worker.lastCheckpoint = params.checkpoint;

    let outputs = await worker.awaitCompletion(job, client, promptId, clientId, db);
    if (outputs === null) return; // canceled
    if (params.yue2_instrumental) {
      outputs = await renderYuE2Instrumental(worker, job, client, outputs, params, db);
      if (outputs === null) return; // canceled
    }

    await worker.handleJobOutputs(job, outputs, client, db);
    worker.finishJob(db, job, "done");
    worker.notify({ jobId: job.id, status: "done", progress: 1 });
  } catch (err: any) {
    if (err instanceof ModalOutputPending && worker.isLive(db, job)) {
      // The render is paid for and kept on the Volume; reconcileInFlight fetches it on a later tick.
      logWarn("modal", `Output of job ${job.id} could not be fetched; it will be fetched again`, err.message);
      worker.setBackendAvailability(false, undefined, undefined, `Recovery paused: ${err.message}`, backendKind);
      return;
    }
    if (err instanceof PreflightError) {
      console.error(`Job ${job.id} failed preflight:`, err.issues);
    } else {
      console.error(`Job ${job.id} failed:`, err);
    }
    worker.failJob(db, job, err.message);
  }
}

/**
 * The second prompt of a Local YuE2 instrumental: the planner's score with its
 * Vocal notes moved to Ins, recorded on the job before the music is queued so
 * a restart mid-render still lands the take with both scores.
 */
async function renderYuE2Instrumental(
  worker: WorkerContext,
  job: QueueJob,
  client: ComfyClient,
  planOutputs: Record<string, any>,
  params: any,
  db: Database.Database,
) {
  const planned = plannedYuE2Score(planOutputs);
  if (!planned) throw new Error("YuE2's planner returned no score, so there is nothing to render. Queue it again.");
  const record = yue2ScoreRecord(planned);
  worker.assertLive(db, job);
  db.prepare("UPDATE jobs SET result_json = ? WHERE id = ?").run(JSON.stringify({ yue2_score: record }), job.id);
  const graph = yue2RenderGraph(params, record);
  await assertGraphRunnable(graph, client);
  worker.assertLive(db, job);
  const clientId = `valryn_${crypto.randomUUID().slice(0, 8)}`;
  const queued = await client.queuePrompt(graph, clientId);
  if (queued.node_errors && Object.keys(queued.node_errors).length > 0) {
    throw new Error(`ComfyUI rejected the graph: ${JSON.stringify(queued.node_errors)}`);
  }
  db.prepare("UPDATE jobs SET remote_id = ? WHERE id = ?").run(queued.prompt_id, job.id);
  return worker.awaitCompletion(job, client, queued.prompt_id, clientId, db);
}

export async function uploadGraphInputs(
  worker: WorkerContext,
  graph: Record<string, any>,
  client: ComfyClient,
  job: QueueJob,
  db: Database.Database,
) {
  let snapshot: GenerationSnapshot | undefined;
  try {
    snapshot = JSON.parse(job.params_json)?.snapshot;
  } catch {}

  for (const node of Object.values(graph) as any[]) {
    const inputKey =
      node?.class_type === "LoadImage"
        ? "image"
        : node?.class_type === "LoadAudio"
          ? "audio"
          : node?.class_type === "LoadVideo"
            ? "file"
            : null;
    if (!inputKey || !node.inputs?.[inputKey]) continue;

    const value = String(node.inputs[inputKey]);
    const localPath = resolveGraphInputPath(value, job.project_id);

    if (!localPath) {
      throw new Error(`Reference file does not belong to this project: ${value}`);
    }
    if (!fs.existsSync(localPath)) {
      throw new Error(`Reference file is missing on disk: ${value}`);
    }

    if (snapshot) {
      let expectedFingerprint: string | null | undefined;
      let isAnchor = false;

      const matched = snapshot.media.references.find(
        (r) => r.file_path === value || (localPath && resolveProjectMediaPath(r.file_path, job.project_id) === localPath),
      );
      if (matched?.fingerprint) {
        expectedFingerprint = matched.fingerprint;
      }

      const guideAudio = snapshot.media.guide_audio;
      const guideAudioResolved = guideAudio ? resolveProjectMediaPath(guideAudio.file_path, job.project_id) : null;
      if (guideAudio && (guideAudio.file_path === value || (guideAudioResolved && guideAudioResolved === localPath))) {
        expectedFingerprint = guideAudio.fingerprint;
      }

      if (!expectedFingerprint && snapshot.media.frame_anchors) {
        const startAnchor = snapshot.media.frame_anchors.start;
        const endAnchor = snapshot.media.frame_anchors.end;

        const startResolved = startAnchor ? resolveProjectMediaPath(startAnchor, job.project_id) : null;
        const endResolved = endAnchor ? resolveProjectMediaPath(endAnchor, job.project_id) : null;

        if (
          (startAnchor && (startAnchor === value || path.basename(startAnchor) === value)) ||
          (startResolved && localPath === startResolved)
        ) {
          expectedFingerprint = snapshot.media.frame_anchors.start_fingerprint;
          isAnchor = true;
        } else if (
          (endAnchor && (endAnchor === value || path.basename(endAnchor) === value)) ||
          (endResolved && localPath === endResolved)
        ) {
          expectedFingerprint = snapshot.media.frame_anchors.end_fingerprint;
          isAnchor = true;
        }
      }

      if (expectedFingerprint) {
        const currentFp = computeFileFingerprint(localPath);
        if (currentFp !== expectedFingerprint) {
          throw new Error(
            isAnchor ? `Frame anchor was modified after enqueue: ${value}` : `Reference file was modified after enqueue: ${value}`,
          );
        }
      }
    }

    // Folder files repeat names across assets (every sheet is `sheet-01.png`),
    // and ComfyUI's input folder is flat, so they upload under their content hash.
    const uploadName = value.startsWith(FOLDER_MEDIA_PREFIX)
      ? `${computeFileFingerprint(localPath) ?? crypto.randomUUID()}${path.extname(localPath).toLowerCase()}`
      : path.basename(localPath);
    const uploadRes = await worker.download(job, db, (signal) => client.uploadImageFile(localPath, uploadName, "valryn", true, signal));
    node.inputs[inputKey] = uploadRes.subfolder ? `${uploadRes.subfolder}/${uploadRes.name}` : uploadRes.name;
  }
}

/**
 * Progress comes over the ComfyUI WebSocket and is relayed to the browser via
 * SSE. /history remains authoritative for the result — the socket is only how
 * we learn about steps while a 100–150s sample runs.
 */
export function awaitCompletion(
  worker: WorkerContext,
  job: QueueJob,
  client: ComfyClient,
  promptId: string,
  clientId: string,
  db: Database.Database,
): Promise<Record<string, any> | null> {
  return new Promise((resolve, reject) => {
    let socket: WebSocket | null = null;
    let settled = false;
    let pollTimer: NodeJS.Timeout | null = null;
    let hardTimeout: NodeJS.Timeout | null = null;
    const MAX_EXECUTION_TIME_MS = LOCAL_COMFY_MAX_EXECUTION_TIME_MS;
    let lastProgress = 0.02;

    const cleanup = () => {
      if (pollTimer) clearInterval(pollTimer);
      if (hardTimeout) clearTimeout(hardTimeout);
      try {
        socket?.close();
      } catch {}
    };

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    try {
      socket = client.openProgressSocket(clientId);

      socket.on("message", (raw: any, isBinary: boolean) => {
        // ComfyUI sends preview images as binary frames; only JSON matters here.
        if (isBinary) return;
        let message: any;
        try {
          message = JSON.parse(raw.toString());
        } catch {
          return;
        }

        if (message.type === "progress" && message.data) {
          const { value, max } = message.data;
          if (typeof value === "number" && typeof max === "number" && max > 0) {
            const wsProgress = Math.min(0.98, value / max);
            if (wsProgress > lastProgress) {
              lastProgress = wsProgress;
              db.prepare("UPDATE jobs SET progress = ? WHERE id = ?").run(lastProgress, job.id);
              worker.notify({
                jobId: job.id,
                status: "running",
                progress: lastProgress,
                step: value,
                totalSteps: max,
              });
            }
          }
          return;
        }

        /*
          ComfyUI narrates itself over this socket, and until now everything
          except `progress` was dropped. Node-level failures and the name of
          the node being executed are exactly what you need when a graph dies
          three minutes into a render, so they go to the log.
        */
        if (message.type === "execution_error" && message.data) {
          const d = message.data;
          logError(
            "comfy",
            `Node failed: ${d.node_type || d.node_id || "unknown"}`,
            [d.exception_type, d.exception_message].filter(Boolean).join(": "),
          );
          return;
        }

        if (message.type === "execution_interrupted") {
          logWarn("comfy", "Execution interrupted by the backend");
          return;
        }

        /*
          Event-Driven Completion: When ComfyUI finishes a node output or completes
          the full prompt graph (executing: null), poll /history immediately
          rather than waiting for the next periodic heartbeat.
        */
        if (
          message.type === "executed" ||
          (message.type === "executing" && message.data?.node === null && message.data?.prompt_id === promptId)
        ) {
          poll();
        }
      });

      socket.on("error", (err: any) => {
        // The poll below is the fallback; a dead socket is not a dead job.
        logWarn("comfy", "Progress socket dropped; falling back to polling", err?.message);
      });
    } catch {
      socket = null;
    }

    let polling = false;
    let missingFromQueueCount = 0;
    /*
      A local ComfyUI keeps no queue across a restart, so a process that died
      mid-prompt took the prompt with it. A short drop pauses the job; one
      that outlasts LOCAL_COMFY_LOST_MS fails it, instead of holding the job
      at its last progress and the queue behind it until ComfyUI returns.
      A request that times out is no such drop: a busy ComfyUI goes silent for
      minutes and still finishes, so only the execution limit ends that wait.
    */
    let unreachableSince: number | null = null;
    let lostContact = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      try {
        if (!worker.isLive(db, job)) {
          await client.cancelPrompt(promptId);
          if (await client.hasQueuedPrompt(promptId)) return;
          db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ? AND status = 'canceled'").run(job.id);
          settle(() => resolve(null));
          return;
        }
        const history = await client.getHistory(promptId);
        unreachableSince = null;
        if (lostContact) {
          lostContact = false;
          worker.setBackendAvailability(true);
        }
        const entry = history[promptId];
        if (!entry) {
          // Prompt not in history. Check if it is still executing or queued on the backend.
          // If the backend restarted/crashed, ComfyUI boots clean and the prompt is lost.
          try {
            const inQueue = await client.hasQueuedPrompt(promptId);
            if (!inQueue) {
              missingFromQueueCount++;
              if (missingFromQueueCount >= 3) {
                settle(() =>
                  reject(
                    new Error(
                      "Backend lost prompt execution — prompt is neither executing, queued, nor in history (container likely restarted or crashed)",
                    ),
                  ),
                );
                return;
              }
            } else {
              missingFromQueueCount = 0;
            }
          } catch {
            // Ignore transient backend network glitch
          }
          return;
        }
        missingFromQueueCount = 0;

        if (entry.status?.status_str === "error") {
          settle(() => reject(new Error(comfyHistoryError(entry))));
          return;
        }

        if (entry.outputs && Object.keys(entry.outputs).length > 0) {
          settle(() => resolve(entry.outputs));
        } else if (finishedEmpty(entry)) {
          settle(() => reject(new Error(NO_OUTPUT)));
        }
      } catch (err: any) {
        lostContact = true;
        if (err instanceof ComfyTimeoutError) {
          unreachableSince = null;
          worker.setBackendAvailability(false, undefined, undefined, "ComfyUI is busy and not answering; waiting for it to finish.");
          return;
        }
        // A transient backend drop pauses us; it does not fail the job.
        worker.setBackendAvailability(false, undefined, undefined, `Lost contact with the backend: ${err.message}`);
        unreachableSince ??= Date.now();
        if (Date.now() - unreachableSince >= LOCAL_COMFY_LOST_MS) {
          settle(() =>
            reject(
              new Error(
                `ComfyUI could not be reached for ${Math.round(LOCAL_COMFY_LOST_MS / 1000)}s during this job; it most likely crashed (see its console). Restart ComfyUI, then generate again.`,
              ),
            ),
          );
        }
      } finally {
        polling = false;
      }
    };

    // 5-second resilient fallback poll (event-driven completion via WebSocket is primary)
    pollTimer = setInterval(poll, 5000);
    hardTimeout = setTimeout(async () => {
      try {
        await client.cancelPrompt(promptId);
      } catch (err: any) {
        logWarn("comfy", "Could not confirm timed-out prompt cancellation", err?.message);
      } finally {
        settle(() =>
          reject(
            new Error(
              `Job exceeded maximum allowed execution time (${Math.round(MAX_EXECUTION_TIME_MS / 60000)}m) and was canceled to protect backend spend.`,
            ),
          ),
        );
      }
    }, MAX_EXECUTION_TIME_MS);
    poll();
  });
}

const NO_OUTPUT = "ComfyUI finished this job without saving a file. Check its console, then generate again.";

/** ComfyUI writes a prompt's history once, when it ends: a success with no outputs never gains any. */
function finishedEmpty(entry: any): boolean {
  return entry?.status?.status_str === "success" && entry.status.completed === true && !Object.keys(entry.outputs ?? {}).length;
}

/** Ask a ComfyUI after an interrupted job: send its owed cancel, collect what finished, or queue a lost prompt again. */
export async function recoverComfyRun(
  worker: WorkerContext,
  job: QueueJob & { remote_id: string },
  backend: { url: string; name: string; kind: ProviderKind },
  db: Database.Database,
): Promise<Recovery> {
  try {
    const client = worker.getClient(backend, db);
    if (job.status === "canceled") {
      await client.cancelPrompt(job.remote_id);
      if (await client.hasQueuedPrompt(job.remote_id)) return "hold";
      db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ? AND status = 'canceled'").run(job.id);
      worker.cancelRequested.delete(job.id);
      return "next";
    }
    const history = await client.getHistory(job.remote_id);
    const entry = history[job.remote_id];

    if (entry?.status?.status_str === "error") {
      worker.failJob(db, job, `${comfyHistoryError(entry)} (reported while the app was disconnected)`);
    } else if (finishedEmpty(entry)) {
      worker.failJob(db, job, NO_OUTPUT);
    } else if (entry?.outputs && Object.keys(entry.outputs).length > 0 && isYuE2Plan(job, entry.outputs)) {
      // The planner finished but its music was never queued. Local work is free.
      worker.requeue(db, job, "Valryn stopped between YuE2's plan and its music; queued again.");
    } else if (entry?.outputs && Object.keys(entry.outputs).length > 0) {
      const stored = db.prepare("SELECT 1 FROM jobs WHERE id = ? AND output_path IS NOT NULL").get(job.id);
      if (!stored) await worker.handleJobOutputs(job, entry.outputs, client, db);
      worker.finishJob(db, job, "done");
      worker.notify({ jobId: job.id, status: "done", progress: 1 });
    } else if (await client.hasQueuedPrompt(job.remote_id)) {
      worker.setBackendAvailability(true, backend.name, backend.url, undefined, backend.kind);
      return "hold";
    } else {
      // Completion may race the queue read. Recheck before declaring absence.
      const latest = await client.getHistory(job.remote_id);
      if (latest[job.remote_id]) return "hold";
      worker.requeue(db, job, "The original backend confirms the prompt is no longer queued or running.");
    }
  } catch (err: any) {
    if (err instanceof JobCanceledError) return "hold";
    if (outputIsGone(job.id, err, 0)) {
      worker.failJob(db, job, `ComfyUI finished this job but no longer has its file: ${err.message} Generate it again.`);
      return "next";
    }
    worker.setBackendAvailability(false, backend.name, backend.url, `Recovery paused: ${err.message}`, backend.kind);
    return "hold";
  }
  return "next";
}

/** Whether a YuE2 instrumental's recorded prompt is its plan, which saved a score and no audio. */
function isYuE2Plan(job: QueueJob, outputs: Record<string, any>): boolean {
  let params: any = {};
  try {
    params = JSON.parse(job.params_json || "{}");
  } catch {
    return false;
  }
  return !!params.yue2_instrumental && Object.values(outputs).every((nodeOutput) => partitionNodeOutput(nodeOutput).audios.length === 0);
}
