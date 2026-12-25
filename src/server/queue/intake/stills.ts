import Database from "better-sqlite3";
import { type ImageQuality, resolveFalImageDimensions, resolveImageDimensions, STORYBOARD_IMAGE_QUALITY } from "../../../media/dims";
import { draftPanelPrompt, type StoryboardReference } from "../../../prompt/panel-draft";
import { QWEN_STILLS_MODEL, QWEN_STILLS_TURBO_MODEL } from "../../../providers/fixtures";
import { buildQwenImageGraph, QWEN_IMAGE_MODEL, QWEN_IMAGE_TURBO_MODEL } from "../../comfy/graphs/qwen_image";
import { reseedGraph } from "../../comfy/reseed";
import { refused } from "../../errors";
import { isStoredProjectMediaPath, resolveProjectMediaPath, storedFolderMediaPath } from "../../media/paths";
import {
  findEntityMedia,
  findFolderShot,
  folderCastStills,
  folderProjectRecord,
  type FolderShot,
  listFolderAssets,
} from "../../project-fs/folder-inputs";
import type { FolderJobTarget } from "../../project-fs/land";
import type { ScannedProject } from "../../project-fs/scan";
import { getAsset } from "../../project/assets";
import { computeFileFingerprint } from "../../prompt/snapshot";
import { resolveGenerationRouting, type RoutingSnapshot } from "../../providers/routing";
import {
  buildComfyWorkflowGraph,
  estimateFalStillWorkflowCost,
  falWorkflowEndpoint,
  falWorkflowResolution,
  getWorkflowPlugin,
  refuseTooManyReferences,
} from "../../workflows/plugins";
import { clampCount, queueBatch, queueJob } from "./reserve";

/* Reference stills and storyboards. */

/**
 * The ComfyUI stills graph for the checkpoint routing fixed.
 *
 * This is the one place that turns routing's model into a graph, so an asset
 * sheet and a storyboard can never be built by different checkpoints.
 */
function buildStillsGraph(
  routing: RoutingSnapshot,
  input: { prompt: string; width: number; height: number; seed: number; referenceImages: string[] },
): { graph: Record<string, any>; checkpoint: string } {
  const modelId = routing.model_id;
  if (routing.workflow_id) {
    const plugin = getWorkflowPlugin(routing.workflow_id);
    if (!plugin || plugin.kind !== "image" || plugin.runtime.type !== "comfyui") {
      throw Object.assign(new Error(`The workflow plugin '${routing.workflow_id}' is no longer a valid still workflow.`), { status: 404 });
    }
    // Each take is built from the plugin, so its seed lands wherever the plugin binds it.
    const graph = buildComfyWorkflowGraph(plugin.runtime, {
      prompt: input.prompt,
      seed: input.seed,
      width: input.width,
      height: input.height,
      reference_images: input.referenceImages,
    });
    return { graph, checkpoint: modelId };
  }
  if (modelId === QWEN_STILLS_MODEL) {
    return { graph: buildQwenImageGraph(input), checkpoint: QWEN_IMAGE_MODEL };
  }
  if (modelId === QWEN_STILLS_TURBO_MODEL) {
    return { graph: buildQwenImageGraph({ ...input, turbo: true }), checkpoint: QWEN_IMAGE_TURBO_MODEL };
  }
  throw new Error(`No ComfyUI stills graph for model '${modelId}'.`);
}

/**
 * What a job keeps of the FAL plugin routing fixed: its endpoint, body,
 * resolution and price, so a later edit to the file changes no queued work.
 * Empty for any other still. More references than it takes are refused.
 */
function falStillWorkflow(routing: RoutingSnapshot, quality: string, referenceCount: number) {
  if (routing.provider !== "fal" || !routing.workflow_id) return {};
  const plugin = getWorkflowPlugin(routing.workflow_id);
  if (!plugin || plugin.kind !== "image" || plugin.runtime.type !== "fal") {
    throw Object.assign(new Error(`The workflow plugin '${routing.workflow_id}' is no longer a valid still workflow.`), { status: 404 });
  }
  refuseTooManyReferences(plugin, referenceCount);
  const entry = falWorkflowEndpoint(plugin, referenceCount > 0 ? "Ref2VA" : "T2VA");
  const resolution = falWorkflowResolution(plugin, quality);
  const cost = estimateFalStillWorkflowCost(plugin.runtime.pricing, resolution);
  return {
    resolution,
    workflow: { id: plugin.id, name: plugin.name, runtime: "fal", endpoint: entry.endpoint, input: entry.input, resolution },
    cost: { estimated_usd: cost.totalUsd, details: `${plugin.name}: ${cost.breakdown}` },
  };
}

/** Another take of a stills graph: a plugin's is rebuilt, since its seed may sit on any input. */
function reseedStills(
  routing: RoutingSnapshot,
  graph: Record<string, any>,
  seed: number,
  input: { prompt: string; width: number; height: number; referenceImages: string[] },
): Record<string, any> {
  return routing.workflow_id ? buildStillsGraph(routing, { ...input, seed }).graph : reseedGraph(graph, seed);
}

export interface EnqueueAssetImageOptions {
  renderPreset?: "draft" | "final";
  projectId: string;
  assetId?: string | null;
  connectionId?: string;
  provider?: "fal" | "local" | "modal" | "runninghub";
  role?: string;
  prompt: string;
  aspectRatio: string;
  /** dims.ts image quality tier ("1080p"/"2K") — the caller's requested tier. */
  imageQuality: string;
  falQuality?: "low" | "medium" | "high";
  referenceImages?: string[];
  seed?: number;
  count?: number;
  label?: string | null;
  /** FAL resolution tier requested by the caller ("1080p" / "2K"). */
  resolution?: string;
  /** A project folder destination; the worker lands the still there instead of writing a row. */
  folder?: FolderJobTarget;
  /** A still workflow plugin id; omitted renders with the provider's built-in model. */
  workflow?: string | null;
  /** Qwen Image 2.1 Turbo (not on FAL); recorded in the routing snapshot. */
  turbo?: boolean;
  notify: boolean;
  db: Database.Database;
}

export interface EnqueueAssetImageResult {
  jobIds: string[];
  routing: RoutingSnapshot;
  modelId: string;
}

export function enqueueAssetImage(opts: EnqueueAssetImageOptions): EnqueueAssetImageResult {
  const db = opts.db;
  const asset = opts.assetId ? getAsset(opts.assetId, db, opts.projectId) : null;
  if (opts.assetId && (!asset || asset.project_id !== opts.projectId)) {
    const err: any = new Error(`Asset '${opts.assetId}' does not belong to project '${opts.projectId}'`);
    err.status = 400;
    throw err;
  }
  const folder: FolderJobTarget =
    opts.folder ??
    (asset && asset.kind !== "storyboard"
      ? { target_id: asset.id, target_kind: asset.kind, subfolder: "images", role: asset.kind === "character" ? "sheet" : "view" }
      : { target_id: null, target_kind: null, subfolder: "images", role: "view" });

  const count = clampCount(opts.count);
  const referenceImages = opts.referenceImages || [];
  for (const refPath of referenceImages) {
    if (!isStoredProjectMediaPath(refPath, opts.projectId)) {
      const err: any = new Error(`Reference image does not belong to project '${opts.projectId}': ${refPath}`);
      err.status = 400;
      throw err;
    }
  }
  // What each reference was when queued: the worker refuses the job if one changed since.
  const referenceFingerprints = referenceImages.map((file_path) => {
    const absolute = resolveProjectMediaPath(file_path, opts.projectId);
    const fingerprint = absolute && computeFileFingerprint(absolute);
    if (!fingerprint) throw Object.assign(new Error(`Reference image is missing: ${file_path}`), { status: 400 });
    return { file_path, fingerprint };
  });
  const routing = resolveGenerationRouting(
    {
      kind: "image",
      referenceCount: referenceImages.length,
      provider: opts.provider,
      connection_id: opts.connectionId,
      workflow: opts.workflow,
      turbo: opts.turbo,
    },
    db,
  );
  const isFalImage = routing.provider === "fal";
  const falWorkflow = falStillWorkflow(routing, opts.resolution ?? opts.imageQuality, referenceImages.length);
  const dims = resolveImageDimensions(opts.aspectRatio, opts.imageQuality);
  const firstSeed = opts.seed ?? Math.floor(Math.random() * 1000000000);

  // Store the dimensions actually sent in job params, fixing the 1088/1080 mismatch
  let width = dims.width;
  let height = dims.height;
  if (isFalImage) {
    const falDims = resolveFalImageDimensions(opts.aspectRatio, opts.imageQuality);
    width = falDims.width;
    height = falDims.height;
  }

  // A FAL image job is never built-and-discarded a Comfy graph, and never
  // carries a Qwen checkpoint filename — the two providers must not share a
  // grouping key in `selectNextJob`.
  let baseGraph: Record<string, any> | undefined;
  let checkpoint: string | undefined;
  if (isFalImage) {
    checkpoint = undefined;
  } else {
    ({ graph: baseGraph, checkpoint } = buildStillsGraph(routing, {
      prompt: opts.prompt,
      width: dims.width,
      height: dims.height,
      seed: firstSeed,
      referenceImages,
    }));
  }

  const modelId = routing.model_id;

  const takes: Array<{ seed: number; graph?: Record<string, any> }> = [{ seed: firstSeed, graph: baseGraph }];
  for (let i = 1; i < count; i++) {
    const takeSeed = Math.floor(Math.random() * 1000000000);
    takes.push({
      seed: takeSeed,
      graph: baseGraph
        ? reseedStills(routing, baseGraph, takeSeed, {
            prompt: opts.prompt,
            width: dims.width,
            height: dims.height,
            referenceImages,
          })
        : undefined,
    });
  }

  const jobIds: string[] = queueBatch(db, opts.notify, () =>
    takes.map((take) =>
      queueJob(
        {
          project_id: opts.projectId,
          type: "image_generate",
          backend_id: routing.connection_id || null,
          /*
          Every key is built here, never spread from caller params: a caller's
          `snapshot.routing.model_id` would name the paid endpoint the job runs on.
        */
          params: {
            routing,
            ...(opts.label ? { label: opts.label } : {}),
            ...(opts.resolution ? { resolution: opts.resolution } : {}),
            folder,
            prompt: opts.prompt,
            asset_id: opts.assetId ?? undefined,
            role: opts.role || "view",
            reference_images: referenceImages,
            reference_fingerprints: referenceFingerprints,
            seed: take.seed,
            width,
            height,
            aspect_ratio: opts.aspectRatio,
            quality: opts.imageQuality,
            render_preset: opts.renderPreset,
            ...(falWorkflow.workflow ? {} : { fal_quality: opts.falQuality }),
            ...falWorkflow,
            model_id: modelId,
            checkpoint,
            promptGraph: take.graph,
          },
        },
        db,
        { notify: opts.notify },
      ),
    ),
  );

  return { jobIds, routing, modelId };
}

export interface EnqueueShotStoryboardResult {
  jobIds: string[];
  routing: RoutingSnapshot;
  prompt: string;
  referenceImages: string[];
}

/** A storyboard cannot be drafted yet; the message says what the user must do. */
export class StoryboardNotReadyError extends Error {
  status = 409;
}

/** Folder-relative stills an agent chose for a storyboard, in place of the defaults. */
export interface StoryboardReferenceChoice {
  /** Replace the cast stills (opening) or add stills beside the source frame (closing). */
  references?: string[];
  /** Appended after everything else. */
  extra?: string[];
  /** Closing only: the shot's Start frame (default), no source frame, or another still. */
  from?: "start" | "none" | { path: string };
}

/**
 * The stills a folder storyboard is drawn from, with the role each plays in the
 * drafted prompt. An image owned by an asset keeps that asset's role and name;
 * anything else is a plain reference the draft does not describe.
 */
export function folderStoryboardReferences(
  scan: ScannedProject,
  found: FolderShot,
  slot: "start" | "end",
  choice: StoryboardReferenceChoice = {},
): { references: StoryboardReference[]; referenceImages: string[] } {
  const projectId = scan.project!.id;
  const references: StoryboardReference[] = [];
  const referenceImages: string[] = [];
  const assets = listFolderAssets(scan);
  const add = (relative: string, reference?: StoryboardReference) => {
    const owner = assets.find(({ entity }) => entity.media.some((media) => media.path === relative));
    references.push(reference ?? (owner ? { role: owner.kind, name: owner.entity.data.name } : { role: "reference" }));
    referenceImages.push(storedFolderMediaPath(projectId, relative));
  };

  if (slot === "end") {
    const from = choice.from ?? "start";
    if (from === "start") {
      const conditioning = found.shot.data.conditioning;
      const startPath = conditioning && conditioning.mode !== "references" ? conditioning.start : null;
      const start = startPath ? findEntityMedia(scan, found.shot.path, startPath) : null;
      if (!start)
        throw new StoryboardNotReadyError("Set conditioning.start to the opening still first; the closing frame is drawn from it.");
      add(start.path, { role: "start_frame" });
    } else if (from !== "none") {
      add(from.path, { role: "start_frame" });
    }
    for (const relative of choice.references ?? []) add(relative);
  } else if (choice.references) {
    for (const relative of choice.references) add(relative);
  } else {
    const cast = folderCastStills(scan, found);
    if (cast.missing.length) throw new StoryboardNotReadyError(`Generate or choose a favorite still for ${cast.missing.join(", ")} first.`);
    for (const { asset, still } of cast.references) add(still.path, { role: asset.kind, name: asset.entity.data.name });
  }
  for (const relative of choice.extra ?? []) add(relative);
  return { references, referenceImages };
}

/**
 * Queue a folder shot's opening or closing still.
 *
 * Rendered at the video's frame, so the chosen still reaches H3 without a
 * stretch or crop. The opening frame is drawn from the cast's favorite stills
 * (a cast member without one refuses the shot); the closing frame from the
 * shot's Start frame alone, since handing the model a person a second time as
 * their sheet made it draw them twice. Nothing here edits `shot.json`; the agent or the user sets
 * `conditioning` once a still is chosen.
 */
export function enqueueFolderShotStoryboard(opts: {
  scan: ScannedProject;
  shotId: string;
  slot: "start" | "end";
  promptOverride?: string;
  seed?: number;
  count?: number;
  choice?: StoryboardReferenceChoice;
  /** STORYBOARD_IMAGE_QUALITY unless the call asks for another. */
  resolution?: ImageQuality;
  /** A still workflow plugin id; omitted renders with the provider's built-in model. */
  workflow?: string | null;
  /** Qwen Image 2.1 Turbo (not on FAL). */
  turbo?: boolean;
  notify: boolean;
  db: Database.Database;
}): EnqueueShotStoryboardResult {
  const { scan, db } = opts;
  const project = folderProjectRecord(scan);
  const found = findFolderShot(scan, opts.shotId);
  if (!found) throw Object.assign(new Error("Shot not found in this project folder."), { status: 404 });
  const plan = found.shot.data.storyboard_plan;
  const authored = opts.promptOverride;
  const description = (opts.slot === "start" ? plan?.first : plan?.last)?.trim();
  if (!authored?.trim() && !description) {
    throw new StoryboardNotReadyError(
      `No ${opts.slot === "start" ? "opening" : "closing"} frame is planned in storyboard_plan. Describe it or pass a prompt.`,
    );
  }

  const { references, referenceImages } = folderStoryboardReferences(scan, found, opts.slot, opts.choice);

  const routing = resolveGenerationRouting(
    { kind: "image", referenceCount: referenceImages.length, workflow: opts.workflow, turbo: opts.turbo },
    db,
  );
  const prompt = authored?.trim()
    ? authored
    : draftPanelPrompt({
        slot: opts.slot,
        description: description!,
        references,
        referenceStyle: routing.provider === "fal" ? "ordinal" : "tagged",
        aspectRatio: project.aspect_ratio,
        shotSize: found.shot.data.shot_size ?? null,
        cameraMotion: found.shot.data.camera?.motion ?? null,
        styleId: project.style_preset,
      });

  const isFal = routing.provider === "fal";
  // A storyboard is drawn at its own size, not the project's image quality; the take scales it down.
  const quality = opts.resolution ?? STORYBOARD_IMAGE_QUALITY;
  const frame = resolveImageDimensions(project.aspect_ratio, quality);
  const falWorkflow = falStillWorkflow(routing, quality, referenceImages.length);
  const firstSeed = opts.seed ?? Math.floor(Math.random() * 1000000000);
  let baseGraph: Record<string, any> | undefined;
  let checkpoint: string | undefined;
  if (!isFal) {
    ({ graph: baseGraph, checkpoint } = buildStillsGraph(routing, {
      prompt,
      width: frame.width,
      height: frame.height,
      seed: firstSeed,
      referenceImages,
    }));
  }
  const takes: Array<{ seed: number; graph?: Record<string, any> }> = [{ seed: firstSeed, graph: baseGraph }];
  for (let i = 1; i < clampCount(opts.count); i++) {
    const seed = Math.floor(Math.random() * 1000000000);
    takes.push({
      seed,
      graph: baseGraph
        ? reseedStills(routing, baseGraph, seed, {
            prompt,
            width: frame.width,
            height: frame.height,
            referenceImages,
          })
        : undefined,
    });
  }
  const folder: FolderJobTarget = {
    target_id: found.shot.data.id,
    target_kind: "shot",
    subfolder: "storyboards",
    role: opts.slot === "start" ? "opening" : "closing",
  };
  const referenceFingerprints = referenceImages.map((file_path) => {
    const absolute = resolveProjectMediaPath(file_path, project.id);
    const fingerprint = absolute ? computeFileFingerprint(absolute) : null;
    if (!fingerprint) throw refused("Storyboard reference is missing or outside this project.");
    return { file_path, fingerprint };
  });
  const jobIds = queueBatch(db, opts.notify, () =>
    takes.map((take) =>
      queueJob(
        {
          project_id: project.id,
          type: "image_generate",
          backend_id: routing.connection_id || null,
          params: {
            routing,
            folder,
            prompt,
            reference_images: referenceImages,
            reference_fingerprints: referenceFingerprints,
            seed: take.seed,
            width: frame.width,
            height: frame.height,
            aspect_ratio: project.aspect_ratio,
            quality,
            ...(falWorkflow.workflow ? {} : { fal_quality: "medium" }),
            ...falWorkflow,
            model_id: routing.model_id,
            checkpoint,
            promptGraph: take.graph,
          },
        },
        db,
        { notify: opts.notify },
      ),
    ),
  );
  return { jobIds, routing, prompt, referenceImages };
}
