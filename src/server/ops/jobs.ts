import { z } from "zod";
import { defineOp, opError } from "./define";
import { cancelJobs, listProjectJobs, waitForJobs, WAIT_MAX_SECONDS } from "./lib/jobs";
import { readAgentCalls } from "../logs";
import { projectModel } from "../project-fs/model";
import { nameOldSubjects } from "./call-subject";

/* The queue as one project sees it. These read and write SQLite only; nothing here calls a provider. */

export const listJobs = defineOp({
  name: "list_jobs",
  description:
    "Jobs of this project, newest first (100 by default, up to 500): status, progress, error, target (what it works on: a shot, scene or asset by id and folder path, or the file it reads, such as an upscale's take), where each output landed, and created_at, started_at, finished_at with run_seconds (measured from the queue's start and finish, so far for a running job). Narrow by status, type, provider, batch_id or since (created at or after an ISO time).",
  kind: "read",
  input: {
    status: z
      .array(z.enum(["queued", "running", "done", "failed", "canceled"]))
      .min(1)
      .optional(),
    type: z.array(z.string().min(1)).min(1).optional().describe("Job types, such as video_generate or image_generate."),
    provider: z.string().min(1).optional().describe("The provider in the job's routing snapshot, such as local or runninghub."),
    batch_id: z.string().min(1).optional().describe("The batch_id a generate call returned."),
    since: z.iso.datetime({ offset: true }).optional().describe("Only jobs created at or after this time."),
    limit: z.number().int().min(1).max(500).default(100),
  },
  run: async (filter, { project, db }) => listProjectJobs(project.id, db, filter),
});

export const waitForJobsOp = defineOp({
  name: "wait_for_jobs",
  description: `Wait up to ${WAIT_MAX_SECONDS} seconds until all named jobs finish (mode "all", default) or the first one does (mode "any"), then report status, output paths and cost. Name jobs by job_ids, or by batch_ids: the batch_id a generate call returned stands for every job that call queued, so a long run is a short list of batch ids, waited on again until complete. Reads SQLite only.`,
  kind: "read",
  input: {
    job_ids: z.array(z.string().min(1)).optional(),
    batch_ids: z
      .array(z.string().min(1))
      .max(100)
      .optional()
      .describe(
        "batch_id values from generate calls: every job each call queued. Whole, or the short form ops print (a unique start of 8 or more characters); so are job_ids.",
      ),
    timeout_s: z
      .number()
      .int()
      .min(1)
      .max(WAIT_MAX_SECONDS)
      .optional()
      .describe(`Seconds to wait, up to ${WAIT_MAX_SECONDS}; 30 when omitted.`),
    timeout_seconds: z.number().int().min(1).max(WAIT_MAX_SECONDS).optional().describe("The same as timeout_s."),
    mode: z.enum(["any", "all"]).default("all"),
  },
  run: async ({ job_ids, batch_ids, timeout_s, timeout_seconds, mode }, { project, db, signal }) => {
    if (timeout_s !== undefined && timeout_seconds !== undefined && timeout_s !== timeout_seconds)
      throw opError(400, "Pass timeout_s or timeout_seconds, not both.");
    return waitForJobs(project.root, job_ids ?? [], timeout_s ?? timeout_seconds ?? 30, db, { mode, signal, batchIds: batch_ids });
  },
});

export const cancelJobsOp = defineOp({
  name: "cancel_jobs",
  description:
    "Cancel queued or running jobs of this project, by job_ids, batch_id (the open jobs of one generate call's batch) or all: true (every open job). With queued_only, batch_id and all leave started jobs alone. A running ComfyUI prompt is interrupted. Each result has was (the job's status before) and started, since a job that had started may already have been paid for.",
  kind: "job",
  input: {
    job_ids: z.array(z.string().min(1)).min(1).optional(),
    batch_id: z.string().min(1).optional(),
    all: z.boolean().optional(),
    queued_only: z.boolean().optional().describe("With batch_id or all: leave running jobs alone."),
  },
  run: async ({ job_ids, batch_id, all, queued_only }, { project, db }) => {
    if ([job_ids, batch_id, all].filter(Boolean).length !== 1) throw opError(400, "Pass one of job_ids, batch_id, or all: true.");
    if (queued_only && job_ids) throw opError(400, "queued_only goes with batch_id or all.");
    return cancelJobs(project.root, { job_ids, all, batchId: batch_id, queuedOnly: queued_only }, db);
  },
});

export const listActivity = defineOp({
  name: "list_activity",
  description:
    "What the film agent changed in this project, newest first: each call from outside the app that can change something (not reads), with its op, time, whether it succeeded or the refusal's code, its subject (the shot, scene, asset or file it named, as a kind with its id or path, or a count), check on a dry run or plan, and the caller's name. Only that is kept, never a call's input. The app's Activity panel reads it.",
  kind: "read",
  input: { limit: z.number().int().min(1).max(500).default(100) },
  run: async ({ limit }, { project, db }) => {
    const calls = readAgentCalls(project.id, limit, db);
    // Only calls recorded before subjects had a kind are looked up, as the project is now.
    if (!calls.some((call) => call.subject?.kind === "unknown")) return { calls };
    try {
      return { calls: nameOldSubjects(calls, { projectId: project.id, scan: projectModel(project.id, db)!.scan }) };
    } catch {
      return { calls };
    }
  },
});

export const JOB_OPS = [listJobs, waitForJobsOp, cancelJobsOp, listActivity] as const;
