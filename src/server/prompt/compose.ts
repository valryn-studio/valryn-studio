import Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { projectModel } from "../project-fs/model";
import { ShotWithMeta } from "../db/accessors/shots";
import { Project } from "../db/accessors/projects";
import { PromptDraft } from "./emitter";
import { buildH3BaseGraph } from "../comfy/graphs/h3_base";
import { buildH3Ref2VAGraph } from "../comfy/graphs/h3_ref2va";
import { H3_FPS } from "../comfy/dims";
import { VideoProbe } from "../media/probe";

import {
  GenerationSnapshot,
  ShotResolvedInputs,
  resolveShotInputs,
  buildShotGenerationSnapshot,
  validateSnapshotInputs,
  resolveAssetsForShot,
  resolveFrameAnchors,
} from "./snapshot";
import { resolveOperationRouting, getRememberedProvider, RoutingSnapshot } from "../providers/routing";
import { FAL_ENDPOINTS } from "../providers/fixtures";

export {
  type GenerationSnapshot,
  type ShotResolvedInputs,
  resolveShotInputs,
  buildShotGenerationSnapshot,
  validateSnapshotInputs,
  resolveAssetsForShot,
  resolveFrameAnchors,
};

export interface ComposedShot {
  frame_anchors: { start: string | null; end: string | null };
  shot: ShotWithMeta;
  project: Project;
  draft: PromptDraft;
  /** Requested seconds versus the frames the 17k+5 grid actually delivers. */
  duration: { requested: number; frames: number; actual: number; fps: number };
  /** The text actually sent — the override when one is set. */
  prompt_text: string;
  is_override: boolean;
  graph: Record<string, any>;
  width: number;
  height: number;
  seed: number;
  checkpoint: string;
  snapshot: GenerationSnapshot;
}

/**
 * How many frames of this clip H3 should be given, or null to pass it through.
 *
 * H3 has no frame-rate input: it reads reference frames as 24 fps and, when it
 * samples them for the text encoder, stamps them 0.5s apart on that assumption.
 * A 30 fps clip is therefore described to the model as running 25% slow. The
 * correction is to hand it `duration x 24` frames, decimated during decode.
 *
 * The count is walked down onto H3's own `17k+5` frame grid, because the node
 * truncates reference frames to that grid anyway and doing it here keeps the
 * number we chose and the number it uses the same.
 *
 * Ingest measures these values into the file's sidecar when it lands. Reading
 * that durable metadata keeps prompt preview and queue composition synchronous
 * and avoids blocking the Node event loop on one ffprobe process per reference.
 */
function refVideoFrameCount(probe: VideoProbe): number | null {
  if (!probe.duration_s || !probe.fps) return null;
  if (Math.abs(probe.fps - H3_FPS) < 0.01) return null; // already 24 fps

  let frames = Math.round(probe.duration_s * H3_FPS);
  while (frames % 17 !== 5 && frames > 5) frames -= 1;
  return frames >= 5 ? frames : null;
}

function storedVideoProbe(
  db: Database.Database,
  projectId: string,
  filePath: string
): VideoProbe {
  const row = projectModel(projectId, db)?.generations.find((item) => item.media_kind === "video" && item.file_path === filePath);
  return {
    duration_s: row?.duration_s ?? null,
    fps: row?.fps ?? null,
    width: row?.width ?? null,
    height: row?.height ?? null,
    // Only a soundtrack a probe recorded is wired; an unmeasured clip is not assumed to have one.
    has_audio: (row?.sidecar as { has_audio?: unknown } | null | undefined)?.has_audio === true,
    has_alpha: row?.has_alpha === 1,
    // The sidecar carries what a probe measured at ingest; a file without one was never measured.
    probed: !!row?.duration_s,
  };
}

export function buildComfyGraphFromInputs(
  inputs: ShotResolvedInputs,
  db: Database.Database,
  options: { guideAudioFilePath?: string; turbo?: boolean } = {}
): { graph: Record<string, any>; checkpoint: string } {
  let graph: Record<string, any>;

  if (inputs.shot.mode === "Ref2VA") {
    const videoReferences = inputs.draft.ref_labels
      .filter((l) => l.label_kind === "video" && l.file_path)
      .map((l) => {
        const probe = storedVideoProbe(db, inputs.shot.project_id, l.file_path!);
        return {
          filename: l.file_path!,
          labelIndex: l.label_index,
          /*
            A reference video's soundtrack is never wired. The H3 node gives a
            wired soundtrack its own <Audio j> label ahead of its <Video k>, but
            Valryn numbers <Audio N> from the listed audio files alone (and
            MiniMax's ref-en: a video does not create <Audio N> because the file
            has sound), so a wired soundtrack would take <Audio 1> and shift
            every audio reference the prompt cites.
          */
          withAudio: false,
          sampleFrames: refVideoFrameCount(probe),
        };
      });

    graph = buildH3Ref2VAGraph({
      prompt: inputs.promptText,
      width: inputs.dims.width,
      height: inputs.dims.height,
      duration_s: inputs.duration.requested,
      seed: inputs.seed,
      imageReferences: inputs.draft.ref_labels
        .filter((l) => l.label_kind === "picture" && l.file_path)
        .map((l) => ({ filename: l.file_path!, role: l.role as any, labelIndex: l.label_index })),
      videoReferences,
      audioReferences: inputs.draft.ref_labels
        .filter((l) => l.label_kind === "audio" && l.file_path)
        .map((l) => ({ filename: l.file_path!, labelIndex: l.label_index })),
      guideAudioFilename: options.guideAudioFilePath,
      turbo: options.turbo,
    });
  } else {
    graph = buildH3BaseGraph({
      prompt: inputs.promptText,
      mode: inputs.shot.mode,
      width: inputs.dims.width,
      height: inputs.dims.height,
      duration_s: inputs.duration.requested,
      seed: inputs.seed,
      startFrameFilename: inputs.frameAnchors.start?.file_path,
      endFrameFilename: inputs.frameAnchors.end?.file_path,
      guideAudioFilename: options.guideAudioFilePath,
      turbo: options.turbo,
    });
  }

  const checkpoint = String((graph["10"] as any)?.inputs?.unet_name || "");
  return { graph, checkpoint };
}

export function composeShot(
  shotId: string,
  options: { seed?: number; prompt?: string; prompt_override?: string; db?: Database.Database; projectId?: string } = {}
): ComposedShot {
  const db = options.db || getDb();
  const inputs = resolveShotInputs(shotId, options);
  let routing: RoutingSnapshot;
  try {
    routing = resolveOperationRouting(
      "video_generate",
      { mode: inputs.shot.mode, shotId: inputs.shot.id },
      db
    );
  } catch {
    // W3: Display-only routing snapshot. composeShot is used for prompt previewing
    // (/api/projects/[id]/shots/[shotId]/prompt), script import preview, and seeded prompt repair.
    // Nothing is queued or submitted to GPU compute from this draft snapshot.
    // When a provider is not set up, not tested, or unavailable, build a placeholder
    // display snapshot so prompt writing and saving stay available.
    const remembered = getRememberedProvider(db);
    routing = {
      schema_version: 2,
      provider: remembered.provider,
      connection_id: remembered.connection_id,
      model_id: remembered.provider === "fal" ? FAL_ENDPOINTS.videoReference : "MiniMax-H3",
    };
  }
  const snapshot = buildShotGenerationSnapshot(inputs, routing);
  const { graph, checkpoint } = buildComfyGraphFromInputs(inputs, db);

  return {
    frame_anchors: {
      start: inputs.frameAnchors.start?.file_path || null,
      end: inputs.frameAnchors.end?.file_path || null,
    },
    shot: inputs.shot,
    project: inputs.project,
    draft: inputs.draft,
    duration: inputs.duration,
    prompt_text: inputs.promptText,
    is_override: inputs.isOverride,
    graph,
    width: inputs.dims.width,
    height: inputs.dims.height,
    seed: inputs.seed,
    checkpoint,
    snapshot,
  };
}
