"use client";

import { useState, useEffect } from "react";
// ops.ts reads queue events from here; each module only calls the other at run time.
import { callOp } from "./ops";
import { t } from "@/src/i18n";

export interface ActiveJob {
  id: string;
  projectId: string;
  type: string;
  status: "queued" | "running" | "done" | "failed" | "canceled";
  progress: number;
  prompt?: string;
  shotId?: string | null;
  assetId?: string | null;
  aspectRatio?: string;
  createdAt: string;
  /** When it began running; absent while queued. */
  startedAt?: string | null;
  /** The routing snapshot's provider and model (or workflow plugin), as the job was queued. */
  provider?: string | null;
  model?: string | null;
}

export function parseActiveJob(row: any): ActiveJob {
  let params: any = {};
  try {
    params = typeof row.params_json === "string" ? JSON.parse(row.params_json) : row.params || {};
  } catch {}

  const prompt =
    params.prompt ||
    params.prompt_json?.text ||
    params.prompt_override ||
    (row.type === "video_matte"
      ? t("job.removeBackground")
      : row.type === "audio_enhance"
        ? t("job.cleanVoice")
        : row.type === "audio_transcribe"
          ? t("job.transcript")
          : row.type === "video_upscale"
            ? t("job.upscale")
            : row.type === "motion_render"
              ? t("job.motionGraphic")
              : row.type === "face_check"
                ? t("job.faceCheck")
                : row.type === "face_fix"
                  ? t("job.faceFix")
                  : row.type === "assemble"
                    ? t("job.assembleFilm")
                    : "");

  return {
    id: row.id,
    projectId: row.project_id,
    type: row.type,
    status: row.status,
    progress: typeof row.progress === "number" ? row.progress : 0,
    prompt,
    shotId: params.shot_id || null,
    assetId: params.asset_id || null,
    aspectRatio: params.aspect_ratio || undefined,
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    provider: params.routing?.provider ?? null,
    model: params.routing?.workflow_id || params.routing?.model_id || null,
  };
}

/**
 * A progress event applied to one project's list, as a NEW array.
 *
 * `useActiveJobs` renders `projectActiveJobs.get(projectId)` directly, so
 * rewriting an element inside the stored array leaves the array identity
 * unchanged and React's `Object.is` bail-out skips the render. That is what the
 * SSE handler did: the card sat at "(queued)" and 0% for the whole job while
 * the worker emitted a progress event per sampler step. The `queued` and `done`
 * branches always built new arrays, which is why only progress was affected —
 * and why the fix is a returned array rather than a mutation.
 *
 * Returns null when this list does not hold the job, so the caller can leave
 * that project's array alone.
 */
export function withRunningProgress(jobs: ActiveJob[], jobId: string, progress?: number): ActiveJob[] | null {
  if (!jobs.some((j) => j.id === jobId)) return null;
  return jobs.map((j) =>
    j.id === jobId
      ? {
          ...j,
          status: "running" as const,
          progress: progress !== undefined ? progress : j.progress,
        }
      : j,
  );
}

const projectActiveJobs = new Map<string, ActiveJob[]>();
const listeners = new Set<() => void>();
let sseSource: EventSource | null = null;
let sseRefCount = 0;

function notifyListeners() {
  for (const l of [...listeners]) {
    try {
      l();
    } catch {}
  }
}

export async function fetchActiveJobs(projectId: string): Promise<ActiveJob[]> {
  if (!projectId) return [];
  try {
    const res = await fetch(`/api/queue?projectId=${projectId}`);
    if (!res.ok) return projectActiveJobs.get(projectId) || [];
    const data = await res.json();
    if (Array.isArray(data.jobs)) {
      const active = data.jobs.filter((j: any) => j.status === "queued" || j.status === "running").map(parseActiveJob);
      projectActiveJobs.set(projectId, active);
      notifyListeners();
      return active;
    }
  } catch (err) {
    console.error("Failed to fetch active jobs:", err);
  }
  return projectActiveJobs.get(projectId) || [];
}

export async function cancelActiveJob(jobId: string): Promise<boolean> {
  const before = new Map<string, ActiveJob[]>();
  const projectId = [...projectActiveJobs.values()].flat().find((job) => job.id === jobId)?.projectId;
  // Optimistically remove from active
  for (const [pId, jobs] of projectActiveJobs.entries()) {
    before.set(pId, jobs);
    projectActiveJobs.set(
      pId,
      jobs.filter((j) => j.id !== jobId),
    );
  }
  notifyListeners();

  try {
    if (projectId) {
      const { results } = await callOp<{ results: Array<{ canceled: boolean }> }>(projectId, "cancel_jobs", { job_ids: [jobId] });
      if (results[0]?.canceled) return true;
    }
  } catch {}
  for (const [pId, jobs] of before) projectActiveJobs.set(pId, jobs);
  notifyListeners();
  return false;
}

// Declared above initQueueSSE, which reads it: a module-scope caller would
// otherwise hit the temporal dead zone.
/** One message of the queue's event stream: a job's change, a ping, a provider or folder change. */
export interface QueueStreamEvent {
  type?: string;
  jobId?: string;
  projectId?: string;
  status?: string;
  progress?: number;
  pending?: number;
  error?: string;
}
const eventListeners = new Set<(event: QueueStreamEvent) => void>();
/** One listener's failure never keeps the event from the others. */
function emit(event: QueueStreamEvent) {
  for (const listener of [...eventListeners]) {
    try {
      listener(event);
    } catch {}
  }
}
function initQueueSSE() {
  if (typeof window === "undefined") return;
  if (sseSource) return;

  sseSource = new EventSource("/api/queue/sse");
  /*
    Only a genuine reconnect is announced as one.

    `onopen` fires on the first connection too, so every mount reported a
    reconnection and any listener that refetches on reconnect did so twice.
  */
  let hasConnected = false;
  sseSource.onopen = () => {
    if (!hasConnected) {
      hasConnected = true;
      return;
    }
    emit({ status: "reconnected" });
  };

  sseSource.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      emit(data);
      if (!data.jobId) return;

      if (data.status === "running") {
        let changed = false;
        for (const [pId, jobs] of projectActiveJobs.entries()) {
          const next = withRunningProgress(jobs, data.jobId, data.progress);
          if (!next) continue;
          projectActiveJobs.set(pId, next);
          changed = true;
        }
        if (changed) notifyListeners();
        return;
      }

      if (data.status === "queued") {
        if (data.projectId) {
          fetchActiveJobs(data.projectId);
        } else {
          for (const pId of projectActiveJobs.keys()) {
            fetchActiveJobs(pId);
          }
        }
        return;
      }

      if (data.status === "done" || data.status === "failed" || data.status === "canceled") {
        let changed = false;
        for (const [pId, jobs] of projectActiveJobs.entries()) {
          const filtered = jobs.filter((j) => j.id !== data.jobId);
          if (filtered.length !== jobs.length) {
            projectActiveJobs.set(pId, filtered);
            changed = true;
          }
        }
        if (changed) notifyListeners();
      }
    } catch {}
  };

  sseSource.onerror = () => {
    // EventSource auto-retries connection
  };
}

/**
 * Follow the queue's event stream. Every screen shares the one connection
 * opened here: a browser allows six to a host across all its tabs, and a
 * workspace that opened its own three left none for media in a second tab.
 */
export function subscribeQueueEvents(listener: (event: QueueStreamEvent) => void) {
  eventListeners.add(listener);
  sseRefCount++;
  initQueueSSE();
  return () => {
    eventListeners.delete(listener);
    if (--sseRefCount <= 0) {
      sseSource?.close();
      sseSource = null;
    }
  };
}

export function useActiveJobs(projectId: string) {
  const [jobs, setJobs] = useState<ActiveJob[]>(() => projectActiveJobs.get(projectId) || []);

  useEffect(() => {
    initQueueSSE();
    sseRefCount++;

    const update = () => {
      setJobs(projectActiveJobs.get(projectId) || []);
    };

    listeners.add(update);
    fetchActiveJobs(projectId);

    return () => {
      listeners.delete(update);
      sseRefCount--;
      if (sseRefCount <= 0 && sseSource) {
        sseSource.close();
        sseSource = null;
      }
    };
  }, [projectId]);

  return {
    activeJobs: jobs,
    cancelJob: cancelActiveJob,
    refresh: () => fetchActiveJobs(projectId),
  };
}
