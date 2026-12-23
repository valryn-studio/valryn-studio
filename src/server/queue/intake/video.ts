import Database from "better-sqlite3";
import { h3QualityRefusal, isH3VideoQuality, MAX_DURATION_S, MIN_DURATION_S } from "../../../media/dims";
import type { FalCostEstimate } from "../../../providers/fal-cost";
import { ENDPOINT_FIXTURES, H3_TURBO_MODEL } from "../../../providers/fixtures";
import { reseedGraph } from "../../comfy/reseed";
import { refused } from "../../errors";
import { resolveProjectMediaPath } from "../../media/paths";
import { findFolderShot, folderConditioning, folderProjectRecord } from "../../project-fs/folder-inputs";
import type { FolderJobTarget } from "../../project-fs/land";
import { mediaId, projectModel } from "../../project-fs/model";
import { currentSpeech, type ScannedProject } from "../../project-fs/scan";
import { getShot } from "../../project/shots";
import {
  buildComfyGraphFromInputs,
  buildShotGenerationSnapshot,
  resolveShotInputs,
  type ShotResolvedInputs,
  validateSnapshotInputs,
} from "../../prompt/compose";
import { resolveGenerationRouting, type RoutingSnapshot } from "../../providers/routing";
import {
  buildComfyWorkflowGraph,
  estimateFalWorkflowCost,
  falWorkflowEndpoint,
  falWorkflowResolution,
  getWorkflowPlugin,
  type WorkflowPlugin,
} from "../../workflows/plugins";
import { speechMatchesShot } from "../voice-guide";
import { clampCount, queueBatch, queueJob } from "./reserve";

/* Takes: a shot rendered by the built-in H3 graphs or by a workflow plugin. */

export interface EnqueueShotVideoOptions {
  /** A video workflow plugin id; omitted renders with the provider's built-in model. */
  workflow?: string | null;
  projectId: string;
  shotId: string;
  connectionId?: string;
  provider?: "fal" | "local" | "modal" | "runninghub";
  seed?: number;
  /** Byte-for-byte prompt override. Passed straight through to `resolveShotInputs`'s own override handling — never recomposed. */
  promptOverride?: string;
  duration_s?: number;
  /** Per-generation output framing. Omitted values inherit the project defaults. */
  aspectRatio?: string;
  videoQuality?: string;
  /** The draft/final preset the take was asked for, recorded on the job. */
  renderPreset?: "draft" | "final";
  extraMediaReferences?: Array<{
    id?: string;
    kind: "image" | "video" | "audio";
    file_path: string;
    label?: string | null;
  }>;
  /** Existing project audio generation to anchor with a Start frame on ComfyUI. */
  guideAudioGenerationId?: string;
  /** MiniMax H3 with the Turbo LoRAs (not on FAL); recorded in the routing snapshot. */
  turbo?: boolean;
  assetImageSelections?: Record<string, string[]>;
  count?: number;
  cost?: { estimated_usd?: number | null; details?: string } | FalCostEstimate;
  notify: boolean;
  db: Database.Database;
}

export interface EnqueueShotVideoResult {
  jobIds: string[];
  inputs: ShotResolvedInputs;
  snapshot: ReturnType<typeof buildShotGenerationSnapshot>;
  routing: RoutingSnapshot;
}

/**
 * The speech a take is guided by, checked against the shot, and the take length
 * that speech needs. Null when the take has no guide audio.
 */
function resolveGuideAudio(opts: EnqueueShotVideoOptions, shotDurationS: number | null | undefined) {
  if (!opts.guideAudioGenerationId) return null;
  const db = opts.db;
  const row = projectModel(opts.projectId, db)?.generations.find(
    (item) => item.id === opts.guideAudioGenerationId && item.media_kind === "audio",
  );
  if (!row) {
    const err: any = new Error("Guide audio not found in this project.");
    err.status = 404;
    throw err;
  }
  if (row.shot_id !== opts.shotId || !row.duration_s || !Number.isFinite(row.duration_s)) {
    throw refused("Only measured speech generated for this shot can guide its take.");
  }
  if (!speechMatchesShot(db, opts.projectId, opts.shotId, row)) {
    throw refused("This speech no longer matches the shot's character, voice, or dialogue. Generate fresh speech.");
  }
  const requestedDuration = guidedTakeSeconds(opts.duration_s ?? shotDurationS ?? 0, row.duration_s);
  if (requestedDuration > MAX_DURATION_S) throw refused("This speech is too long for a single MiniMax H3 take.");
  const resolved = resolveProjectMediaPath(row.file_path, opts.projectId);
  if (!resolved) {
    const err: any = new Error("Guide audio must belong to this project.");
    err.status = 400;
    throw err;
  }
  if (opts.provider === "fal") {
    throw refused("MiniMax H3 guide audio is only supported by Local, Modal and RunningHub.");
  }
  return { audio: { generation_id: row.id, file_path: row.file_path }, duration_s: requestedDuration };
}

export function enqueueShotVideo(opts: EnqueueShotVideoOptions): EnqueueShotVideoResult {
  const db = opts.db;
  const shot = getShot(opts.shotId, db, opts.projectId);
  if (!shot || shot.project_id !== opts.projectId) {
    const err: any = new Error(`Shot '${opts.shotId}' does not belong to project '${opts.projectId}'`);
    err.status = 400;
    throw err;
  }

  const count = clampCount(opts.count);

  const guide = resolveGuideAudio(opts, shot.duration_s);
  const guideAudio = guide?.audio ?? null;
  if (guide) opts = { ...opts, duration_s: guide.duration_s };

  const inputs = resolveShotInputs(opts.shotId, {
    seed: opts.seed,
    prompt: opts.promptOverride,
    duration_s: opts.duration_s,
    aspect_ratio: opts.aspectRatio,
    video_quality: opts.videoQuality,
    extraMediaReferences: opts.extraMediaReferences,
    assetImageSelections: opts.assetImageSelections,
    projectId: opts.projectId,
    db,
  });

  const routing = resolveGenerationRouting(
    {
      kind: "video",
      mode: inputs.shot.mode,
      provider: opts.provider,
      connection_id: opts.connectionId,
      workflow: opts.workflow,
      turbo: opts.turbo,
    },
    db,
  );

  // A workflow plugin takes guide audio only as a FAL audio reference; queueWorkflowTakes checks that it sends one.
  if (guideAudio && routing.workflow_id && routing.provider !== "fal") {
    throw Object.assign(
      new Error("Guide audio drives MiniMax H3 or a FAL workflow that sends {{reference_audio}}; render this shot with one of them."),
      { status: 400 },
    );
  }
  if (guideAudio && !routing.workflow_id) {
    if (routing.provider === "fal") throw refused("MiniMax H3 guide audio is only supported by Local, Modal and RunningHub.");
    if (inputs.shot.mode !== "Ref2VA" && !inputs.frameAnchors.start) throw refused("Guide audio needs a Start frame in frame mode.");
  }

  if (!routing.workflow_id && !isH3VideoQuality(inputs.project.video_quality, routing.provider))
    throw refused(h3QualityRefusal(inputs.project.video_quality, routing.provider));
  // FAL's MiniMax H3 renders the take's own tier.
  const resolution = routing.provider === "fal" && !routing.workflow_id ? inputs.project.video_quality : undefined;
  const { jobIds, snapshot } = queueVideoTakes({
    projectId: opts.projectId,
    inputs,
    routing,
    guideAudio,
    count,
    resolution,
    renderPreset: opts.renderPreset,
    cost: opts.cost,
    notify: opts.notify,
    db,
    folder: { target_id: inputs.shot.id, target_kind: "shot", subfolder: "takes", role: "take" },
  });

  return { jobIds, inputs, snapshot, routing };
}

/**
 * Snapshot, graph, and one job per take for a resolved shot.
 *
 * Every take is queued here, with the same snapshot, fingerprints, graph, and
 * reseeding.
 */
function queueVideoTakes(opts: {
  renderPreset?: "draft" | "final";
  projectId: string;
  inputs: ShotResolvedInputs;
  routing: RoutingSnapshot;
  guideAudio: { generation_id: string; file_path: string } | null;
  count: number;
  resolution?: string;
  cost?: EnqueueShotVideoOptions["cost"];
  folder?: FolderJobTarget;
  notify: boolean;
  db: Database.Database;
}): { jobIds: string[]; snapshot: ReturnType<typeof buildShotGenerationSnapshot> } {
  const { inputs, routing, guideAudio, count, db } = opts;
  const normalizedCost = opts.cost
    ? "totalUsd" in opts.cost
      ? { estimated_usd: opts.cost.totalUsd, details: opts.cost.breakdown }
      : opts.cost
    : undefined;

  const snapshot = buildShotGenerationSnapshot(inputs, routing, {
    ...(normalizedCost ? { destination_kind: "shot" as const, destination_id: inputs.shot.id, cost: normalizedCost } : {}),
    ...(guideAudio ? { guideAudio } : {}),
  });

  validateSnapshotInputs(snapshot, opts.projectId, db);

  if (routing.workflow_id) {
    const plugin = getWorkflowPlugin(routing.workflow_id);
    if (!plugin) throw Object.assign(new Error(`The workflow plugin '${routing.workflow_id}' is no longer valid.`), { status: 404 });
    return queueWorkflowTakes({ ...opts, plugin, snapshot });
  }

  const isFal = routing.provider === "fal";
  let baseGraph: Record<string, any> | undefined;
  let checkpoint = routing.model_id;
  const falMinimum = isFal ? ENDPOINT_FIXTURES[routing.model_id]?.supportedParams.durationRangeS?.[0] : undefined;
  if (falMinimum && inputs.duration.requested < falMinimum) {
    throw Object.assign(
      new Error(
        `FAL renders MiniMax H3 takes of ${falMinimum} s or longer; this shot is ${inputs.duration.requested} s. Use Local or Modal, or lengthen the shot.`,
      ),
      { status: 400 },
    );
  }

  if (!isFal) {
    const comfy = buildComfyGraphFromInputs(inputs, db, {
      guideAudioFilePath: guideAudio?.file_path,
      turbo: routing.model_id === H3_TURBO_MODEL,
    });
    baseGraph = comfy.graph;
    checkpoint = comfy.checkpoint;
  }

  const takes: Array<{ seed: number; graph?: Record<string, any> }> = [{ seed: inputs.seed, graph: baseGraph }];
  for (let i = 1; i < count; i++) {
    const takeSeed = Math.floor(Math.random() * 1000000000);
    takes.push({
      seed: takeSeed,
      graph: baseGraph ? reseedGraph(baseGraph, takeSeed) : undefined,
    });
  }

  const refImages = snapshot.media.references.filter((r) => r.kind === "image").map((r) => r.file_path);
  const refVideos = snapshot.media.references.filter((r) => r.kind === "video").map((r) => r.file_path);
  const refAudios = snapshot.media.references.filter((r) => r.kind === "audio").map((r) => r.file_path);

  const jobIds: string[] = queueBatch(db, opts.notify, () =>
    takes.map((take) =>
      queueJob(
        {
          project_id: opts.projectId,
          type: "video_generate",
          backend_id: routing.connection_id || null,
          params: {
            routing,
            snapshot,
            shot_id: inputs.shot.id,
            frame_anchors: {
              start: snapshot.media.frame_anchors.start,
              end: snapshot.media.frame_anchors.end,
            },
            mode: inputs.shot.mode,
            reference_images: refImages,
            reference_image_paths: refImages,
            reference_video_paths: refVideos,
            reference_audio_paths: refAudios,
            guide_audio_generation_id: guideAudio?.generation_id || null,
            duration_s: inputs.duration.actual,
            requested_duration_s: inputs.duration.requested,
            frames: inputs.duration.frames,
            fps: inputs.duration.fps,
            width: inputs.dims.width,
            height: inputs.dims.height,
            aspect_ratio: inputs.project.aspect_ratio,
            quality: inputs.project.video_quality,
            render_preset: opts.renderPreset,
            resolution: opts.resolution,
            seed: take.seed,
            checkpoint,
            model_id: routing.model_id || checkpoint,
            prompt_json: {
              text: inputs.promptText,
              authored_prompt: inputs.promptText,
              is_override: inputs.isOverride,
              format: inputs.draft.format,
              sections: inputs.draft.sections,
              task_prefix: inputs.draft.task_prefix,
            },
            ref_labels: snapshot.media.references.map((l) => ({
              ref_kind: l.kind,
              ref_id: l.id,
              label_kind: l.label_kind,
              label_index: l.label_index,
              file_path: l.file_path,
            })),
            promptGraph: take.graph,
            ...(opts.folder ? { folder: opts.folder } : {}),
          },
        },
        db,
        { notify: opts.notify },
      ),
    ),
  );

  return { jobIds, snapshot };
}

/**
 * Takes rendered by a workflow plugin instead of the built-in model.
 *
 * Everything the plugin cannot take is refused rather than dropped: a frame it
 * has no slot for, references it cannot send, a length outside its range. The
 * job keeps its own copy of what it was queued with (the FAL endpoint, body
 * and resolution, or the filled ComfyUI graph), so a later edit to the plugin
 * file changes no queued work.
 */
function queueWorkflowTakes(
  opts: Parameters<typeof queueVideoTakes>[0] & {
    plugin: WorkflowPlugin;
    snapshot: ReturnType<typeof buildShotGenerationSnapshot>;
  },
): { jobIds: string[]; snapshot: ReturnType<typeof buildShotGenerationSnapshot> } {
  const { plugin, snapshot, inputs, routing, count, db } = opts;
  const runtime = plugin.runtime;
  const refuse = (message: string): never => {
    throw Object.assign(new Error(message), { status: 400 });
  };
  const mode = inputs.shot.mode;
  const duration = Math.round(inputs.duration.requested);
  // Routing admits only video plugins here, and the schema requires their range.
  const [shortest, longest] = plugin.duration_s!;
  if (duration < shortest || duration > longest)
    refuse(`${plugin.name} renders takes of ${shortest}-${longest} s; this shot is ${duration} s.`);

  const start = snapshot.media.frame_anchors.start;
  const end = snapshot.media.frame_anchors.end;
  // Frame anchors are listed among the references too; only the rest are references.
  const references = snapshot.media.references.filter((ref) => ref.role !== "frame_start" && ref.role !== "frame_end");
  const imageRefs = references.filter((ref) => ref.kind === "image").map((ref) => ref.file_path);
  const audioRefs = [
    ...references.filter((ref) => ref.kind === "audio").map((ref) => ref.file_path),
    ...(opts.guideAudio ? [opts.guideAudio.file_path] : []),
  ];
  const takesAudio =
    runtime.type === "fal" && Object.values(falWorkflowEndpoint(plugin, mode).input).some((value) => value === "{{reference_audio}}");
  if (references.some((ref) => ref.kind === "video")) refuse(`${plugin.name} takes no video references; remove them.`);
  if (audioRefs.length && !takesAudio)
    refuse(
      `${plugin.name} takes no audio; remove the audio references and guide speech, or use a workflow that sends {{reference_audio}}.`,
    );
  if (mode !== "Ref2VA" && imageRefs.length > 0) refuse(`${plugin.name} sends references only for reference shots.`);

  const common = {
    routing,
    snapshot,
    shot_id: inputs.shot.id,
    mode,
    frame_anchors: { start, end },
    reference_images: imageRefs,
    reference_image_paths: imageRefs,
    duration_s: duration,
    requested_duration_s: inputs.duration.requested,
    width: inputs.dims.width,
    height: inputs.dims.height,
    aspect_ratio: inputs.project.aspect_ratio,
    quality: inputs.project.video_quality,
    render_preset: opts.renderPreset,
    model_id: routing.model_id,
    prompt_json: { text: inputs.promptText, authored_prompt: inputs.promptText, is_override: inputs.isOverride },
    ...(opts.folder ? { folder: opts.folder } : {}),
  };
  const seeds = [inputs.seed, ...Array.from({ length: count - 1 }, () => Math.floor(Math.random() * 1000000000))];

  if (runtime.type === "fal") {
    const entry = falWorkflowEndpoint(plugin, mode);
    const sends = (name: string) => Object.values(entry.input).some((value) => value === `{{${name}}}`);
    if (mode === "Ref2VA" && imageRefs.length === 0) refuse(`${plugin.name} needs at least one image reference.`);
    if (mode !== "Ref2VA" && mode !== "T2VA") {
      if (!start) refuse(`${plugin.name} needs a Start frame for a frame shot.`);
      if (end && !sends("end_frame")) refuse(`${plugin.name} takes no End frame; remove it or use the built-in model.`);
    }
    const resolution = falWorkflowResolution(plugin, inputs.project.video_quality);
    const cost = estimateFalWorkflowCost(runtime.pricing, resolution, duration);
    return {
      snapshot,
      jobIds: queueBatch(db, opts.notify, () =>
        seeds.map((seed) =>
          queueJob(
            {
              project_id: opts.projectId,
              type: "video_generate",
              backend_id: routing.connection_id || null,
              params: {
                // A seed the endpoint is never sent is not recorded as the take's.
                ...common,
                seed: sends("seed") ? seed : null,
                resolution,
                ...(audioRefs.length
                  ? { reference_audio_paths: audioRefs, guide_audio_generation_id: opts.guideAudio?.generation_id ?? null }
                  : {}),
                workflow: { id: plugin.id, name: plugin.name, runtime: "fal", endpoint: entry.endpoint, input: entry.input, resolution },
                cost: { estimated_usd: cost.totalUsd, details: `${plugin.name}: ${cost.breakdown}` },
              },
            },
            db,
            { notify: opts.notify },
          ),
        ),
      ),
    };
  }

  if (runtime.references) {
    if (mode !== "Ref2VA") refuse(`${plugin.name} renders reference shots only.`);
    if (imageRefs.length === 0) refuse(`${plugin.name} needs at least one image reference.`);
    if (imageRefs.length > runtime.references.max)
      refuse(`${plugin.name} takes up to ${runtime.references.max} image references; this shot has ${imageRefs.length}.`);
  } else if (imageRefs.length > 0) refuse(`${plugin.name} takes no references; use a frame shot or the built-in model.`);
  if (start && !runtime.inputs.start_frame) refuse(`${plugin.name} takes no Start frame; remove it or use the built-in model.`);
  if (end && !runtime.inputs.end_frame) refuse(`${plugin.name} takes no End frame; remove it or use the built-in model.`);
  return {
    snapshot,
    jobIds: queueBatch(db, opts.notify, () =>
      seeds.map((seed) =>
        queueJob(
          {
            project_id: opts.projectId,
            type: "video_generate",
            backend_id: routing.connection_id || null,
            params: {
              ...common,
              seed,
              frames: inputs.duration.frames,
              fps: inputs.duration.fps,
              workflow: { id: plugin.id, name: plugin.name, runtime: "comfyui" },
              checkpoint: routing.model_id,
              promptGraph: buildComfyWorkflowGraph(runtime, {
                prompt: inputs.promptText,
                seed,
                width: inputs.dims.width,
                height: inputs.dims.height,
                frames: inputs.duration.frames,
                fps: inputs.duration.fps,
                start_frame: start,
                end_frame: end,
                ...(runtime.references ? { reference_images: imageRefs } : {}),
              }),
              ...(routing.provider === "local" ? { cost: { estimated_usd: 0, details: "Local compute" } } : {}),
            },
          },
          db,
          { notify: opts.notify },
        ),
      ),
    ),
  };
}

/** Seconds of speech plus this much room for the action around it. */
export const GUIDE_SPEECH_ROOM_S = 1.25;

/** A speech-guided take's length: the shot's own seconds, or its speech plus room when that is longer. */
export function guidedTakeSeconds(shotSeconds: number, speechSeconds: number): number {
  return Math.max(MIN_DURATION_S, shotSeconds, Math.ceil(speechSeconds + GUIDE_SPEECH_ROOM_S));
}

/**
 * Whether a folder shot's current speech guides its take, as intake decides
 * it: the speech id and length when it does, else a note saying why not.
 * `estimate` asks the same question so it prices what intake will reserve.
 */
export function folderGuideSpeech(
  scan: ScannedProject,
  found: NonNullable<ReturnType<typeof findFolderShot>>,
  db: Database.Database,
  options: { workflow?: string | null; provider: string },
): { id?: string; duration_s?: number; note?: string } | null {
  const speech = currentSpeech(found.shot);
  if (!speech) return null;
  const project = folderProjectRecord(scan);
  const speechId = mediaId(project.id, speech);
  const row = projectModel(project.id, db)?.generations.find((item) => item.id === speechId);
  if (options.workflow) return { note: "Guide audio drives MiniMax H3 only; the shot's speech was not sent to the workflow." };
  if (options.provider === "fal") return { note: "FAL cannot take guide audio; the shot's speech was not sent." };
  if (!row?.duration_s || !speechMatchesShot(db, project.id, found.shot.data.id, row)) {
    return { note: "The shot's current speech does not match its dialogue and voice, so the take was rendered without it." };
  }
  return { id: speechId, duration_s: row.duration_s };
}

/**
 * Queue takes of a folder shot: `enqueueShotVideo`, with the shot's current
 * speech (its favorite, else its newest) as guide audio unless the caller
 * chose one.
 *
 * An implied speech is not picked, so where a guide cannot go (FAL), or where
 * it limits the takes to one, the render goes ahead and a note says so. Every
 * guide-audio rule itself is `enqueueShotVideo`'s.
 */
export function enqueueFolderShotVideo(opts: {
  scan: ScannedProject;
  shotId: string;
  promptOverride?: string;
  seed?: number;
  count?: number;
  duration_s?: number;
  renderPreset?: "draft" | "final";
  workflow?: string | null;
  turbo?: boolean;
  /** Framing for this render only; omitted inherits the project's. */
  aspectRatio?: string;
  videoQuality?: string;
  /** Stills sent beside the shot's conditioning, as stored project media paths. */
  extraMediaReferences?: EnqueueShotVideoOptions["extraMediaReferences"];
  /**
   * The speech to render against. Omitted: the shot's current speech, when it
   * matches the line. null: none. An id: that clip, as the caller chose it.
   */
  guideSpeech?: string | null;
  notify: boolean;
  db: Database.Database;
}): EnqueueShotVideoResult & { notes: string[] } {
  const { scan, db } = opts;
  const found = findFolderShot(scan, opts.shotId);
  if (!found) throw Object.assign(new Error("Shot not found in this project folder."), { status: 404 });
  const project = folderProjectRecord(scan);
  const waiting = folderConditioning(scan, found).waiting;
  if (waiting) throw Object.assign(new Error(waiting), { status: 409, waiting: true });
  const notes: string[] = [];
  const count = clampCount(opts.count);

  let guideAudioGenerationId: string | undefined;
  if (opts.guideSpeech !== undefined) {
    // A clip the caller chose is sent as chosen; enqueueShotVideo applies its own guide-audio rules.
    guideAudioGenerationId = opts.guideSpeech ?? undefined;
  } else {
    const guide = folderGuideSpeech(scan, found, db, {
      workflow: opts.workflow,
      provider: resolveGenerationRouting({ kind: "video" }, db).provider,
    });
    if (guide?.note) notes.push(guide.note);
    guideAudioGenerationId = guide?.id;
  }

  const queued = enqueueShotVideo({
    projectId: project.id,
    shotId: found.shot.data.id,
    promptOverride: opts.promptOverride,
    seed: opts.seed,
    duration_s: opts.duration_s,
    aspectRatio: opts.aspectRatio,
    videoQuality: opts.videoQuality ?? project.video_quality,
    extraMediaReferences: opts.extraMediaReferences?.length ? opts.extraMediaReferences : undefined,
    renderPreset: opts.renderPreset,
    guideAudioGenerationId,
    count,
    workflow: opts.workflow,
    turbo: opts.turbo,
    notify: opts.notify,
    db,
  });
  return { ...queued, notes };
}
