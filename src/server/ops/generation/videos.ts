import type Database from "better-sqlite3";
import { h3QualityRefusal, isH3VideoQuality, RENDER_PRESETS } from "../../../media/dims";
import { getDb } from "../../db/connection";
import { findFolderShot, folderConditioning, folderProjectRecord } from "../../project-fs/folder-inputs";
import { currentTake, SHOT_NOT_FOUND } from "../../project-fs/scan";
import { getRememberedProvider } from "../../providers/routing";
import { enqueueFolderShotVideo } from "../../queue/intake";
import { refuseFalVideoWithoutWorkflow, requireWorkflowPlugin } from "../../workflows/plugins";
import {
  type GenerationBatchResult,
  type GenerationItemResult,
  onePerProject,
  NAMED_TWICE,
  QUEUE_BEHIND_HINT,
  RERENDER_HINT,
  run,
  type SpendOptions,
} from "./batch";
import { folderContext, pendingWork, videoReferenceAttachments } from "./context";
import { turboFor } from "./engines";
import { videoEstimate, workflowEstimate } from "./prices";

async function generateVideosNow(
  project: string,
  input: SpendOptions & {
    shots: string[];
    prompt?: string;
    workflow?: string;
    /** MiniMax H3 with the Turbo LoRAs, not on FAL. */
    turbo?: boolean;
    count?: number;
    /** Framing and tier for this render only; omitted inherits the project's or the quality preset's. */
    aspect_ratio?: string;
    video_quality?: string;
    /** Stills or video clips sent beside the shot's conditioning. */
    references?: string[];
    /** The speech to render against: omitted, the shot's current speech; null, none; an id, that clip. */
    guide_speech?: string | null;
  },
  db: Database.Database = getDb(),
): Promise<GenerationBatchResult> {
  const ctx = await folderContext(project, db);
  const provider = getRememberedProvider(db).provider;
  const plugin = input.workflow ? requireWorkflowPlugin(input.workflow, "video", provider) : null;
  if (!plugin && provider === "fal") refuseFalVideoWithoutWorkflow();
  const turbo = turboFor(ctx, "video", input.turbo, provider, plugin?.id);
  const preset = input.quality ? RENDER_PRESETS[input.quality] : null;
  const videoQuality = input.video_quality ?? preset?.video_quality;
  if (ctx.scan.project && (videoQuality || input.aspect_ratio)) {
    ctx.scan.project = {
      ...ctx.scan.project,
      ...(videoQuality ? { video_quality: videoQuality } : {}),
      ...(input.aspect_ratio ? { aspect_ratio: input.aspect_ratio } : {}),
    } as typeof ctx.scan.project;
  }
  const quality = folderProjectRecord(ctx.scan).video_quality;
  const extraMediaReferences = videoReferenceAttachments(ctx, input.references);
  const addedImages = extraMediaReferences.filter((ref) => ref.kind === "image").map((ref) => ref.file_path);
  const pending = pendingWork(ctx);
  const count = Math.max(1, Math.min(4, Math.trunc(input.count ?? 1)));
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string; notes?: string[] }>>();

  const named = new Set<string>();
  for (const target of input.shots) {
    const found = findFolderShot(ctx.scan, target);
    if (!found) {
      plan.push({ target, status: "failed", reason: SHOT_NOT_FOUND });
      continue;
    }
    if (named.has(found.shot.data.id)) {
      plan.push({ target, status: "skipped", reason: NAMED_TWICE });
      continue;
    }
    named.add(found.shot.data.id);
    if (!input.queue_behind && pending.has(`${found.shot.data.id}:take`)) {
      plan.push({ target, status: "skipped", reason: "A take for this shot is already queued.", hint: QUEUE_BEHIND_HINT });
      continue;
    }
    if (currentTake(found.shot) && !input.rerender) {
      plan.push({ target, status: "skipped", reason: "This shot already has a take.", hint: RERENDER_HINT });
      continue;
    }
    if (!plugin && !isH3VideoQuality(quality)) {
      plan.push({ target, status: "failed", reason: h3QualityRefusal(quality) });
      continue;
    }
    const waiting = folderConditioning(ctx.scan, found).waiting;
    if (waiting) {
      plan.push({ target, status: "waiting", reason: waiting });
      continue;
    }
    const item: GenerationItemResult = {
      target,
      status: "queued",
      estimate_usd: plugin
        ? workflowEstimate(plugin, provider, ctx, found, count, addedImages)
        : videoEstimate(provider, ctx, found, count, turbo),
    };
    plan.push(item);
    enqueue.set(item, async () => {
      const queued = await enqueueFolderShotVideo({
        scan: ctx.scan,
        shotId: found.shot.data.id,
        promptOverride: input.prompt,
        seed: input.seed,
        renderPreset: input.quality,
        count,
        workflow: plugin?.id,
        turbo,
        aspectRatio: input.aspect_ratio,
        videoQuality,
        extraMediaReferences,
        guideSpeech: input.guide_speech,
        notify: false,
        db,
      });
      return { job_ids: queued.jobIds, prompt: queued.inputs.promptText, notes: queued.notes };
    });
  }
  return run(ctx, input, plan, enqueue);
}

export const generateVideos = onePerProject(generateVideosNow);
