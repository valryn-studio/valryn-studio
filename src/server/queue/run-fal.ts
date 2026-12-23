import fs from "fs";
import path from "path";
import crypto from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import type Database from "better-sqlite3";
import { logWarn } from "../logs";
import {
  estimateFalImageCost,
  estimateFalVideoCost,
  estimateFalAudioCost,
  estimateFalTtsCost,
  resolveFalImageResolution,
  falH3ResolutionParam,
} from "../../providers/fal-cost";
import {
  generateImageWithFal,
  generateVideoWithFal,
  generateVideoWithFalWorkflow,
  generateReferenceVideoWithFal,
  generateSpeechWithFal,
  cloneVoiceWithFal,
  designVoiceWithFal,
  generateAudioWithFal,
  downloadMediaFile,
  resolveFalApiKey,
  recoverFalJob,
  cancelFalJob,
  isTerminalFalError,
  isAuthFalError,
} from "../fal/client";
import { computeFileFingerprint, validateSnapshotInputs, type GenerationSnapshot } from "../prompt/snapshot";
import { FAL_ENDPOINTS } from "../../providers/fixtures";
import { resolveVoice, type ResolvedVoice } from "../voices/resolve";
import { falEmbeddingPath, hasFalEmbedding } from "../voices/fal-embedding";
import { probeAudioAsync, probeVideoAsync } from "../media/probe";
import { readImageSizeFromFile } from "../media/image-size";
import { projectMediaDir, resolveProjectMediaPath, storedProjectMediaPath } from "../media/paths";
import { ffmpegPath } from "../media/ffmpeg";
import { landJobOutput } from "../project-fs/job-output";
import { AUDIO_SAVE_QUALITY } from "../comfy/graphs/save-audio";
import { JobCanceledError, type Recovery, type WorkerContext } from "./job-context";
import { discardOrphanedOutput } from "./job-outputs";
import type { QueueJob } from "./job-types";
import { falEndpointOf, routedModelId, validateImageFingerprints, validateWorkerDispatch } from "./dispatch-rules";
import { isMediaJob } from "./media-jobs";
import { recordGeneratedStill } from "./outputs";
import { recordFalRequest } from "./fal-request";
import { outputIsGone } from "./output-gone";
import { processMediaJob } from "./run-local";

const execFileAsync = promisify(execFile);

async function storeGeneratedAudio(
  worker: WorkerContext,
  job: QueueJob,
  db: Database.Database,
  params: any,
  result: { audioUrl?: string; videoUrl?: string },
) {
  worker.assertLive(db, job);
  const mediaDir = projectMediaDir(job.project_id);
  fs.mkdirSync(mediaDir, { recursive: true });
  const id = crypto.randomUUID();
  const downloaded = path.join(mediaDir, `${id}-download${result.audioUrl ? ".audio" : ".mp4"}`);
  const output = path.join(mediaDir, `${id}.mp3`);
  try {
    await worker.download(job, db, (signal) => downloadMediaFile((result.audioUrl ?? result.videoUrl)!, downloaded, signal));
    worker.assertLive(db, job);
    // Foley scores the whole take; a shorter request keeps its first duration_s.
    const trim = params.source_video_path ? ["-t", String(params.duration_s)] : [];
    await execFileAsync(
      ffmpegPath(),
      ["-v", "error", "-y", "-i", downloaded, "-vn", "-map", "0:a:0", ...trim, "-c:a", "libmp3lame", "-b:a", AUDIO_SAVE_QUALITY, output],
      { timeout: 120_000 },
    );
    worker.assertLive(db, job);
    const probe = await probeAudioAsync(output);
    if (!probe.duration_s) throw new Error("Generated audio has no readable duration.");
    const price = estimateFalAudioCost(
      params.audio_kind,
      params.source_video_path ? params.duration_s : probe.duration_s,
      Boolean(params.source_video_path),
    );
    worker.currentJobFalCost = { usd: price.totalUsd, details: price.breakdown };
    landJobOutput(db, job, params, output, "audio", {
      duration_s: probe.duration_s,
      model: params.routing.model_id,
      cost_usd: price.totalUsd,
    });
    worker.finishJob(db, job, "done");
    worker.notify({ jobId: job.id, status: "done", progress: 1 });
  } finally {
    fs.rmSync(downloaded, { force: true });
    fs.rmSync(output, { force: true });
  }
}

/*
  A FAL result lands the same way whether dispatch collected it or recovery
  did after a dropped wait or a restart: downloaded into staging, checked
  live, recorded with its sidecar and the job's price, then finished. A
  download that is never recorded is removed.
*/
async function landFalResult(
  worker: WorkerContext,
  job: QueueJob,
  db: Database.Database,
  url: string,
  ext: string,
  record: (localPath: string, relativePath: string) => Promise<void>,
) {
  const mediaDir = projectMediaDir(job.project_id);
  fs.mkdirSync(mediaDir, { recursive: true });
  const filename = `${crypto.randomUUID()}${ext}`;
  const localPath = path.join(mediaDir, filename);
  try {
    await worker.download(job, db, (signal) => downloadMediaFile(url, localPath, signal));
    worker.assertLive(db, job);
    await record(localPath, storedProjectMediaPath(job.project_id, filename));
  } catch (error) {
    discardOrphanedOutput(localPath);
    throw error;
  }
  worker.finishJob(db, job, "done");
  worker.notify({ jobId: job.id, status: "done", progress: 1 });
}

/** A line of FAL speech, as an MP3 beside its sidecar. */
function landFalSpeech(worker: WorkerContext, job: QueueJob, db: Database.Database, params: any, audioUrl: string, model: string) {
  return landFalResult(worker, job, db, audioUrl, ".mp3", async (localPath) => {
    const probe = await probeAudioAsync(localPath);
    landJobOutput(db, job, params, localPath, "audio", {
      duration_s: probe.duration_s,
      model,
      cost_usd: worker.currentJobFalCost?.usd ?? null,
    });
  });
}

/** A FAL still, in the format FAL sent. */
function landFalStill(worker: WorkerContext, job: QueueJob, db: Database.Database, params: any, imageUrl: string) {
  return landFalResult(
    worker,
    job,
    db,
    imageUrl,
    imageUrl.toLowerCase().includes(".webp") ? ".webp" : ".png",
    async (localPath, relativePath) => {
      const dims = await readImageSizeFromFile(localPath);
      worker.assertLive(db, job);
      recordGeneratedStill(db, job, params, {
        file_path: relativePath,
        width: dims?.width,
        height: dims?.height,
        cost_usd: worker.currentJobFalCost?.usd ?? null,
      });
    },
  );
}

/** A FAL take, with the shape it arrived in and the prompt FAL expanded it into, kept beside the one sent. */
function landFalVideo(
  worker: WorkerContext,
  job: QueueJob,
  db: Database.Database,
  params: any,
  video: { url: string; expandedPrompt?: string },
  take: { durationS: number; modelId: string; promptText: string },
) {
  return landFalResult(worker, job, db, video.url, ".mp4", async (localPath, relativePath) => {
    const probe = await probeVideoAsync(localPath);
    const deliveredAspect = probe.width && probe.height ? (probe.width >= probe.height ? "16:9" : "9:16") : params.aspect_ratio || null;
    if (params.aspect_ratio && deliveredAspect && deliveredAspect !== params.aspect_ratio) {
      logWarn(
        "queue",
        `FAL returned a ${deliveredAspect} clip for a ${params.aspect_ratio} project`,
        "The Minimax H3 endpoint takes its frame shape from conditioning; verify resolution settings if unintended.",
      );
    }
    // An older job queued without a snapshot keeps the prompt it recorded.
    const sent = take.promptText || params.prompt_json?.text || "";
    const promptJson = {
      ...(params.prompt_json || {}),
      text: sent,
      authored_prompt: params.prompt_json?.authored_prompt || sent,
      ...(video.expandedPrompt ? { expanded_prompt: video.expandedPrompt } : {}),
    };
    await worker.insertGeneration(
      db,
      job,
      {
        ...params,
        prompt_json: promptJson,
        duration_s: probe.duration_s || take.durationS,
        width: probe.width || null,
        height: probe.height || null,
        aspect_ratio: deliveredAspect,
        has_alpha: probe.has_alpha,
        model_id: take.modelId,
      },
      relativePath,
      probe.has_audio,
    );
  });
}

export async function runFalJob(worker: WorkerContext, job: QueueJob, db: Database.Database, backendId: string | null, falKey: string) {
  // FAL bills per generation, not per second of a container we rent.
  worker.currentJobBilled = false;
  worker.currentJobFalCost = null;
  worker.falCostJobId = job.id;
  let params: any = {};
  try {
    params = JSON.parse(job.params_json || "{}");
  } catch {}

  try {
    validateWorkerDispatch(job.type, params, "fal");
    if (params.snapshot) {
      validateSnapshotInputs(params.snapshot as GenerationSnapshot, job.project_id);
    }
  } catch (error: any) {
    worker.failJob(db, job, error.message);
    return;
  }

  const now = new Date().toISOString();
  db.prepare("UPDATE jobs SET status = 'running', backend_id = ?, started_at = ?, error = NULL WHERE id = ?").run(backendId, now, job.id);
  worker.currentJobStartedMs = Date.now();
  worker.notify({ jobId: job.id, status: "running", progress: 0.05 });

  const snapshot: GenerationSnapshot | undefined = params.snapshot;

  try {
    validateImageFingerprints(job, params);
    if (job.type === "audio_generate") {
      const source = params.source_video_path ? resolveProjectMediaPath(params.source_video_path, job.project_id) : undefined;
      if (params.source_video_path && !source) throw new Error("Source video leaves this project.");
      const result = await generateAudioWithFal({
        kind: params.audio_kind,
        endpoint: params.routing.model_id,
        prompt: params.prompt,
        lyrics: params.lyrics,
        durationS: params.duration_s,
        seed: params.seed,
        sourceVideoPath: source || undefined,
        falKey,
        beforeSubmit: () => worker.assertLive(db, job),
        onRequestEnqueued: (id) => recordFalRequest(worker, db, job, id, falKey),
        onProgress: (_message, progress) => worker.notify({ jobId: job.id, status: "running", progress: progress ?? 0.5 }),
      });
      await storeGeneratedAudio(worker, job, db, params, result);
    } else if (job.type === "audio_tts") {
      const text = String(params.text || "").trim();
      const design = typeof params.voice_design === "string" ? params.voice_design.trim() : "";
      if (!text || (!design && !params.qwen_voice)) throw new Error("Speech generation is missing text or voice.");
      const falCallbacks = {
        falKey,
        onRequestEnqueued: (requestId: string) => recordFalRequest(worker, db, job, requestId, falKey),
        onProgress: (_message: string, progress?: number) => worker.notify({ jobId: job.id, status: "running", progress: progress || 0.5 }),
      };
      let audioUrl: string;
      let cloned = false;
      if (design) {
        audioUrl = await designVoiceWithFal({ text, description: design, languageCode: params.language_code, ...falCallbacks });
      } else {
        const voice = resolveVoice(job.project_id, params.qwen_voice);
        if (typeof voice === "string") throw new Error(voice);
        cloned = !hasFalEmbedding(voice);
        const embeddingPath = await voiceEmbedding(worker, voice, falKey!, db, job);
        audioUrl = await generateSpeechWithFal({
          text,
          embeddingPath,
          transcript: voice.transcript,
          languageCode: params.language_code,
          ...falCallbacks,
        });
      }
      worker.notify({ jobId: job.id, status: "running", progress: 0.92 });
      worker.assertLive(db, job);
      const endpoint = design ? FAL_ENDPOINTS.voiceDesign : FAL_ENDPOINTS.audioTts;
      // A first line in a voice also paid for its clone, which FAL does not price: the job's cost is then unknown.
      worker.currentJobFalCost = cloned
        ? {
            usd: null,
            details: `${endpoint} (${text.length} characters) plus an unpriced clone of this voice (${FAL_ENDPOINTS.voiceClone})`,
          }
        : { usd: estimateFalTtsCost(text.length).totalUsd!, details: `${endpoint} (${text.length} characters)` };
      await landFalSpeech(worker, job, db, params, audioUrl, endpoint);
    } else if (job.type === "video_generate") {
      // Every take is queued with a snapshot of what it was conditioned on; its files are read from that alone.
      if (!snapshot) throw new Error("This queued take has no snapshot of its references. Queue it again from the shot.");
      const durationS = snapshot.output.duration_s || params.duration_s || 5;
      const promptText = snapshot.text.prompt || "";
      const routedModel = routedModelId(params);
      const isRefMode = routedModel === FAL_ENDPOINTS.videoReference;
      /** The snapshot's references of a kind, each still there and unchanged since enqueue. */
      const queuedReferences = (kind: "image" | "video" | "audio") =>
        snapshot.media.references
          .filter((ref) => ref.kind === kind)
          .map((ref) => {
            const resolved = resolveProjectMediaPath(ref.file_path, job.project_id);
            if (!resolved || !fs.existsSync(resolved))
              throw new Error(`A queued reference ${kind} is no longer available: ${ref.file_path}`);
            if (ref.fingerprint && computeFileFingerprint(resolved) !== ref.fingerprint)
              throw new Error(`Reference ${kind} was modified after enqueue: ${ref.file_path}`);
            return resolved;
          });

      let videoUrl: string;
      let deliveredModelId: string;

      if (params.workflow?.runtime === "fal") {
        // A workflow plugin: the endpoint, body and resolution it was queued with, nothing reread.
        const workflow = params.workflow as {
          name: string;
          endpoint: string;
          input: Record<string, string | number | boolean>;
          resolution: string;
        };
        const queuedFile = (value: string | null | undefined, fingerprint?: string | null) => {
          if (!value) return undefined;
          const resolved = resolveProjectMediaPath(value, job.project_id);
          if (!resolved || !fs.existsSync(resolved)) throw new Error(`A queued conditioning file is no longer available: ${value}`);
          const current = fingerprint ? computeFileFingerprint(resolved) : null;
          if (fingerprint && current !== fingerprint) throw new Error(`Conditioning file was modified after enqueue: ${value}`);
          return resolved;
        };
        const anchors = snapshot.media.frame_anchors;
        const references = snapshot.media.references.filter(
          (ref) => ref.kind === "image" && ref.role !== "frame_start" && ref.role !== "frame_end",
        );
        videoUrl = await generateVideoWithFalWorkflow({
          endpoint: workflow.endpoint,
          body: workflow.input,
          // Whole seconds, as queued and priced; the frame-derived length is H3's.
          values: {
            prompt: promptText,
            seed: params.seed,
            duration_s: params.duration_s,
            resolution: workflow.resolution,
            aspect_ratio: params.aspect_ratio,
          },
          startFramePath: queuedFile(anchors?.start, anchors?.start_fingerprint),
          endFramePath: queuedFile(anchors?.end, anchors?.end_fingerprint),
          referenceImagePaths: references.map((ref) => queuedFile(ref.file_path, ref.fingerprint)!),
          referenceAudioPaths: ((params.reference_audio_paths ?? []) as string[]).map((file) => queuedFile(file)!),
          falKey,
          onRequestEnqueued: (requestId) => recordFalRequest(worker, db, job, requestId, falKey),
          onProgress: (_msg, prog) => {
            worker.notify({ jobId: job.id, status: "running", progress: Math.min(0.9, Math.max(0.05, prog ?? 0.5)) });
          },
        });
        deliveredModelId = workflow.endpoint;
        worker.currentJobFalCost = { usd: params.cost?.estimated_usd ?? null, details: params.cost?.details ?? workflow.name };
      } else if (isRefMode) {
        const refPaths = queuedReferences("image");
        if (refPaths.length === 0) {
          throw new Error("This reference video job has no available reference images.");
        }
        const refVideoPaths = queuedReferences("video");
        const refAudioPaths = queuedReferences("audio");

        // The tier recorded at intake; a job queued before 2K was dropped keeps its own.
        const targetResolution = falH3ResolutionParam(params.resolution ?? snapshot.output.quality);

        const aspectRatio = snapshot.output.aspect_ratio || params.aspect_ratio || "16:9";

        videoUrl = await generateReferenceVideoWithFal({
          prompt: promptText,
          duration: durationS,
          seed: params.seed,
          resolution: targetResolution,
          aspectRatio,
          referenceImagePaths: refPaths,
          referenceVideoPaths: refVideoPaths,
          referenceAudioPaths: refAudioPaths,
          promptExpansionMode: "balanced",
          falKey,
          onRequestEnqueued: (requestId) => recordFalRequest(worker, db, job, requestId, falKey),
          onProgress: (_msg, prog) => {
            worker.notify({ jobId: job.id, status: "running", progress: Math.min(0.9, Math.max(0.05, prog ?? 0.5)) });
          },
        });
        deliveredModelId = FAL_ENDPOINTS.videoReference;

        const costEst = estimateFalVideoCost({
          modelId: deliveredModelId,
          durationS,
          resolution: targetResolution,
          referenceCount: refPaths.length,
        });
        worker.currentJobFalCost = {
          usd: costEst.totalUsd,
          details: `${deliveredModelId} (${costEst.breakdown})`,
        };
      } else {
        const hasUnsupportedRefs = snapshot.media.references.some((r) => r.kind === "video" || r.kind === "audio");
        if (hasUnsupportedRefs) {
          throw new Error("Frame mode endpoints do not support video or audio conditioning references.");
        }

        const startAnchor = snapshot.media.frame_anchors.start;
        const endAnchor = snapshot.media.frame_anchors.end;

        if (!startAnchor && !endAnchor && snapshot.mode !== "T2VA") {
          throw new Error("This older queued job has no frame snapshot. Requeue it from the shot to preserve its references.");
        }
        const resolveAnchor = (value: string | null | undefined, expectedFp?: string | null) => {
          if (!value) return undefined;
          const resolved = resolveProjectMediaPath(value, job.project_id);
          if (!resolved || !fs.existsSync(resolved)) throw new Error("A queued frame reference is no longer available.");
          if (expectedFp) {
            const currentFp = computeFileFingerprint(resolved);
            if (currentFp !== expectedFp) {
              throw new Error(`Frame reference was modified after enqueue: ${value}`);
            }
          }
          return resolved;
        };
        const startFramePath = resolveAnchor(startAnchor, snapshot.media.frame_anchors.start_fingerprint);
        const endFramePath = resolveAnchor(endAnchor, snapshot.media.frame_anchors.end_fingerprint);

        // The tier recorded at intake; a job queued before 2K was dropped keeps its own.
        const targetResolution = falH3ResolutionParam(params.resolution ?? snapshot.output.quality);

        videoUrl = await generateVideoWithFal({
          modelId: routedModel,
          prompt: promptText,
          duration: durationS,
          seed: params.seed,
          startFramePath,
          endFramePath,
          resolution: targetResolution,
          aspectRatio: params.aspect_ratio,
          promptExpansionMode: "balanced",
          falKey,
          onRequestEnqueued: (requestId) => recordFalRequest(worker, db, job, requestId, falKey),
          onProgress: (_msg, prog) => {
            worker.notify({ jobId: job.id, status: "running", progress: Math.min(0.9, Math.max(0.05, prog ?? 0.5)) });
          },
        });
        deliveredModelId = routedModel || FAL_ENDPOINTS.videoFrames;

        const costEst = estimateFalVideoCost({
          modelId: deliveredModelId,
          durationS,
          resolution: targetResolution,
        });
        worker.currentJobFalCost = {
          usd: costEst.totalUsd,
          details: `${deliveredModelId} (${costEst.breakdown})`,
        };
      }

      worker.notify({ jobId: job.id, status: "running", progress: 0.92 });
      worker.assertLive(db, job);
      await landFalVideo(
        worker,
        job,
        db,
        params,
        { url: String(videoUrl), expandedPrompt: (videoUrl as any)?.expandedPrompt },
        { durationS, modelId: deliveredModelId, promptText },
      );
    } else if (job.type === "image_generate") {
      const rawModelId = routedModelId(params) || params.model_id || FAL_ENDPOINTS.imageTextToImage;
      const promptText = params.prompt || "";

      const refPaths: string[] = [];
      const rawRefs: string[] = Array.isArray(params.reference_images) ? params.reference_images : [];
      for (const ref of rawRefs) {
        const resolved = resolveProjectMediaPath(ref, job.project_id);
        if (!resolved || !fs.existsSync(resolved)) {
          throw new Error(`A queued reference image is no longer available: ${ref}`);
        }
        refPaths.push(resolved);
      }

      const modelId = rawModelId;

      const targetResolution: "1080p" | "2K" = resolveFalImageResolution(params.resolution ?? params.quality);
      // The same default the estimate prices (budget.ts), for a job queued without one.
      const targetQuality = params.fal_quality || "low";

      const imageUrl = await generateImageWithFal({
        modelId,
        prompt: promptText,
        referenceImagePaths: refPaths,
        aspectRatio: params.aspect_ratio || "16:9",
        resolution: targetResolution,
        quality: targetQuality,
        falKey,
        onRequestEnqueued: (requestId) => recordFalRequest(worker, db, job, requestId, falKey),
        onProgress: (_msg, prog) => {
          worker.notify({ jobId: job.id, status: "running", progress: Math.min(0.9, Math.max(0.05, prog ?? 0.5)) });
        },
      });

      const imageCostEst = estimateFalImageCost({
        modelId,
        resolution: targetResolution,
        quality: targetQuality,
        referenceCount: refPaths.length,
      });
      worker.currentJobFalCost = {
        usd: imageCostEst.totalUsd,
        details: imageCostEst.breakdown || `${modelId} (${targetQuality} quality @ ${targetResolution})`,
      };

      worker.notify({ jobId: job.id, status: "running", progress: 0.92 });
      worker.assertLive(db, job);
      await landFalStill(worker, job, db, { ...params, prompt: promptText }, imageUrl);
    } else {
      throw new Error(`Job type ${job.type} is not supported on FAL.AI backend`);
    }
  } catch (err: any) {
    console.error(`FAL.AI job ${job.id} failed:`, err);

    const currentJob = db.prepare("SELECT remote_id, status FROM jobs WHERE id = ?").get(job.id) as
      { remote_id: string | null; status: string } | undefined;
    const recordedRequestId = currentJob?.remote_id;

    if (recordedRequestId && currentJob?.status !== "canceled" && !worker.cancelRequested.has(job.id)) {
      if (!isTerminalFalError(err)) {
        // A remote request was accepted and enqueued on FAL before a transient transport error occurred.
        // Transport/polling errors must NOT mark the job as 'failed' — the remote generation
        // may still be running or completing. Leaving status as 'running' ensures startup
        // recovery (and the worker tick) can poll and safely reconcile the remote work.
        const pauseReason = isAuthFalError(err)
          ? `FAL authentication or credentials error: ${err.message} — recovery paused until credentials are corrected.`
          : `Transport or polling error communicating with FAL: ${err.message}`;
        logWarn("fal", `Polling interrupted for job ${job.id} (FAL request ${recordedRequestId})`, pauseReason);
        worker.setBackendAvailability(false, "FAL.ai", "https://fal.ai", pauseReason, "fal");
        return;
      }
    }

    worker.failJob(db, job, err.message);
  }
}

/*
  FAL clones a voice into a speaker embedding once. The embedding is cached
  in the app cache by the sample's fingerprint (fal-embedding.ts), so a changed sample or transcript
  makes a new one and every later line reuses it; it is uploaded per line
  because FAL's own file URLs are not promised to last.
*/
/** Clones under way, by embedding path: two lines in the same new voice pay for one clone. */
const cloning = new Map<string, Promise<string>>();

async function voiceEmbedding(
  worker: WorkerContext,
  voice: ResolvedVoice,
  falKey: string,
  db: Database.Database,
  job: QueueJob,
): Promise<string> {
  const cached = falEmbeddingPath(voice);
  if (fs.existsSync(cached)) return cached;
  const pending = cloning.get(cached);
  if (pending) {
    // The other job's cancel or failure is not this one's: without its embedding, this job clones it.
    await pending.catch(() => null);
    worker.assertLive(db, job);
    return voiceEmbedding(worker, voice, falKey, db, job);
  }
  const clone = (async () => {
    const url = await cloneVoiceWithFal({ samplePath: voice.absolute, transcript: voice.transcript, falKey });
    worker.assertLive(db, job);
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    const part = `${cached}.${crypto.randomUUID()}.part`;
    try {
      await worker.download(job, db, (signal) => downloadMediaFile(url, part, signal));
      fs.renameSync(part, cached);
    } finally {
      fs.rmSync(part, { force: true });
    }
    return cached;
  })();
  cloning.set(cached, clone);
  try {
    return await clone;
  } finally {
    cloning.delete(cached);
  }
}

/** Ask FAL after an interrupted job: send its owed cancel, land what finished, or keep waiting. */
export async function recoverFalRun(worker: WorkerContext, job: QueueJob, db: Database.Database): Promise<Recovery> {
  if (!job.remote_id) {
    if (job.status === "canceled") {
      return "next";
    }
    worker.failJob(
      db,
      job,
      "The app restarted before a remote FAL request ID was confirmed. Check your FAL dashboard before retrying to avoid duplicate charges.",
    );
    return "next";
  }

  const falKey = resolveFalApiKey(db);
  if (!falKey) {
    const reason = "FAL API key is not configured in Settings — recovery paused.";
    logWarn("fal", `Recovery paused for job ${job.id} (FAL request ${job.remote_id})`, reason);
    worker.setBackendAvailability(false, "FAL.ai", "https://fal.ai", reason, "fal");
    return "hold";
  }

  const isImage = job.type === "image_generate";
  const isAudioTts = job.type === "audio_tts";
  let jobParams: any = {};
  try {
    jobParams = JSON.parse(job.params_json);
  } catch {}
  let endpoint: string;
  try {
    endpoint = falEndpointOf(job.type, jobParams);
  } catch (error: any) {
    worker.failJob(db, job, `${error.message} Check your FAL dashboard for request ${job.remote_id} before retrying.`);
    return "next";
  }

  if (job.status === "canceled") {
    try {
      await cancelFalJob(endpoint, job.remote_id, falKey);
      db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = ? AND status = 'canceled'").run(job.id);
      worker.cancelRequested.delete(job.id);
      return "next";
    } catch (err: any) {
      logWarn("fal", "Remote FAL cancel failed", err?.message);
      // Retain the remote request ID on cancellation failure so work remains reconcilable.
      worker.setBackendAvailability(false, "FAL.ai", "https://fal.ai", `Remote cancellation failed: ${err.message}`, "fal");
      return "hold";
    }
  }

  try {
    const rec = await recoverFalJob(endpoint, job.remote_id, falKey);
    if (rec.status === "COMPLETED" && isMediaJob(job.type)) {
      await processMediaJob(worker, job, db, { data: rec.data });
    } else if (rec.status === "COMPLETED") {
      /*
        After a restart nothing in this process priced the job, so its
        price is the one recorded when it was queued. A dropped wait in
        this same process keeps the price its dispatch worked out.
      */
      if (worker.falCostJobId !== job.id || !worker.currentJobFalCost) {
        worker.currentJobFalCost = {
          usd: typeof jobParams.cost?.estimated_usd === "number" ? jobParams.cost.estimated_usd : null,
          details: `${endpoint} (${jobParams.cost?.details ?? "estimated when queued"})`,
        };
        worker.falCostJobId = job.id;
      }
      if (job.type === "audio_generate" && (rec.audioUrl || rec.videoUrl)) {
        await storeGeneratedAudio(worker, job, db, jobParams, rec);
      } else if (isAudioTts && rec.audioUrl) {
        await landFalSpeech(worker, job, db, jobParams, rec.audioUrl, endpoint);
      } else if (isImage && rec.imageUrl) {
        await landFalStill(worker, job, db, jobParams, rec.imageUrl);
      } else if (rec.videoUrl) {
        const snapshot = jobParams.snapshot as GenerationSnapshot | undefined;
        await landFalVideo(
          worker,
          job,
          db,
          jobParams,
          { url: rec.videoUrl, expandedPrompt: rec.expandedPrompt },
          {
            durationS: snapshot?.output.duration_s || jobParams.duration_s || 5,
            modelId: endpoint,
            promptText: snapshot?.text.prompt || "",
          },
        );
      } else {
        worker.failJob(db, job, "Remote FAL generation completed but returned no media URL.");
      }
    } else if (rec.status === "FAILED") {
      worker.failJob(db, job, rec.error || "Remote FAL execution reported failure.");
    } else {
      // Still rendering there: asked again next tick. The others are checked meanwhile, and a running row keeps this slot busy.
      return "next";
    }
  } catch (err: any) {
    // A download that was not recorded was already removed where it landed (landFalResult).
    if (err instanceof JobCanceledError || !worker.isLive(db, job)) {
      return "hold";
    }
    if (outputIsGone(job.id, err)) {
      worker.failJob(
        db,
        job,
        `FAL finished this request but its file is gone: ${err.message} Check your FAL dashboard for request ${job.remote_id}.`,
      );
      return "next";
    }
    if (isAuthFalError(err)) {
      const pauseReason = `FAL authentication error: ${err.message} — recovery paused until credentials are corrected.`;
      logWarn("fal", `Recovery paused for job ${job.id} (FAL request ${job.remote_id})`, pauseReason);
      worker.setBackendAvailability(false, "FAL.ai", "https://fal.ai", pauseReason, "fal");
      return "hold";
    }
    if (isTerminalFalError(err)) {
      worker.failJob(db, job, `Remote FAL execution failed: ${err.message}`);
      return "next";
    }
    worker.setBackendAvailability(false, "FAL.ai", "https://fal.ai", `Recovery paused: ${err.message}`, "fal");
    return "hold";
  }
  return "next";
}
