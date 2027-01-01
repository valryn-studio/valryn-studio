"use client";

import { subscribeQueueEvents } from "./queue-state";
import { t } from "@/src/i18n";

/** Fired when an op refuses because a connection lacks weights; `MissingModelsDialog` shows it. */
export const MISSING_MODELS_EVENT = "valryn:missing-models";

export interface MissingModels {
  backend_id: string;
  backend_name: string;
  models: Array<{ id: string; pack: string; pack_name: string; filename: string; directory: string; size_bytes: number }>;
}

/**
 * The server's refusal as an Error carrying its `code` and `data`. A refusal
 * for missing weights is also announced, so the dialog opens whichever control
 * asked, and the control still shows its own message.
 */
function opFailure(body: any, status: number): Error {
  const error = Object.assign(new Error(body.error?.message || t("request.failed", { status })), {
    code: body.error?.code as string | undefined,
    data: body.error?.data as Record<string, unknown> | undefined,
  });
  const missing = error.data?.missing_models;
  if (Array.isArray(missing) && missing.length && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<MissingModels[]>(MISSING_MODELS_EVENT, { detail: missing }));
  }
  return error;
}

/**
 * Call an op (`src/server/ops`) on Valryn's API: the same action, input and
 * refusals the film agent gets. Throws the server's message on failure.
 */
export async function callOp<T = any>(projectId: string, name: string, input: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/ops/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok !== true) throw opFailure(body, res.status);
  return body.result as T;
}

/** Call a studio op (one that names no project in its path), as `callOp` does. */
export async function callStudioOp<T = any>(name: string, input: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`/api/ops/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok !== true) throw opFailure(body, res.status);
  return body.result as T;
}

/**
 * Move media the user confirmed to the OS Trash: `delete_media`, each file
 * checked and refused on its own. Answers how many went and the first reason
 * one was kept, and why review notes that should have gone with a film did not,
 * for the view to show.
 */
export async function trashMedia(
  projectId: string,
  ids: string[],
  options: { with_notes?: boolean } = {},
): Promise<{ deleted: number; refused: number; reason: string | null; notesError: string | null }> {
  const result = await callOp<{
    deleted: number;
    refused: number;
    results: Array<{ deleted: boolean; reason?: string }>;
    notes_error?: string;
  }>(projectId, "delete_media", { media_ids: ids, ...options });
  return {
    deleted: result.deleted,
    refused: result.refused,
    reason: result.results.find((item) => !item.deleted)?.reason ?? null,
    notesError: result.notes_error ?? null,
  };
}

interface GenerationItem {
  target: string;
  status: "queued" | "skipped" | "waiting" | "failed";
  reason?: string;
  job_ids?: string[];
}

/**
 * Queue work from a click: a generation op with the click as consent to make
 * another (beside existing output or behind queued work) and to an unknown
 * price. Throws the first item that was not queued.
 */
export async function queueGeneration(projectId: string, name: string, input: Record<string, unknown>): Promise<string[]> {
  const result = await callOp<{ items: GenerationItem[] }>(projectId, name, {
    ...input,
    rerender: true,
    queue_behind: true,
    allow_unknown_cost: true,
  });
  const missed = result.items.find((item) => item.status !== "queued");
  if (missed) throw new Error(missed.reason || t("queue.couldNotQueue"));
  return result.items.flatMap((item) => item.job_ids ?? []);
}

/**
 * Wait for a queued job to finish, from the queue's own events. Resolves with
 * its row from `list_jobs` when done; rejects with its error when it fails or
 * is canceled.
 */
export function waitForJob(
  projectId: string,
  jobId: string,
): Promise<{ id: string; status: string; output_path: string | null; error: string | null }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const check = async () => {
      try {
        const { jobs } = await callOp<{ jobs: Array<{ id: string; status: string; output_path: string | null; error: string | null }> }>(
          projectId,
          "list_jobs",
        );
        const job = jobs.find((entry) => entry.id === jobId);
        if (!job || settled) return;
        if (job.status === "done") {
          settled = true;
          stop();
          resolve(job);
        } else if (job.status === "failed" || job.status === "canceled") {
          settled = true;
          stop();
          reject(new Error(job.error || t(job.status === "failed" ? "job.wasFailed" : "job.wasCanceled")));
        }
      } catch (error) {
        if (!settled) {
          settled = true;
          stop();
          reject(error);
        }
      }
    };
    // A finished job is announced once; a reconnect may have missed it, so read the row again then.
    const stop = subscribeQueueEvents((event) => {
      const finished = ["done", "failed", "canceled", "cancelled"].includes(event.status ?? "");
      if ((event.jobId === jobId && finished) || event.status === "reconnected") void check();
    });
    // It may already have finished before the subscription opened.
    void check();
  });
}
