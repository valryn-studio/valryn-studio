import type Database from "better-sqlite3";
import { type ImageQuality, isH3VideoQuality, RENDER_PRESETS, resolveImageDimensions, STORYBOARD_IMAGE_QUALITY } from "../../../media/dims";
import { estimateFalAudioCost, estimateFalImageCost, estimateFalTtsCost, resolveFalImageResolution } from "../../../providers/fal-cost";
import { HUNYUAN_FOLEY_MODEL, type MusicEngine, musicModelId, type SpeechEngine, speechModelId } from "../../../providers/fixtures";
import { estimateFromHistory, measuredOn, type MeasuredProvider } from "../../cost";
import { getDb } from "../../db/connection";
import {
  buildFolderShotInputs,
  findFolderAsset,
  findFolderShot,
  folderCastStills,
  folderConditioning,
  folderProjectRecord,
  type FolderShot,
} from "../../project-fs/folder-inputs";
import type { CharacterFile, QwenVoice } from "../../project-fs/format";
import { getRememberedProvider, refuseMusicEngineOn, refuseTurbo, resolveGenerationRouting } from "../../providers/routing";
import { falSpeechCost, folderGuideSpeech, guidedTakeSeconds } from "../../queue/intake";
import { resolveVoice } from "../../voices/resolve";
import {
  estimateFalStillWorkflowCost,
  estimateFalWorkflowCost,
  falWorkflowResolution,
  getWorkflowPlugin,
  refuseFalVideoWithoutWorkflow,
  requireWorkflowPlugin,
  type WorkflowPlugin,
} from "../../workflows/plugins";
import { round } from "./batch";
import { folderContext, type FolderContext } from "./context";
import { refuseSpeechEngineOn, turboFor } from "./engines";

/* What planned work will cost, before any of it is queued. */

/**
 * A Modal or RunningHub audio forecast from measured jobs of the model the
 * provider fixes, the same bound the queue's budget check uses; null until one
 * such job has run.
 */
export function measuredAudioEstimate(
  db: Database.Database,
  provider: MeasuredProvider,
  kind: "speech" | "music" | "sfx",
  work: { text?: string; duration_s?: number },
  speechEngine?: SpeechEngine,
  musicEngine?: MusicEngine,
): number | null {
  const model_id = kind === "speech" ? speechModelId(speechEngine) : kind === "music" ? musicModelId(musicEngine) : HUNYUAN_FOLEY_MODEL;
  return estimateFromHistory(db, provider, kind === "speech" ? "audio_tts" : "audio_generate", { ...work, routing: { model_id } }).totalUsd;
}

/** A line's price on FAL: unknown while its voice has not been cloned there yet (falSpeechCost). */
export function falLinePrice(projectId: string, text: string, voice: QwenVoice | null | undefined): number | null {
  const resolved = voice ? resolveVoice(projectId, voice) : null;
  // A voice that does not resolve is refused when the line is queued; until then it is priced as a known voice.
  return resolved && typeof resolved !== "string" ? falSpeechCost(text, resolved).totalUsd : estimateFalTtsCost(text.length).totalUsd;
}

export function priced(provider: string, fal: () => number | null): number | null {
  if (provider === "local") return 0;
  if (provider === "fal") return fal();
  return null;
}

export function videoEstimate(provider: string, ctx: FolderContext, found: FolderShot, count: number, turbo?: boolean): number | null {
  const record = folderProjectRecord(ctx.scan);
  // H3 refuses a tier above its native canvas, so it has no price.
  if (!isH3VideoQuality(record.video_quality)) return null;
  if (measuredOn(provider)) {
    // A take its speech guides is priced as intake reserves it: lengthened to the speech, for `count` takes.
    const guide = folderGuideSpeech(ctx.scan, found, ctx.db);
    const duration_s = guide?.duration_s ? guidedTakeSeconds(found.shot.data.duration_s, guide.duration_s) : undefined;
    const { inputs } = buildFolderShotInputs(ctx.scan, found, duration_s ? { duration_s } : {}, ctx.db);
    const routing = resolveGenerationRouting({ kind: "video", provider, turbo }, ctx.db);
    const one = estimateFromHistory(ctx.db, provider, "video_generate", {
      routing,
      width: inputs.dims.width,
      height: inputs.dims.height,
      duration_s: inputs.duration.actual,
      reference_images: inputs.references.filter((reference) => reference.kind === "image"),
    }).totalUsd;
    return one === null ? null : round(one * count);
  }
  // Local is free. FAL has no built-in video model, so it is refused before it is priced.
  return provider === "local" ? 0 : null;
}

/** What `count` stills cost: a FAL plugin's own price, else GPT Image's on FAL; $0 on Local, unknown elsewhere until measured. */
export function stillEstimate(
  provider: string,
  plugin: WorkflowPlugin | null,
  request: { resolution: string; quality: string; aspectRatio: string; referenceCount: number },
  count: number,
): number | null {
  return priced(provider, () => {
    if (plugin) {
      if (plugin.runtime.type !== "fal") return null;
      const one = estimateFalStillWorkflowCost(plugin.runtime.pricing, falWorkflowResolution(plugin, request.resolution)).totalUsd;
      return one === null ? null : round(one * count);
    }
    const one = estimateFalImageCost(request).totalUsd;
    return one === null ? null : one * count;
  });
}

/** A workflow plugin's price for one shot: its own FAL rate, $0 on Local, measured history on Modal or RunningHub. */
/**
 * The image references a References shot sends with the ones its call adds, a
 * file named by both once. A shot still waiting for its files is counted as it will be.
 */
function sentImageReferences(ctx: FolderContext, found: FolderShot, added: string[]): number {
  const conditioning = folderConditioning(ctx.scan, found);
  if (conditioning.mode !== "Ref2VA") return 0;
  if (conditioning.waiting)
    return (
      conditioning.assets.filter(({ entity }) => !(entity.data as CharacterFile).is_voice_only).length +
      conditioning.files.filter((file) => file.kind === "image").length
    );
  const { inputs } = buildFolderShotInputs(ctx.scan, found, {}, ctx.db);
  return new Set([...inputs.references.filter((ref) => ref.kind === "image").map((ref) => ref.file_path), ...added]).size;
}

export function workflowEstimate(
  plugin: WorkflowPlugin,
  provider: string,
  ctx: FolderContext,
  found: FolderShot,
  count: number,
  /** Image references the call adds to the shot's own, as stored paths. */
  addedImages: string[] = [],
): number | null {
  if (plugin.runtime.type === "comfyui") {
    if (provider === "local") return 0;
    if (!measuredOn(provider)) return null;
    // Priced on the same work intake reserves: dimensions, length and image references.
    const { inputs } = buildFolderShotInputs(ctx.scan, found, {}, ctx.db);
    const one = estimateFromHistory(ctx.db, provider, "video_generate", {
      routing: { model_id: `workflow:${plugin.id}` },
      width: inputs.dims.width,
      height: inputs.dims.height,
      duration_s: Math.round(inputs.duration.requested),
      reference_images: plugin.runtime.references ? inputs.references.filter((reference) => reference.kind === "image") : [],
    }).totalUsd;
    return one === null ? null : round(one * count);
  }
  const quality = folderProjectRecord(ctx.scan).video_quality;
  const resolution = plugin.runtime.resolutions[quality as keyof typeof plugin.runtime.resolutions];
  if (!resolution) return null;
  const images = plugin.runtime.pricing?.extra_images ? sentImageReferences(ctx, found, addedImages) : 0;
  const one = estimateFalWorkflowCost(plugin.runtime.pricing, resolution, Math.round(found.shot.data.duration_s), images).totalUsd;
  return one === null ? null : round(one * count);
}

/** Pure pricing for planned work; queues nothing. */
export async function estimateWork(
  project: string,
  input: {
    quality?: "draft" | "final";
    images?: string[];
    storyboards?: { shots: string[]; slot: "opening" | "closing"; resolution?: ImageQuality };
    speech_shots?: string[];
    /** Price the speech as Breeze TTS 2 speaks it; refused where it does not run. */
    speech_engine?: SpeechEngine;
    music_duration_s?: number;
    /** Price the music as this engine makes it; omitted, the project's music_engine, else ace. */
    music_engine?: MusicEngine;
    sfx_duration_s?: number;
    videos?: string[];
    /** The videos' tier for this estimate; omitted uses quality's preset or valryn.json's. */
    video_quality?: string;
    /** A workflow plugin id: a video one prices the videos, a still one the images and storyboards. */
    workflow?: string;
    /** Price the videos as MiniMax H3 Turbo and the stills as Qwen Image Turbo render them. */
    turbo?: boolean;
    count?: number;
    /** Price on this provider instead of the selected one; nothing is switched. */
    provider?: "local" | "modal" | "fal" | "runninghub";
  },
  db: Database.Database = getDb(),
) {
  const ctx = await folderContext(project, db);
  const preset = input.quality ? RENDER_PRESETS[input.quality] : null;
  const provider = input.provider ?? getRememberedProvider(db).provider;
  const videoQuality = input.video_quality ?? preset?.video_quality;
  if (ctx.scan.project && (preset || videoQuality)) {
    ctx.scan.project = {
      ...ctx.scan.project,
      ...(preset ? { image_quality: preset.image_quality } : {}),
      ...(videoQuality ? { video_quality: videoQuality } : {}),
    } as typeof ctx.scan.project;
  }
  const record = folderProjectRecord(ctx.scan);
  const count = Math.max(1, Math.min(4, Math.trunc(input.count ?? 1)));
  const items: Array<{ kind: string; target: string; estimate_usd: number | null; provider?: string }> = [];
  const kind = input.workflow ? (getWorkflowPlugin(input.workflow)?.kind ?? "video") : null;
  const plugin = input.workflow ? requireWorkflowPlugin(input.workflow, kind!, provider) : null;
  const videoPlugin = plugin?.kind === "video" ? plugin : null;
  const stillPlugin = plugin?.kind === "image" ? plugin : null;
  refuseTurbo(input.turbo, provider, plugin?.id);
  if (input.videos?.length && provider === "fal" && !videoPlugin) refuseFalVideoWithoutWorkflow();
  const musicEngine = input.music_engine ?? ctx.scan.project?.music_engine;
  if (input.music_duration_s !== undefined) refuseMusicEngineOn(provider, musicEngine, !input.music_engine);
  for (const kind of ["music", "sfx"] as const) {
    const duration = kind === "music" ? input.music_duration_s : input.sfx_duration_s;
    if (duration !== undefined) {
      items.push({
        kind,
        target: "audio",
        provider,
        estimate_usd:
          provider === "modal"
            ? measuredAudioEstimate(db, "modal", kind, { duration_s: duration }, undefined, kind === "music" ? musicEngine : undefined)
            : priced(provider, () => estimateFalAudioCost(kind, duration).totalUsd),
      });
    }
  }
  for (const target of input.images ?? []) {
    const asset = findFolderAsset(ctx.scan, target);
    const aspectRatio = asset?.kind === "character" ? "16:9" : record.aspect_ratio;
    items.push({
      kind: "image",
      target,
      estimate_usd: stillEstimate(
        provider,
        stillPlugin,
        {
          resolution: resolveFalImageResolution(record.image_quality),
          quality: preset?.fal_image_quality ?? "low",
          aspectRatio,
          referenceCount: 0,
        },
        count,
      ),
    });
    if (measuredOn(provider)) {
      const dims = resolveImageDimensions(aspectRatio, record.image_quality);
      const one = estimateFromHistory(db, provider, "image_generate", {
        ...dims,
        routing: resolveGenerationRouting(
          { kind: "image", provider, workflow: stillPlugin?.id, turbo: turboFor(ctx, "image", input.turbo, provider, stillPlugin?.id) },
          db,
        ),
        reference_images: [],
      }).totalUsd;
      items[items.length - 1].estimate_usd = one === null ? null : round(one * count);
    }
  }
  for (const target of input.storyboards?.shots ?? []) {
    const found = findFolderShot(ctx.scan, target);
    const refCount = !found ? 0 : input.storyboards!.slot === "closing" ? 1 : folderCastStills(ctx.scan, found).references.length;
    const resolution = input.storyboards!.resolution ?? STORYBOARD_IMAGE_QUALITY;
    items.push({
      kind: "storyboard",
      target,
      estimate_usd: stillEstimate(
        provider,
        stillPlugin,
        {
          resolution: resolveFalImageResolution(resolution),
          quality: "medium",
          aspectRatio: record.aspect_ratio,
          referenceCount: refCount,
        },
        count,
      ),
    });
    if (measuredOn(provider)) {
      const dims = resolveImageDimensions(record.aspect_ratio, resolution);
      const one = estimateFromHistory(db, provider, "image_generate", {
        ...dims,
        routing: resolveGenerationRouting(
          { kind: "image", provider, workflow: stillPlugin?.id, turbo: turboFor(ctx, "image", input.turbo, provider, stillPlugin?.id) },
          db,
        ),
        reference_images: Array(refCount).fill(null),
      }).totalUsd;
      items[items.length - 1].estimate_usd = one === null ? null : round(one * count);
    }
  }
  const speechEngine = input.speech_engine ?? ctx.scan.project?.speech_engine;
  if (input.speech_shots?.length) refuseSpeechEngineOn(provider, speechEngine, !input.speech_engine);
  for (const target of input.speech_shots ?? []) {
    const found = findFolderShot(ctx.scan, target);
    const line = found?.shot.data.dialogue?.[0];
    const text = line?.text ?? "";
    const speaker = line ? findFolderAsset(ctx.scan, line.speaker) : null;
    const voice = speaker?.kind === "character" ? (speaker.entity.data as CharacterFile).qwen_voice : null;
    items.push({
      kind: "speech",
      target,
      provider,
      estimate_usd: measuredOn(provider)
        ? measuredAudioEstimate(db, provider, "speech", { text }, speechEngine)
        : priced(provider, () => falLinePrice(ctx.projectId, text, voice)),
    });
  }
  const videoTurbo = input.videos?.length ? turboFor(ctx, "video", input.turbo, provider, videoPlugin?.id) : false;
  for (const target of input.videos ?? []) {
    const found = findFolderShot(ctx.scan, target);
    // A shot that is not there has no price; a null would read as a price unknown.
    if (!found)
      throw Object.assign(new Error(`No shot '${target}' in this project; pass a shot id or folder as describe_project lists it.`), {
        status: 404,
      });
    items.push({
      kind: "video",
      target,
      estimate_usd: videoPlugin
        ? workflowEstimate(videoPlugin, provider, ctx, found, count)
        : videoEstimate(provider, ctx, found, count, videoTurbo),
    });
  }
  const unknown = items.some((item) => item.estimate_usd === null);
  return {
    provider,
    estimate_usd: unknown ? null : round(items.reduce((sum, item) => sum + (item.estimate_usd ?? 0), 0)),
    note:
      provider === "modal"
        ? "Bounded from measured jobs of the same model: equal or smaller work at its measured cost, larger frames, longer clips or more image references scaled quadratically, plus a margin. Measurements from every project count. Excludes boot and idle; not a guaranteed ceiling. Unknown only until the model has one measured job on the current GPU. Intake rechecks the built inputs."
        : provider === "runninghub"
          ? "Bounded from measured RunningHub jobs of the same model (credits the task used × the price per credit, model loading included): equal or smaller work at its measured cost, larger work scaled quadratically, plus a margin. Unknown until the model has one measured job there. Intake rechecks the built inputs."
          : undefined,
    items,
  };
}
