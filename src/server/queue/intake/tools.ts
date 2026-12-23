import Database from "better-sqlite3";
import { refused } from "../../errors";
import type { ExportTarget } from "../../../media/dims";
import { estimateFalBackgroundRemovalCost } from "../../../providers/fal-cost";
import { type Detailer, PROTEUS_MODEL, SEEDVR2_MODEL, STARLIGHT_MODEL, type Upscaler } from "../../../providers/fixtures";
import { resolveDetail } from "../../media/upscalers";
import type { DeliveryTarget } from "../../project-fs/fit-size";
import { resolveOperationRouting } from "../../providers/routing";
import { queueJob } from "./reserve";

/* Work on media a project already has, and its films: mattes, motion renders, upscales, voice cleanup, transcripts, face checks and fixes, exports. */

/**
 * Queue a video's cutout (BiRefNet): free on Local, on FAL billed by compute
 * time that is unknown until it runs. The same source open returns that job.
 */
export function enqueueVideoMatte(opts: { projectId: string; source: string; durationS: number | null; db: Database.Database }): {
  jobId: string;
  reused: boolean;
  estimate_usd: number | null;
  provider: string;
} {
  const { db, projectId } = opts;
  const routing = resolveOperationRouting("video_matte", undefined, db);
  if (routing.provider === "modal")
    throw refused("Background removal runs on Local or FAL.AI; Valryn cannot run it on Modal yet. Choose Local or FAL.AI and ask again.");
  const open = db
    .prepare(
      "SELECT id, json_extract(params_json, '$.cost.estimated_usd') AS estimate FROM jobs WHERE project_id = ? AND type = 'video_matte' AND status IN ('queued', 'running') AND json_extract(params_json, '$.source') = ?",
    )
    .get(projectId, opts.source) as { id: string; estimate: number | null } | undefined;
  if (open) return { jobId: open.id, reused: true, estimate_usd: open.estimate, provider: routing.provider };
  const cost = routing.provider === "fal" ? estimateFalBackgroundRemovalCost() : { totalUsd: 0, breakdown: "Local ComfyUI" };
  const jobId = queueJob(
    {
      project_id: projectId,
      type: "video_matte",
      backend_id: routing.connection_id ?? null,
      params: { routing, source: opts.source, duration_s: opts.durationS, cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
    },
    db,
  );
  return { jobId, reused: false, estimate_usd: cost.totalUsd, provider: routing.provider };
}

/**
 * Queue a motion graphic's render: HyperFrames on this machine, free. The
 * same composition, settings and source hash already queued or running is
 * returned instead of a second render.
 */
export function enqueueMotionRender(opts: {
  projectId: string;
  composition: string;
  hash: string;
  settings: Record<string, unknown>;
  timesS?: number[];
  db: Database.Database;
}): { jobId: string; reused: boolean } {
  const { db, projectId } = opts;
  const open = db
    .prepare(
      "SELECT id FROM jobs WHERE project_id = ? AND type = 'motion_render' AND status IN ('queued', 'running') AND json_extract(params_json, '$.hash') = ? AND json_extract(params_json, '$.settings.target') = ?",
    )
    .get(projectId, opts.hash, String(opts.settings.target)) as { id: string } | undefined;
  if (open) return { jobId: open.id, reused: true };
  const jobId = queueJob(
    {
      project_id: projectId,
      type: "motion_render",
      backend_id: null,
      params: {
        routing: resolveOperationRouting("motion_render", undefined, db),
        source: opts.composition,
        hash: opts.hash,
        settings: opts.settings,
        ...(opts.timesS ? { times_s: opts.timesS } : {}),
        cost: { estimated_usd: 0, details: "HyperFrames on this machine" },
      },
    },
    db,
  );
  return { jobId, reused: false };
}

/**
 * Queue an upscale: one video beside itself (`mode: media`), or the cut
 * rendered with its picture upscaled before layers and subtitles (`mode:
 * film`, or with `zip` the Export zip). Free on this computer with the
 * upscaler the caller resolved (Topaz Proteus or RTX VSR), after SeedVR2 7B
 * with `detail`; upscaling never runs on FAL or Modal. The same request open
 * returns that job.
 */
export function enqueueUpscale(opts: {
  projectId: string;
  mode: "media" | "film";
  zip?: boolean;
  language?: string;
  versions?: "separate" | "tracks";
  delivery?: DeliveryTarget;
  source?: string;
  target: string;
  upscaler: Upscaler;
  detail: boolean | Detailer;
  explicitUpscaler?: boolean;
  explicitDetail?: boolean;
  outputFrames: number | null;
  frame: { width: number; height: number };
  db: Database.Database;
}): { jobId: string; reused: boolean; estimate_usd: number | null; provider: string } {
  const { db, projectId } = opts;
  const detail = resolveDetail(opts.detail);
  const routing = resolveOperationRouting("video_upscale", undefined, db);
  routing.model_id = detail || opts.upscaler;
  const request = {
    mode: opts.mode,
    ...(opts.zip ? { zip: true } : {}),
    ...(opts.language ? { language: opts.language } : {}),
    ...(opts.versions ? { versions: opts.versions } : {}),
    ...(opts.delivery ? { delivery: opts.delivery } : {}),
    source: opts.source ?? null,
    target: opts.target,
    upscaler: opts.upscaler,
    detail,
  };
  const open = db
    .prepare(
      "SELECT id, json_extract(params_json, '$.cost.estimated_usd') AS estimate FROM jobs WHERE project_id = ? AND type = 'video_upscale' AND status IN ('queued', 'running') AND json_extract(params_json, '$.request') = json(?)",
    )
    .get(projectId, JSON.stringify(request)) as { id: string; estimate: number | null } | undefined;
  if (open) return { jobId: open.id, reused: true, estimate_usd: open.estimate, provider: routing.provider };
  const detailLabel = detail === STARLIGHT_MODEL ? " after Topaz Starlight 2.6" : detail === SEEDVR2_MODEL ? " after SeedVR2 7B" : "";
  const cost = {
    totalUsd: 0,
    breakdown: `${opts.upscaler === PROTEUS_MODEL ? "Topaz Proteus" : "RTX VSR in Local ComfyUI"}${detailLabel} on this computer`,
  };
  const jobId = queueJob(
    {
      project_id: projectId,
      type: "video_upscale",
      backend_id: routing.connection_id ?? null,
      params: {
        routing,
        request,
        ...request,
        ...(opts.explicitUpscaler ? { explicit_upscaler: true } : {}),
        ...(opts.explicitDetail ? { explicit_detail: true } : {}),
        source: opts.source ?? "cut.json",
        cost: { estimated_usd: cost.totalUsd, details: cost.breakdown },
      },
    },
    db,
  );
  return { jobId, reused: false, estimate_usd: cost.totalUsd, provider: routing.provider };
}

/**
 * Queue a project file's clean voice (AuK, with DeepFilterNet's effects
 * beside it), on Local's ComfyUI and free whatever provider is selected. The
 * same source already queued or running is returned instead of a second job.
 */
export function enqueueVoiceEnhance(opts: { projectId: string; source: string; durationS: number | null; db: Database.Database }): {
  jobId: string;
  reused: boolean;
  estimate_usd: number | null;
  provider: string;
} {
  const { db, projectId } = opts;
  const routing = resolveOperationRouting("audio_enhance", undefined, db);
  const open = db
    .prepare(
      "SELECT id, json_extract(params_json, '$.cost.estimated_usd') AS estimate FROM jobs WHERE project_id = ? AND type = 'audio_enhance' AND status IN ('queued', 'running') AND json_extract(params_json, '$.source') = ?",
    )
    .get(projectId, opts.source) as { id: string; estimate: number | null } | undefined;
  if (open) return { jobId: open.id, reused: true, estimate_usd: open.estimate, provider: routing.provider };
  const cost = { totalUsd: 0, breakdown: "Local ComfyUI" };
  const jobId = queueJob(
    {
      project_id: projectId,
      type: "audio_enhance",
      backend_id: routing.connection_id ?? null,
      params: { routing, source: opts.source, duration_s: opts.durationS, cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
    },
    db,
  );
  return { jobId, reused: false, estimate_usd: cost.totalUsd, provider: routing.provider };
}

/**
 * Queue a project file's transcript (Whisper), on this machine and free
 * whatever provider is selected. The same source already queued or running
 * is returned instead of a second job.
 */
export function enqueueTranscribe(opts: {
  projectId: string;
  source: string;
  durationS: number | null;
  language?: string;
  wordTimes?: boolean;
  db: Database.Database;
}): { jobId: string; reused: boolean; estimate_usd: number | null; provider: string } {
  const { db, projectId } = opts;
  const routing = resolveOperationRouting("audio_transcribe", undefined, db);
  const open = db
    .prepare(
      // An open job joins only a request for the same language (or none forced): a forced one is not answered by a guess.
      "SELECT id, json_extract(params_json, '$.cost.estimated_usd') AS estimate FROM jobs WHERE project_id = ? AND type = 'audio_transcribe' AND status IN ('queued', 'running') AND json_extract(params_json, '$.source') = ? AND (? IS NULL OR json_extract(params_json, '$.language') IS ?)",
    )
    .get(projectId, opts.source, opts.language ?? null, opts.language ?? null) as { id: string; estimate: number | null } | undefined;
  if (open) return { jobId: open.id, reused: true, estimate_usd: open.estimate, provider: routing.provider };
  const cost = { totalUsd: 0, breakdown: "Local CPU" };
  const jobId = queueJob(
    {
      project_id: projectId,
      type: "audio_transcribe",
      backend_id: null,
      params: {
        routing,
        source: opts.source,
        duration_s: opts.durationS,
        ...(opts.language ? { language: opts.language } : {}),
        ...(opts.wordTimes ? { word_times: true } : {}),
        cost: { estimated_usd: cost.totalUsd, details: cost.breakdown },
      },
    },
    db,
  );
  return { jobId, reused: false, estimate_usd: cost.totalUsd, provider: routing.provider };
}

/** A cast member as a face job reads them: their sheet face and, when chosen, another source image, as project paths. */
export interface FaceCast {
  id: string;
  name: string;
  sheet: string;
  source?: string | null;
}

/**
 * Queue a face check of the cut's takes (face_check): measurement on this
 * machine's CPU, free, on the faces lane. The same request open returns that job.
 */
export function enqueueFaceCheck(opts: {
  projectId: string;
  takes: Array<{ shot_id: string; take: string; cast?: string[] }>;
  cast: FaceCast[];
  stride: number;
  contactSheets: boolean;
  db: Database.Database;
}): { jobId: string; reused: boolean } {
  const { db, projectId } = opts;
  const request = { takes: opts.takes, cast: opts.cast, stride: opts.stride, contact_sheets: opts.contactSheets };
  const open = db
    .prepare(
      "SELECT id FROM jobs WHERE project_id = ? AND type = 'face_check' AND status IN ('queued', 'running') AND json_extract(params_json, '$.request') = json(?)",
    )
    .get(projectId, JSON.stringify(request)) as { id: string } | undefined;
  if (open) return { jobId: open.id, reused: true };
  const jobId = queueJob(
    {
      project_id: projectId,
      type: "face_check",
      backend_id: null,
      params: {
        routing: resolveOperationRouting("face_check", undefined, db),
        source: "cut.json",
        request,
        cost: { estimated_usd: 0, details: "Local CPU" },
      },
    },
    db,
  );
  return { jobId, reused: false };
}

/**
 * Queue one take's face fix (face_fix) on Local, free: one cast member's
 * face swapped from a source image, gated and pasted back, as a new take
 * beside the original. The same take, character and source open returns that job.
 */
export function enqueueFaceFix(opts: {
  projectId: string;
  shotId: string;
  take: string;
  character: FaceCast;
  sourceKind: "sheet" | "face_source";
  pin: boolean;
  minKeptPct?: number;
  maxToggles?: number;
  codeformerMix?: number;
  db: Database.Database;
}): { jobId: string; reused: boolean; provider: string } {
  const { db, projectId } = opts;
  const routing = resolveOperationRouting("face_fix", undefined, db);
  const request = {
    shot_id: opts.shotId,
    take: opts.take,
    character: opts.character,
    source_kind: opts.sourceKind,
    pin: opts.pin,
    ...(opts.minKeptPct === undefined ? {} : { min_kept_pct: opts.minKeptPct }),
    ...(opts.maxToggles === undefined ? {} : { max_toggles: opts.maxToggles }),
    ...(opts.codeformerMix === undefined ? {} : { codeformer_mix: opts.codeformerMix }),
  };
  const open = db
    .prepare(
      "SELECT id FROM jobs WHERE project_id = ? AND type = 'face_fix' AND status IN ('queued', 'running') AND json_extract(params_json, '$.source') = ? AND json_extract(params_json, '$.request.character.id') = ?",
    )
    .get(projectId, opts.take, opts.character.id) as { id: string } | undefined;
  if (open) return { jobId: open.id, reused: true, provider: routing.provider };
  const jobId = queueJob(
    {
      project_id: projectId,
      type: "face_fix",
      backend_id: routing.connection_id ?? null,
      params: {
        routing,
        source: opts.take,
        request,
        cost: { estimated_usd: 0, details: "Local: RTX VSR in ComfyUI for a small face, then the swap on the CPU" },
      },
    },
    db,
  );
  return { jobId, reused: false, provider: routing.provider };
}

/** What an assemble job renders: cut.json (as the film or the Export zip), an edit list, or the current takes. */
export type AssembleRequest =
  | {
      mode: "cut";
      zip: boolean;
      target?: ExportTarget;
      delivery?: DeliveryTarget;
      language?: string;
      versions?: "separate" | "tracks";
      scenes?: string[];
    }
  | { mode: "edit"; options: Record<string, unknown> };

/**
 * Queue an assembly. Rendering a long film outlasts an API call, so it runs on
 * the worker like any other job and the agent waits for it. The same request
 * already queued or running is returned instead of a second one, so a retried
 * call never renders the film twice.
 */
export function enqueueAssemble(opts: { projectId: string; request: AssembleRequest; db: Database.Database }): {
  jobId: string;
  reused: boolean;
} {
  const { db, projectId } = opts;
  const request = JSON.stringify(opts.request);
  const open = db
    .prepare(
      "SELECT id FROM jobs WHERE project_id = ? AND type = 'assemble' AND status IN ('queued', 'running') AND json_extract(params_json, '$.request') = json(?)",
    )
    .get(projectId, request) as { id: string } | undefined;
  if (open) return { jobId: open.id, reused: true };
  const jobId = queueJob(
    {
      project_id: projectId,
      type: "assemble",
      backend_id: null,
      params: { routing: resolveOperationRouting("assemble", undefined, db), request: opts.request },
    },
    db,
  );
  return { jobId, reused: false };
}
