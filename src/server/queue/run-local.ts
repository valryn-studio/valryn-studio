import path from "path";
import crypto from "crypto";
import type Database from "better-sqlite3";
import { assertGraphRunnable } from "../comfy/preflight";
import { getBackend } from "../db/accessors/backends";
import { downloadMediaFile, resolveFalApiKey } from "../fal/client";
import { logInfo, logWarn } from "../logs";
import { resolveExportDimensions, type UpscaleTarget } from "../../media/dims";
import { assembleCut, exportCutStems } from "../project-fs/cut";
import { assembleEdit, needsEditAssembly } from "../project-fs/edit-assembly";
import { type EditOptions } from "../project-fs/assembly/types";
import { findReusableUpscale, isUpscaledMedia, needsUpscale } from "../project-fs/export-plan";
import { retireExports } from "../project-fs/export-series";
import { fitExportToSize } from "../project-fs/fit-size";
import { assembleProjectFilm } from "../project-fs/media-helpers";
import { allMedia } from "../project-fs/model";
import { resolveProjectPath } from "../project-fs/paths";
import { getProjectRoot } from "../project-fs/registry";
import { scanProject } from "../project-fs/scan";
import { probeVideoAsync } from "../media/probe";
import { hashFileAsync } from "../media/file-hash";
import fs from "node:fs";
import type { AssembleRequest } from "./intake";
import { JobCanceledError, type WorkerContext } from "./job-context";
import type { QueueJob } from "./job-types";
import { FalRequestPending } from "./media-job-kit";
import { recordFalRequest } from "./fal-request";
import { HOST_ONLY_REFUSAL, mediaJobHandler, refusedOnFal, type MediaJobHooks } from "./media-jobs";
import { partitionNodeOutput } from "./outputs";

/**
 * Render an assembly into the project's exports/ with FFmpeg: cut.json as the
 * film or the Export zip, an edit list, or the current takes. The export's
 * path is the job's output; what the render reports beside it (shots left
 * out, cues not placed) is its result. A cancel that lands mid-render keeps
 * the job canceled; the finished file stays in exports/ like any export. A finished export moves
 * older renders of the same film to the Trash (`retireExports`).
 */
export async function processAssembleJob(worker: WorkerContext, job: QueueJob, db: Database.Database) {
  worker.currentJobBilled = false;
  db.prepare("UPDATE jobs SET status = 'running', started_at = ?, progress = 0.05, error = NULL WHERE id = ?").run(
    new Date().toISOString(),
    job.id,
  );
  worker.currentJobStartedMs = Date.now();
  worker.notify({ jobId: job.id, status: "running", progress: 0.05 });
  try {
    const request = (JSON.parse(job.params_json || "{}") as { request?: AssembleRequest }).request;
    if (!request) throw new Error("This assemble job has no request. Queue it again.");
    const root = getProjectRoot(job.project_id, db)?.absolute_path;
    if (!root) throw new Error("Project folder not found.");
    let output: string | null;
    let result: Record<string, unknown>;
    if (request.mode === "cut") {
      const which = { language: request.language, versions: request.versions };
      const target = request.target ?? "preview";
      let frame: { width: number; height: number } | undefined;
      let reuseUpscale: EditOptions["upscale"] | undefined;
      const reusedUpscales: string[] = [];
      if (target !== "preview") {
        const scan = await scanProject(root);
        frame = resolveExportDimensions(scan.project!.aspect_ratio, target);
        const mediaByPath = new Map(allMedia(scan).map((entry) => [entry.path, entry]));
        reuseUpscale = {
          frame,
          settings: { target, width: frame.width, height: frame.height },
          upscaleItem: async ({ takePath, source, fit }) => {
            if (isUpscaledMedia(mediaByPath.get(takePath))) return null;
            const probe = await probeVideoAsync(source);
            if (probe.width && probe.height && !needsUpscale({ width: probe.width, height: probe.height }, frame!)) return null;
            const sourceHash = await hashFileAsync(source);
            const child = findReusableUpscale(scan, takePath, target as UpscaleTarget, { sourceHash, fit });
            if (!child) return null;
            const childAbs = await resolveProjectPath(root, child.path).catch(() => null);
            if (!childAbs || !(await fs.promises.stat(childAbs).catch(() => null))?.size) return null;
            if (!reusedUpscales.includes(child.path)) reusedUpscales.push(child.path);
            return { file: childAbs, trimmed: false };
          },
        };
      }
      const rendered = request.zip
        ? await exportCutStems(root, reuseUpscale, which, frame)
        : await assembleCut(root, reuseUpscale, which, request.scenes, frame);
      output = rendered.path;
      result = {
        missing_shots: rendered.missing_shots,
        cue_issues: rendered.cue_issues,
        subtitle_cues: rendered.subtitle_cues,
        duration_s: rendered.duration_s,
        ...(frame ? { resolution: `${frame.width}x${frame.height}` } : {}),
        ...("fps_conversions" in rendered && Array.isArray(rendered.fps_conversions) && rendered.fps_conversions.length
          ? { fps_conversions: rendered.fps_conversions }
          : {}),
        ...(reusedUpscales.length ? { reused_upscales: reusedUpscales } : {}),
      };
      // The scene renders the film was joined from (or the one a scene render made), each marked reused or made now.
      if ("scene_renders" in rendered && Array.isArray(rendered.scene_renders) && rendered.scene_renders.length)
        result.scene_renders = rendered.scene_renders;
      // A file per language: every one is named, and the first stays the job's output.
      const files = "exports" in rendered ? rendered.exports : undefined;
      if (files) result.exports = files;
      // A copy sized for an upload limit, beside the full-quality export, which stays the job's output.
      if (request.delivery && !request.zip) {
        result.delivery = await fitExportToSize(root, rendered.path, request.delivery);
        for (const file of files?.slice(1) ?? [])
          Object.assign(file, { delivery: await fitExportToSize(root, file.path, request.delivery) });
      }
    } else {
      const options = request.options as EditOptions;
      const rendered: any = needsEditAssembly(options)
        ? await assembleEdit(root, options)
        : await assembleProjectFilm(root, { allow_partial: options.allow_partial, scene_id: options.scene_id });
      if (!rendered.assembled) {
        const missing = (rendered.missing_shots ?? []).map(
          (shot: { scene_name: string; shot_name: string }) => `${shot.scene_name} / ${shot.shot_name}`,
        );
        throw new Error(
          `Not assembled: ${missing.length} shot${missing.length === 1 ? " has" : "s have"} no take (${missing.join(", ")}). Pass allow_partial to cut without them.`,
        );
      }
      output = rendered.path ?? null;
      const { assembled: _assembled, path: _path, sidecar_path: _sidecar, ...rest } = rendered;
      result = rest;
    }
    worker.assertLive(db, job);
    // Older renders of the films this job made go to the Trash: the newest two of each stay (export-series.ts).
    if (output) {
      const made = [
        output,
        ...((result.exports as Array<{ path: string }> | undefined) ?? []).map((file) => file.path),
        ...((result.scene_renders as Array<{ path: string; reused: boolean }> | undefined) ?? [])
          .filter((render) => !render.reused)
          .map((render) => render.path),
      ];
      const retired = await retireExports(root, job.project_id, db, made, job.id).catch((error) => {
        logWarn("ffmpeg", "Old exports were not retired", error?.message ?? String(error));
        return [];
      });
      if (retired.length) result.retired_exports = retired;
    }
    db.prepare("UPDATE jobs SET output_path = ?, result_json = ? WHERE id = ?").run(output, JSON.stringify(result), job.id);
    worker.finishJob(db, job, "done");
    worker.notify({ jobId: job.id, status: "done", progress: 1 });
    logInfo("ffmpeg", "Assembly finished", output ?? "");
  } catch (err: any) {
    if (err instanceof JobCanceledError) return;
    worker.failJob(db, job, err?.message || "The assembly failed.");
  }
}

/**
 * An editor utility job (media-jobs.ts): a new file made from one the
 * project has. Runs on the CPU or FAL as its routing says; a canceled job's
 * child processes and FAL wait are aborted. `recovered` lands a FAL request
 * that finished while the app was down, without sending it again.
 */
export async function processMediaJob(worker: WorkerContext, job: QueueJob, db: Database.Database, recovered?: { data: unknown }) {
  worker.currentJobBilled = false;
  worker.currentJobFalCost = null;
  let params: any = {};
  try {
    params = JSON.parse(job.params_json || "{}");
  } catch {}
  if (refusedOnFal(job.type, params.routing?.provider)) {
    worker.failJob(db, job, HOST_ONLY_REFUSAL);
    return;
  }
  const falKey = params.routing?.provider === "fal" ? resolveFalApiKey(db) : null;
  if (params.routing?.provider === "fal" && !falKey) {
    const reason = "FAL API key is not configured in Settings — queue paused.";
    worker.setBackendAvailability(false, "FAL.ai", "https://fal.ai", reason, "fal");
    return;
  }
  if (!recovered) {
    db.prepare("UPDATE jobs SET status = 'running', started_at = ?, progress = 0.02, error = NULL WHERE id = ?").run(
      new Date().toISOString(),
      job.id,
    );
    worker.currentJobStartedMs = Date.now();
    worker.notify({ jobId: job.id, status: "running", progress: 0.02 });
  }
  const controller = new AbortController();
  const watch = setInterval(() => {
    if (!worker.isLive(db, job)) controller.abort();
  }, 500);
  try {
    if (!params.routing || !params.source) throw new Error("This job has no routing or source. Queue it again.");
    const root = getProjectRoot(job.project_id, db)?.absolute_path;
    if (!root) throw new Error("Project folder not found.");
    const hooks: MediaJobHooks = {
      db,
      job,
      params,
      root,
      signal: controller.signal,
      progress: (fraction) => {
        db.prepare("UPDATE jobs SET progress = ? WHERE id = ?").run(fraction, job.id);
        worker.notify({ jobId: job.id, status: "running", progress: fraction });
      },
      assertLive: () => worker.assertLive(db, job),
      falKey: () => {
        if (!falKey) throw new Error("FAL API key is not configured in Settings.");
        return falKey;
      },
      recordRequest: (requestId) => {
        if (falKey) recordFalRequest(worker, db, job, requestId, falKey);
        else db.prepare("UPDATE jobs SET remote_id = ? WHERE id = ?").run(requestId, job.id);
      },
      download: async (url, destination) => {
        try {
          await worker.download(job, db, (signal) => downloadMediaFile(url, destination, signal));
        } catch (error) {
          // A FAL result that could not be fetched is fetched again by recovery, not paid for twice.
          const recorded =
            params.routing?.provider === "fal" && !controller.signal.aborted && !(error instanceof JobCanceledError)
              ? (db.prepare("SELECT remote_id FROM jobs WHERE id = ?").get(job.id) as { remote_id: string | null } | undefined)?.remote_id
              : null;
          if (recorded) throw new FalRequestPending(recorded, error);
          throw error;
        }
      },
      setFalCost: (usd, details) => {
        worker.currentJobFalCost = { usd: usd as number, details };
      },
      comfy: async (graph, into) => {
        const backend = params.routing.connection_id ? getBackend(params.routing.connection_id, db) : null;
        if (!backend || backend.kind !== "local")
          throw new Error("This job runs on its local ComfyUI connection, which is gone. Queue it again.");
        const client = worker.getClient(backend, db);
        await worker.uploadGraphInputs(graph, client, job, db);
        worker.assertLive(db, job);
        await assertGraphRunnable(graph, client);
        worker.assertLive(db, job);
        const clientId = `valryn_${crypto.randomUUID().slice(0, 8)}`;
        const queued = await client.queuePrompt(graph, clientId);
        if (queued.node_errors && Object.keys(queued.node_errors).length)
          throw new Error(`ComfyUI rejected the graph: ${JSON.stringify(queued.node_errors)}`);
        db.prepare("UPDATE jobs SET remote_id = ? WHERE id = ?").run(queued.prompt_id, job.id);
        const outputs = await worker.awaitCompletion(job, client, queued.prompt_id, clientId, db);
        if (outputs === null) throw new JobCanceledError();
        // Every file the graph saved, in ComfyUI's order, copied out before anything lands.
        const files: string[] = [];
        for (const nodeOutput of Object.values(outputs)) {
          const { stills, clips, audios } = partitionNodeOutput(nodeOutput);
          for (const item of [...stills, ...clips, ...audios]) {
            const destination = path.join(into, `${String(files.length).padStart(6, "0")}${path.extname(item.filename).toLowerCase()}`);
            await client.downloadViewMedia(item.filename, destination, item.subfolder ?? "", item.type ?? "output", controller.signal);
            files.push(destination);
          }
        }
        return files;
      },
    };
    const handler = mediaJobHandler(job.type as Parameters<typeof mediaJobHandler>[0]);
    const done = recovered ? await handler.recover(hooks, recovered.data) : await handler.run(hooks);
    worker.assertLive(db, job);
    db.prepare("UPDATE jobs SET output_path = ?, result_json = ? WHERE id = ?").run(
      done.output_path,
      JSON.stringify(done.result ?? {}),
      job.id,
    );
    // Work on this machine costs nothing, measured.
    if (params.routing.provider === "local") db.prepare("UPDATE jobs SET cost_usd = 0, cost_basis = 'measured' WHERE id = ?").run(job.id);
    worker.finishJob(db, job, "done");
    worker.notify({ jobId: job.id, status: "done", progress: 1, result: done.result });
    logInfo("queue", `${job.type} finished`, done.output_path);
  } catch (err: any) {
    if (err instanceof JobCanceledError || controller.signal.aborted) return;
    if (err instanceof FalRequestPending && worker.isLive(db, job)) {
      // The job stays running with its request id; reconcileInFlight collects it on a later tick.
      logWarn("fal", `Waiting on FAL request ${err.requestId} for job ${job.id} was interrupted`, err.message);
      worker.setBackendAvailability(false, "FAL.ai", "https://fal.ai", `Recovering FAL request: ${err.message}`, "fal");
      return;
    }
    worker.failJob(db, job, err?.message || `${job.type} failed.`);
  } finally {
    clearInterval(watch);
  }
}
