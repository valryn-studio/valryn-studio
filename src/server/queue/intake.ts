/**
 * The one enqueue path for shot video and asset image generation.
 *
 * Direct queue intake and assistant batch approval used to each re-implement routing resolution, snapshot
 * construction, the FAL-vs-Comfy graph decision, and the `queueJob` params
 * shape — and had already drifted (the plan path dropped `quality` and
 * `fal_quality`, task 2's root cause). Both now call the functions here, so
 * queue intake and plan approval enforce the same policy by construction.
 */
import type { DeliveryTarget } from "../project-fs/fit-size";
import Database from "better-sqlite3";
import {
  resolveShotInputs,
  buildShotGenerationSnapshot,
  validateSnapshotInputs,
  buildComfyGraphFromInputs,
  type ShotResolvedInputs,
} from "../prompt/compose";
import { resolveGenerationRouting, type RoutingSnapshot } from "../providers/routing";
import { queueJob as insertJob, getQueueWorker } from "./worker";
import { notFound, refused } from '../errors';
import { checkBudget, checkStagedBudgets, jobEstimate, intakeBatch, type StagedJob } from './budget';
import { generationCall } from '../providers/call';
import { randomUUID } from 'node:crypto';
import { reseedGraph } from "../comfy/reseed";
import { h3QualityRefusal, isH3VideoQuality, resolveImageDimensions, resolveFalImageDimensions, MIN_DURATION_S, MAX_DURATION_S, STORYBOARD_IMAGE_QUALITY, type ImageQuality } from "../comfy/dims";
import { buildKreaImageGraph, KREA_IMAGE_MODEL } from "../comfy/graphs/krea_image";
import { buildQwenImageGraph, QWEN_IMAGE_MODEL, QWEN_IMAGE_TURBO_MODEL } from "../comfy/graphs/qwen_image";
import { buildQwenTtsGraph, QWEN_TTS_CLONE_MODEL, QWEN_TTS_DESIGN_MODEL } from "../comfy/graphs/qwen_tts";
import { buildBreezeTtsGraph, BREEZE_TTS_FOLDER } from "../comfy/graphs/breeze_tts";
import { buildDrama3TtsGraph, DRAMA3_TTS_FOLDER } from "../comfy/graphs/drama3_tts";
import { buildDrama3W4A8TtsGraph, DRAMA3_W4A8_MODEL } from "../comfy/graphs/drama3_w4a8_tts";
import type { SpeechEngine } from "../providers/fixtures";
import { buildHunyuanFoleyGraph, FOLEY_DURATION_RANGE_S, FOLEY_MODEL_FILE } from "../comfy/graphs/hunyuan_foley";
import { buildYuE2Graph, buildYuE2PlanGraph, YUE2_CHECKPOINT } from "../comfy/graphs/yue2";
import { MODAL_INSTRUMENTAL_REFUSAL } from "./yue2-instrumental";
import { ENDPOINT_FIXTURES, H3_TURBO_MODEL, PROTEUS_MODEL, QWEN_STILLS_MODEL, QWEN_STILLS_TURBO_MODEL, KREA_STILLS_MODEL, type StillsModel, SEEDVR2_MODEL, type Upscaler } from "../providers/fixtures";
import { buildComfyWorkflowGraph, estimateFalWorkflowCost, falWorkflowEndpoint, falWorkflowResolution, getWorkflowPlugin, type WorkflowPlugin } from "../workflows/plugins";
import { estimateFalBackgroundRemovalCost, estimateFalTtsCost, estimateFalAudioCost, estimateFromHistory, measuredOn, type FalCostEstimate } from "../cost";
import { AUDIO_GENERATION, HUNYUAN_FOLEY_MODEL } from '../providers/fixtures';
import { probeVideoAsync } from '../media/probe';
import { getAsset } from "../db/accessors/assets";
import { getShot } from "../db/accessors/shots";
import { isStoredProjectMediaPath } from "../media/paths";
import { resolveOperationRouting } from "../providers/routing";
import { getProject } from "../db/accessors/projects";
import { resolveProjectMediaPath } from "../media/paths";
import { computeFileFingerprint } from "../prompt/snapshot";
import { draftPanelPrompt, type StoryboardReference } from "../../prompt/panel-draft";
import { speechMatchesShot } from "./voice-guide";
import type { FolderJobTarget } from "../project-fs/land";
import { currentSpeech, type ScannedProject } from "../project-fs/scan";
import {
  findEntityMedia,
  findFolderShot,
  folderCastStills,
  folderConditioning,
  folderProjectRecord,
  listFolderAssets,
  type FolderShot,
} from "../project-fs/folder-inputs";
import { storedFolderMediaPath } from "../media/paths";
import { resolveVoice, type ResolvedVoice } from "../voices/resolve";
import { hasFalEmbedding } from "../voices/fal-embedding";
import { VOICE_LANGUAGES, voicePassage, type VoiceLanguage } from "../voices/stock";
import { mediaId, projectModel } from '../project-fs/model';

/** A video of this project by id, project-relative path, or stored path. */
export async function audioSourceTakePath(projectId: string, takeId: string, db: Database.Database): Promise<string> {
  const model = projectModel(projectId, db);
  const matches = (model?.generations ?? []).filter((media) => media.media_kind === 'video' &&
    (media.id === takeId || media.path === takeId || media.file_path === takeId));
  if (matches.length === 1) return matches[0].file_path;
  if (matches.length > 1) throw refused('Source take id is ambiguous; use its project-relative path.');
  throw notFound('Source take not found in this project.');
}

// All intake paths reserve against the budget of the project they queue for, including UI calls.
const queueJob: typeof insertJob = (job, db, options) => {
  if (!db) throw new Error('Intake requires its database.');
  // Every job of one generation call carries the call's batch id, which wait_for_jobs can name.
  const batchId = generationCall.getStore()?.batchId;
  if (batchId) job.params.batch_id = batchId;
  const batch = intakeBatch.getStore();
  if (batch) {
    const id = randomUUID();
    const estimate = jobEstimate(job.type, job.params, db);
    job.params.cost = { ...job.params.cost, estimated_usd: estimate,
      ...(measuredOn(job.params.routing?.provider) ? { details: estimateFromHistory(db, job.params.routing.provider, job.type, job.params).reason, basis: 'estimated' } : {}) };
    const reason = estimate === null ? (job.params.cost as { details?: string } | undefined)?.details : undefined;
    const need = { backendId: job.backend_id ?? job.params.routing?.connection_id ?? null, provider: job.params.routing?.provider ?? '', graph: job.params.promptGraph };
    batch.push({ projectId: job.project_id, provider: job.params.routing?.provider ?? '', estimate, reason, need, insert: () => { insertJob(job, db, { ...options, id, notify: false }); } });
    return id;
  }
  return db.transaction(() => {
    const estimate = jobEstimate(job.type, job.params, db);
    checkBudget(db, job.project_id, estimate ?? 0);
    job.params.cost = { ...job.params.cost, estimated_usd: estimate,
      ...(measuredOn(job.params.routing?.provider) ? { details: estimateFromHistory(db, job.params.routing.provider, job.type, job.params).reason, basis: 'estimated' } : {}) };
    return insertJob(job, db, options);
  })();
};

/** Build all variants before committing any job or notifying the worker. */
function queueBatch(db: Database.Database, notify: boolean, build: () => string[]): string[] {
  if (intakeBatch.getStore()) return build();
  const staged: StagedJob[] = [];
  const ids = intakeBatch.run(staged, build);
  db.transaction(() => {
    checkStagedBudgets(db, staged);
    for (const job of staged) job.insert();
  })();
  if (notify) {
    const worker = getQueueWorker();
    for (const id of ids) worker.notify({ jobId: id, status: 'queued', progress: 0 });
    void worker.tick().catch((error) => console.error('Queue tick error:', error));
  }
  return ids;
}

function clampCount(count: number | undefined): number {
  return Math.max(1, Math.min(4, Math.trunc(count ?? 1)));
}

/** Lyrics made only of bracketed section tags, one or more, separated by white space. */
const SECTION_TAGS_ONLY = /^(\[[^[\]\n]{1,40}\]\s*)+$/;

/** Lyria 3.5 on FAL has one input, the prompt: lyrics and section tags are written there, never sent beside it. */
export const FAL_MUSIC_LYRICS_REFUSAL = 'On FAL.AI, Lyria 3.5 takes only a prompt: write the lyrics, structure and length in the prompt and leave lyrics empty, or render on Local or Modal.';

/** Music/SFX use their explicit FAL connection, just like speech; never a provider fallback. */
export async function enqueueGeneratedAudio(opts: {
  projectId: string; kind: 'music' | 'sfx'; prompt: string; lyrics?: string; instrumental?: boolean;
  durationS?: number; seed?: number; shotId?: string | null; sceneId?: string | null;
  /** Land in cut/audio/: score that runs across scenes. */
  cut?: boolean;
  sourceTakeId?: string;
  notify: boolean; db: Database.Database;
}): Promise<{ jobId: string; routing: RoutingSnapshot; estimateUsd: number | null }> {
  const { db } = opts;
  if (!getProject(opts.projectId, db)) throw notFound('Project not found.');
  if (opts.kind !== 'music' && opts.kind !== 'sfx') throw refused('Choose music or sfx.');
  if (typeof opts.prompt !== 'string' || !opts.prompt.trim()) throw refused('Audio prompt is required.');
  if ([opts.shotId, opts.sceneId, opts.cut].filter(Boolean).length > 1) throw refused('Choose one destination: a shot, a scene or the cut.');
  const model = projectModel(opts.projectId, db);
  if (opts.shotId && !model?.shots.some((shot) => shot.id === opts.shotId)) throw notFound('Shot not found in this project.');
  if (opts.sceneId && !model?.scenes.some((scene) => scene.id === opts.sceneId)) throw notFound('Scene not found in this project.');
  const config = AUDIO_GENERATION[opts.kind];
  if (opts.seed !== undefined && (!Number.isSafeInteger(opts.seed) || opts.seed < 0 || opts.seed > config.maxSeed)) throw refused(`Seed must be 0–${config.maxSeed}.`);
  if (opts.sourceTakeId && opts.kind !== 'sfx') throw refused('Only SFX accepts a source take.');
  if (opts.kind === 'sfx' && (opts.lyrics !== undefined || opts.instrumental !== undefined)) throw refused('Lyrics and instrumental mode apply to music only.');
  if (opts.lyrics !== undefined && typeof opts.lyrics !== 'string') throw refused('Lyrics must be text.');
  if (opts.instrumental !== undefined && typeof opts.instrumental !== 'boolean') throw refused('Instrumental must be boolean.');
  // An instrumental may carry section tags alone ([Intro] [Build] [Outro]): they shape a longer piece without words.
  const structure = opts.instrumental === true ? opts.lyrics?.trim() || undefined : undefined;
  if (structure && !SECTION_TAGS_ONLY.test(structure)) throw refused('Instrumental lyrics may hold only section tags, such as [Intro] [Build] [Outro]; for sung words, leave instrumental off.');
  const instrumental = opts.kind === 'music' ? opts.instrumental ?? !opts.lyrics?.trim() : undefined;
  let sourcePath: string | undefined;
  let sourceHash: string | undefined;
  let sourceDuration: number | undefined;
  if (opts.sourceTakeId) {
    const source = await audioSourceTakePath(opts.projectId, opts.sourceTakeId, db);
    const absolute = resolveProjectMediaPath(source, opts.projectId);
    if (!absolute) throw refused('Source take leaves this project.');
    const probe = await probeVideoAsync(absolute);
    if (!probe.duration_s) throw refused('Source take duration is unavailable.');
    sourceDuration = probe.duration_s;
    sourcePath = source;
    sourceHash = computeFileFingerprint(absolute) ?? undefined;
    if (!sourceHash) throw new Error('Could not fingerprint the source take.');
  }
  const routing = resolveOperationRouting('audio_generate', { audioKind: opts.kind, sourcePath }, db);
  // Foley's own range on a ComfyUI provider; FAL's endpoint's otherwise.
  const foley = routing.model_id === HUNYUAN_FOLEY_MODEL;
  const duration = opts.durationS ?? sourceDuration ?? config.defaultDuration;
  const [minimum, maximum] = foley ? FOLEY_DURATION_RANGE_S : config.fixture.supportedParams.durationRangeS!;
  if (!Number.isFinite(duration) || duration < minimum || duration > maximum) throw refused(`Duration must be ${minimum}–${maximum} seconds.`);
  if (sourceDuration !== undefined && duration > sourceDuration + 0.001) throw refused('Synchronized SFX duration exceeds the source take.');
  const seed = opts.seed ?? Math.floor(Math.random() * (Math.min(config.maxSeed, 1_000_000_000) + 1));
  const local = routing.provider !== 'fal';
  // Lyria has nowhere to put lyrics or section tags beside its prompt, so they are refused rather than dropped.
  if (!local && opts.kind === 'music' && opts.lyrics?.trim()) throw refused(FAL_MUSIC_LYRICS_REFUSAL);
  const lyrics = opts.kind !== 'music' ? undefined : instrumental ? structure ?? '' : opts.lyrics ?? '';
  // Modal is priced by queueJob from measured history; Local is free.
  const cost = routing.provider === 'modal' ? null : local ? { totalUsd: 0, breakdown: 'Local compute' } : estimateFalAudioCost(opts.kind, duration, Boolean(sourcePath));
  /*
    YuE2 sings whatever its planned score puts in the Vocal voice, lyrics or none, so an
    instrumental queues the planner alone; the worker moves the Vocal notes to Ins, as
    YuE2's own instrumental workflow does, and renders from that score (yue2-score.ts).
  */
  const yue2Instrumental = local && opts.kind === 'music' && instrumental === true;
  if (yue2Instrumental && routing.provider === 'modal') throw refused(MODAL_INSTRUMENTAL_REFUSAL);
  const comfy = !local ? null : opts.kind === 'music'
    ? { promptGraph: yue2Instrumental ? buildYuE2PlanGraph({ style: opts.prompt, lyrics: lyrics!, seed }) : buildYuE2Graph({ style: opts.prompt, lyrics: lyrics!, duration, seed }),
      checkpoint: YUE2_CHECKPOINT, ...(yue2Instrumental ? { yue2_instrumental: true } : {}) }
    : { promptGraph: buildHunyuanFoleyGraph({ prompt: opts.prompt, duration, seed, sourceVideoPath: sourcePath }), checkpoint: FOLEY_MODEL_FILE };

  const backend_id = routing.connection_id === 'fal-default' ? null : routing.connection_id || null;
  const jobId = queueJob({ project_id: opts.projectId, type: 'audio_generate', backend_id, params: {
    routing, model_id: routing.model_id, audio_kind: opts.kind, prompt: opts.prompt,
    duration_s: duration, requested_duration_s: duration, seed,
    ...(opts.kind === 'music' ? { lyrics, instrumental } : {}),
    shot_id: opts.shotId ?? null, scene_id: opts.sceneId ?? null,
    folder: opts.cut ? { target_id: null, target_kind: null, subfolder: 'cut', role: opts.kind } : { target_id: opts.shotId ?? opts.sceneId ?? null, target_kind: opts.shotId ? 'shot' : opts.sceneId ? 'scene' : null, subfolder: 'audio', role: opts.kind },
    ...(sourcePath ? { source_video_path: sourcePath, reference_video_paths: [sourcePath], reference_fingerprints: [{ file_path: sourcePath, fingerprint: sourceHash }] } : {}),
    ...(cost ? { cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } } : {}),
    ...(comfy ?? {}),
  } }, db, { notify: opts.notify });
  const queued = db.prepare('SELECT params_json FROM jobs WHERE id = ?').get(jobId) as { params_json: string } | undefined;
  return { jobId, routing, estimateUsd: queued ? JSON.parse(queued.params_json).cost?.estimated_usd ?? null : cost?.totalUsd ?? null };
}

/**
 * The ComfyUI stills graph for the checkpoint routing fixed.
 *
 * This is the one place that turns routing's model into a graph, so an asset
 * sheet and a storyboard can never be built by different checkpoints.
 */
function buildStillsGraph(
  routing: RoutingSnapshot,
  input: { prompt: string; width: number; height: number; seed: number; referenceImages: string[] }
): { graph: Record<string, any>; checkpoint: string } {
  const modelId = routing.model_id;
  if (routing.workflow_id) {
    const plugin = getWorkflowPlugin(routing.workflow_id);
    if (!plugin || plugin.kind !== "image" || plugin.runtime.type !== "comfyui") {
      throw Object.assign(new Error(`The workflow plugin '${routing.workflow_id}' is no longer a valid still workflow.`), { status: 404 });
    }
    // Each take is built from the plugin, so its seed lands wherever the plugin binds it.
    const graph = buildComfyWorkflowGraph(plugin.runtime, {
      prompt: input.prompt, seed: input.seed, width: input.width, height: input.height, reference_images: input.referenceImages,
    });
    return { graph, checkpoint: modelId };
  }
  if (modelId === QWEN_STILLS_MODEL) {
    return { graph: buildQwenImageGraph(input), checkpoint: QWEN_IMAGE_MODEL };
  }
  if (modelId === QWEN_STILLS_TURBO_MODEL) {
    return { graph: buildQwenImageGraph({ ...input, turbo: true }), checkpoint: QWEN_IMAGE_TURBO_MODEL };
  }
  if (modelId === KREA_STILLS_MODEL) {
    return { graph: buildKreaImageGraph(input), checkpoint: KREA_IMAGE_MODEL };
  }
  throw new Error(`No ComfyUI stills graph for model '${modelId}'.`);
}

/** Another take of a stills graph: a plugin's is rebuilt, since its seed may sit on any input. */
function reseedStills(
  routing: RoutingSnapshot,
  graph: Record<string, any>,
  seed: number,
  input: { prompt: string; width: number; height: number; referenceImages: string[] }
): Record<string, any> {
  return routing.workflow_id ? buildStillsGraph(routing, { ...input, seed }).graph : reseedGraph(graph, seed);
}

/**
 * A line on FAL: its characters, priced, unless its voice has not been cloned
 * there yet. The clone runs first and FAL does not price it, so the line's
 * cost is then unknown and needs the caller's consent.
 */
export function falSpeechCost(text: string, voice: ResolvedVoice): { totalUsd: number | null; breakdown: string } {
  const cost = estimateFalTtsCost(text.length);
  return hasFalEmbedding(voice) ? cost
    : { totalUsd: null, breakdown: `${cost.breakdown}, plus an unpriced first clone of this voice` };
}

/**
 * A line in a voice. The speaker is a character, who speaks in their own
 * voice, or nobody, in which case the project's narrator speaks it. Every
 * provider clones the same Qwen3-TTS voice from its sample and transcript, so a
 * line sounds like the same person wherever it is rendered; a character with
 * no voice is refused, never given another.
 */
export function enqueueAudioTts(opts: {
  projectId: string;
  assetId?: string | null;
  seed?: number;
  text: string;
  shotId?: string | null;
  languageCode?: string;
  /** A project folder destination; the worker lands the clip there instead of writing a row. */
  folder?: FolderJobTarget;
  /** breeze: Breeze TTS 2, drama: Drama 3, on any ComfyUI provider (not FAL); default Qwen3-TTS. */
  engine?: SpeechEngine;
  notify: boolean;
  db: Database.Database;
}): { jobId: string; routing: RoutingSnapshot } {
  const refuse = (message: string, status = 400): never => { throw Object.assign(new Error(message), { status }); };
  const asset = opts.assetId ? getAsset(opts.assetId, opts.db, opts.projectId) : null;
  if (opts.assetId && (!asset || asset.project_id !== opts.projectId || asset.kind !== "character")) {
    refuse("Character not found in this project", 404);
  }
  const text = opts.text.trim();
  if (!text) refuse("Speech text is required");
  if (opts.shotId) {
    const shot = getShot(opts.shotId, opts.db, opts.projectId);
    if (!shot || shot.project_id !== opts.projectId) refuse("Shot not found in this project", 404);
  }
  const voiceRef = asset ? asset.qwen_voice ?? null : getProject(opts.projectId, opts.db)?.narrator ?? null;
  if (!voiceRef) refuse(asset ? `Give ${asset.name} a voice first` : "Choose the project's narrator first");
  const voice = resolveVoice(opts.projectId, voiceRef!);
  if (typeof voice === "string") refuse(voice);
  const resolved = voice as ResolvedVoice;

  const routing = resolveOperationRouting("audio_tts", { speechEngine: opts.engine }, opts.db);
  const folder = opts.folder ?? (opts.shotId ? { target_id: opts.shotId, target_kind: "shot", subfolder: "audio", role: "speech" }
    : asset ? { target_id: asset.id, target_kind: "character", subfolder: "audio", role: "speech" }
      : { target_id: null, target_kind: null, subfolder: "audio", role: "speech" });
  const seed = opts.seed ?? Math.floor(Math.random() * 1_000_000_000);
  const projectSample = "stock" in resolved.voice ? null : resolved.input;
  const common = {
    routing,
    asset_id: asset?.id || null,
    shot_id: opts.shotId || null,
    text,
    voice_id: resolved.id,
    voice_name: asset?.name ?? resolved.name,
    qwen_voice: resolved.voice,
    ...(opts.languageCode ? { language_code: opts.languageCode } : {}),
    ...(projectSample ? { reference_audio_paths: [projectSample], reference_fingerprints: [{ file_path: projectSample, fingerprint: resolved.fingerprint }] } : {}),
    // Speech for a shot goes to its audio/; a character's own line to theirs; anything else to unassigned/.
    folder,
    model_id: routing.model_id,
  };
  if (routing.provider === "fal") {
    const cost = falSpeechCost(text, resolved);
    const jobId = queueJob({
      project_id: opts.projectId, type: "audio_tts", backend_id: routing.connection_id || null,
      params: { ...common, cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
    }, opts.db, { notify: opts.notify });
    return { jobId, routing };
  }
  const jobId = queueJob({
    project_id: opts.projectId, type: "audio_tts", backend_id: routing.connection_id || null,
    params: {
      ...common,
      // Modal is priced by queueJob from measured history; Local is free.
      ...(routing.provider === "local" ? { cost: { estimated_usd: 0, details: "Local compute" } } : {}),
      // Drama 3 is its W4A8 build on Local and Fish Audio's own FP8 checkpoint on Modal and RunningHub.
      ...(opts.engine === "drama" && routing.provider === "local"
        ? { promptGraph: buildDrama3W4A8TtsGraph({ text, referenceAudioPath: resolved.input, referenceText: resolved.transcript, seed }), checkpoint: DRAMA3_W4A8_MODEL }
        : opts.engine === "drama"
        ? { promptGraph: buildDrama3TtsGraph({ text, referenceAudioPath: resolved.input, referenceText: resolved.transcript, seed }), checkpoint: DRAMA3_TTS_FOLDER }
        : opts.engine === "breeze"
        ? { promptGraph: buildBreezeTtsGraph({ mode: "clone", text, referenceAudioPath: resolved.input, referenceText: resolved.transcript, seed }), checkpoint: BREEZE_TTS_FOLDER }
        : { promptGraph: buildQwenTtsGraph({ mode: "clone", text, referenceAudioPath: resolved.input, referenceText: resolved.transcript, language: opts.languageCode, seed }), checkpoint: QWEN_TTS_CLONE_MODEL }),
      seed,
    },
  }, opts.db, { notify: opts.notify });
  return { jobId, routing };
}

/**
 * A new voice from a description: it reads `text`, else its language's fixed
 * passage, so the clip is its own exact transcript and can be cloned as it stands. It
 * lands in the project's voices/ for characters and the narrator to use.
 */
export function enqueueVoiceDesign(opts: {
  projectId: string;
  description: string;
  language: VoiceLanguage;
  /** What the voice reads, e.g. a line in the character's own words. */
  text?: string;
  name?: string;
  sex?: 'male' | 'female' | string;
  age?: string;
  seed?: number;
  /** breeze: Breeze TTS 2 on any ComfyUI provider (not FAL); default Qwen3-TTS. */
  engine?: SpeechEngine;
  notify: boolean;
  db: Database.Database;
}): { jobId: string; routing: RoutingSnapshot } {
  const refuse = (message: string): never => { throw Object.assign(new Error(message), { status: 400 }); };
  if (opts.engine === "drama") refuse("Drama 3 clones a voice but designs none. Design it with Qwen3-TTS or Breeze TTS 2, then speak its lines with Drama 3.");
  const description = opts.description.trim();
  if (!description) refuse("Describe the voice.");
  if (!VOICE_LANGUAGES.includes(opts.language)) refuse("A voice speaks English or Chinese.");
  const text = opts.text?.trim() || voicePassage(opts.language);
  const routing = resolveOperationRouting("audio_tts", { speechEngine: opts.engine }, opts.db);
  const seed = opts.seed ?? Math.floor(Math.random() * 1_000_000_000);
  const name = opts.name?.trim() || undefined;
  const sex = opts.sex?.trim() || undefined;
  const age = opts.age?.trim() || undefined;
  const common = {
    routing,
    asset_id: null,
    shot_id: null,
    text,
    voice_design: description,
    ...(name ? { voice_name: name } : {}),
    ...(sex ? { voice_sex: sex } : {}),
    ...(age ? { voice_age: age } : {}),
    language_code: opts.language,
    folder: { target_id: null, target_kind: null, subfolder: "voices", role: "voice" } satisfies FolderJobTarget,
    model_id: routing.model_id,
  };
  if (routing.provider === "fal") {
    const cost = estimateFalTtsCost(text.length);
    const jobId = queueJob({
      project_id: opts.projectId, type: "audio_tts", backend_id: routing.connection_id || null,
      params: { ...common, cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
    }, opts.db, { notify: opts.notify });
    return { jobId, routing };
  }
  const jobId = queueJob({
    project_id: opts.projectId, type: "audio_tts", backend_id: routing.connection_id || null,
    params: {
      ...common,
      ...(routing.provider === "local" ? { cost: { estimated_usd: 0, details: "Local compute" } } : {}),
      ...(opts.engine === "breeze"
        ? { promptGraph: buildBreezeTtsGraph({ mode: "design", text, description, seed }), checkpoint: BREEZE_TTS_FOLDER }
        : { promptGraph: buildQwenTtsGraph({ mode: "design", text, description, language: opts.language, seed }), checkpoint: QWEN_TTS_DESIGN_MODEL }),
      seed,
    },
  }, opts.db, { notify: opts.notify });
  return { jobId, routing };
}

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
  renderPreset?: 'draft' | 'final';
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
  const row = projectModel(opts.projectId, db)?.generations.find((item) => item.id === opts.guideAudioGenerationId && item.media_kind === "audio");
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
    throw refused("MiniMax H3 guide audio is only supported by Local and Modal ComfyUI.");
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
    db
  );

  // A workflow plugin takes guide audio only as a FAL audio reference; queueWorkflowTakes checks that it sends one.
  if (guideAudio && routing.workflow_id && routing.provider !== "fal") {
    throw Object.assign(new Error("Guide audio drives MiniMax H3 or a FAL workflow that sends {{reference_audio}}; render this shot with one of them."), { status: 400 });
  }
  if (guideAudio && !routing.workflow_id) {
    if (count !== 1) throw refused("A guide audio render accepts exactly one video take.");
    if (routing.provider === "fal") throw refused("MiniMax H3 guide audio is only supported by Local and Modal ComfyUI.");
    if (inputs.shot.mode !== "Ref2VA" && !inputs.frameAnchors.start) throw refused("Guide audio needs a Start frame in frame mode.");
  }

  if (!routing.workflow_id && !isH3VideoQuality(inputs.project.video_quality, routing.provider)) throw refused(h3QualityRefusal(inputs.project.video_quality, routing.provider));
  // FAL's MiniMax H3 renders the take's own tier.
  const resolution = routing.provider === "fal" && !routing.workflow_id ? inputs.project.video_quality : undefined;
  const { jobIds, snapshot } = queueVideoTakes({
    projectId: opts.projectId, inputs, routing, guideAudio, count,
    resolution, renderPreset: opts.renderPreset, cost: opts.cost, notify: opts.notify, db,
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
  renderPreset?: 'draft' | 'final';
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

  const snapshot = buildShotGenerationSnapshot(
    inputs,
    routing,
    {
      ...(normalizedCost
        ? { destination_kind: "shot" as const, destination_id: inputs.shot.id, cost: normalizedCost }
        : {}),
      ...(guideAudio ? { guideAudio } : {}),
    }
  );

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
    throw Object.assign(new Error(`FAL renders MiniMax H3 takes of ${falMinimum} s or longer; this shot is ${inputs.duration.requested} s. Use Local or Modal, or lengthen the shot.`), { status: 400 });
  }

  if (!isFal) {
    const comfy = buildComfyGraphFromInputs(inputs, db, {
      guideAudioFilePath: guideAudio?.file_path,
      turbo: routing.model_id === H3_TURBO_MODEL,
    });
    baseGraph = comfy.graph;
    checkpoint = comfy.checkpoint;
  }

  const takes: Array<{ seed: number; graph?: Record<string, any> }> = [
    { seed: inputs.seed, graph: baseGraph },
  ];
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

  const jobIds: string[] = queueBatch(db, opts.notify, () => takes.map((take) =>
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
      { notify: opts.notify }
    )
  ));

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
function queueWorkflowTakes(opts: Parameters<typeof queueVideoTakes>[0] & {
  plugin: WorkflowPlugin;
  snapshot: ReturnType<typeof buildShotGenerationSnapshot>;
}): { jobIds: string[]; snapshot: ReturnType<typeof buildShotGenerationSnapshot> } {
  const { plugin, snapshot, inputs, routing, count, db } = opts;
  const runtime = plugin.runtime;
  const refuse = (message: string): never => { throw Object.assign(new Error(message), { status: 400 }); };
  const mode = inputs.shot.mode;
  const duration = Math.round(inputs.duration.requested);
  // Routing admits only video plugins here, and the schema requires their range.
  const [shortest, longest] = plugin.duration_s!;
  if (duration < shortest || duration > longest) refuse(`${plugin.name} renders takes of ${shortest}-${longest} s; this shot is ${duration} s.`);

  const start = snapshot.media.frame_anchors.start;
  const end = snapshot.media.frame_anchors.end;
  // Frame anchors are listed among the references too; only the rest are references.
  const references = snapshot.media.references.filter((ref) => ref.role !== "frame_start" && ref.role !== "frame_end");
  const imageRefs = references.filter((ref) => ref.kind === "image").map((ref) => ref.file_path);
  const audioRefs = [...references.filter((ref) => ref.kind === "audio").map((ref) => ref.file_path), ...(opts.guideAudio ? [opts.guideAudio.file_path] : [])];
  const takesAudio = runtime.type === "fal" && Object.values(falWorkflowEndpoint(plugin, mode).input).some((value) => value === "{{reference_audio}}");
  if (references.some((ref) => ref.kind === "video")) refuse(`${plugin.name} takes no video references; remove them.`);
  if (audioRefs.length && !takesAudio) refuse(`${plugin.name} takes no audio; remove the audio references and guide speech, or use a workflow that sends {{reference_audio}}.`);
  if (mode !== "Ref2VA" && imageRefs.length > 0) refuse(`${plugin.name} sends references only for reference shots.`);

  const common = {
    routing, snapshot, shot_id: inputs.shot.id, mode,
    frame_anchors: { start, end },
    reference_images: imageRefs, reference_image_paths: imageRefs,
    duration_s: duration, requested_duration_s: inputs.duration.requested,
    width: inputs.dims.width, height: inputs.dims.height,
    aspect_ratio: inputs.project.aspect_ratio, quality: inputs.project.video_quality,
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
      jobIds: queueBatch(db, opts.notify, () => seeds.map((seed) => queueJob({
        project_id: opts.projectId, type: "video_generate", backend_id: routing.connection_id || null,
        params: {
          // A seed the endpoint is never sent is not recorded as the take's.
          ...common, seed: sends("seed") ? seed : null, resolution,
          ...(audioRefs.length ? { reference_audio_paths: audioRefs, guide_audio_generation_id: opts.guideAudio?.generation_id ?? null } : {}),
          workflow: { id: plugin.id, name: plugin.name, runtime: "fal", endpoint: entry.endpoint, input: entry.input, resolution },
          cost: { estimated_usd: cost.totalUsd, details: `${plugin.name}: ${cost.breakdown}` },
        },
      }, db, { notify: opts.notify }))),
    };
  }

  if (runtime.references) {
    if (mode !== "Ref2VA") refuse(`${plugin.name} renders reference shots only.`);
    if (imageRefs.length === 0) refuse(`${plugin.name} needs at least one image reference.`);
    if (imageRefs.length > runtime.references.max) refuse(`${plugin.name} takes up to ${runtime.references.max} image references; this shot has ${imageRefs.length}.`);
  } else if (imageRefs.length > 0) refuse(`${plugin.name} takes no references; use a frame shot or the built-in model.`);
  if (start && !runtime.inputs.start_frame) refuse(`${plugin.name} takes no Start frame; remove it or use the built-in model.`);
  if (end && !runtime.inputs.end_frame) refuse(`${plugin.name} takes no End frame; remove it or use the built-in model.`);
  return {
    snapshot,
    jobIds: queueBatch(db, opts.notify, () => seeds.map((seed) => queueJob({
      project_id: opts.projectId, type: "video_generate", backend_id: routing.connection_id || null,
      params: {
        ...common, seed,
        frames: inputs.duration.frames, fps: inputs.duration.fps,
        workflow: { id: plugin.id, name: plugin.name, runtime: "comfyui" },
        checkpoint: routing.model_id,
        promptGraph: buildComfyWorkflowGraph(runtime, {
          prompt: inputs.promptText, seed, width: inputs.dims.width, height: inputs.dims.height,
          frames: inputs.duration.frames, fps: inputs.duration.fps, start_frame: start, end_frame: end,
          ...(runtime.references ? { reference_images: imageRefs } : {}),
        }),
        ...(routing.provider === "local" ? { cost: { estimated_usd: 0, details: "Local compute" } } : {}),
      },
    }, db, { notify: opts.notify }))),
  };
}

export interface EnqueueAssetImageOptions {
  renderPreset?: 'draft' | 'final';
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
  /** A stills model named in place of the provider's own (not on FAL). */
  model?: StillsModel | null;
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
  const folder: FolderJobTarget = opts.folder ?? (asset && asset.kind !== "storyboard"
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
  const routing = resolveGenerationRouting(
    {
      kind: "image",
      referenceCount: referenceImages.length,
      provider: opts.provider,
      connection_id: opts.connectionId,
      workflow: opts.workflow,
      turbo: opts.turbo,
      model: opts.model,
    },
    db
  );
  const isFalImage = routing.provider === "fal";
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

  const takes: Array<{ seed: number; graph?: Record<string, any> }> = [
    { seed: firstSeed, graph: baseGraph },
  ];
  for (let i = 1; i < count; i++) {
    const takeSeed = Math.floor(Math.random() * 1000000000);
    takes.push({
      seed: takeSeed,
      graph: baseGraph ? reseedStills(routing, baseGraph, takeSeed, {
        prompt: opts.prompt, width: dims.width, height: dims.height, referenceImages,
      }) : undefined,
    });
  }

  const jobIds: string[] = queueBatch(db, opts.notify, () => takes.map((take) =>
    queueJob(
      {
        project_id: opts.projectId,
        type: "image_generate",
        backend_id: routing.connection_id || null,
        /*
          Every key is built here. Caller params used to be spread in, and the
          worker read a caller `snapshot.routing.model_id` ahead of `routing` —
          which let a request name the paid endpoint it was dispatched to.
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
          seed: take.seed,
          width,
          height,
          aspect_ratio: opts.aspectRatio,
          quality: opts.imageQuality,
          render_preset: opts.renderPreset,
          fal_quality: opts.falQuality,
          model_id: modelId,
          checkpoint,
          promptGraph: take.graph,
        },
      },
      db,
      { notify: opts.notify }
    )
  ));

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
  choice: StoryboardReferenceChoice = {}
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
      if (!start) throw new StoryboardNotReadyError("Set conditioning.start to the opening still first; the closing frame is drawn from it.");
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

function badRequest(message: string): Error {
  const err: any = new Error(message);
  err.status = 400;
  return err;
}

/**
 * Queue a video's cutout (BiRefNet): free on Local, on FAL billed by compute
 * time that is unknown until it runs. The same source open returns that job.
 */
export function enqueueVideoMatte(opts: { projectId: string; source: string; durationS: number | null; db: Database.Database }): { jobId: string; reused: boolean; estimate_usd: number | null; provider: string } {
  const { db, projectId } = opts;
  const routing = resolveOperationRouting("video_matte", undefined, db);
  if (routing.provider === "modal") throw badRequest("Background removal runs on Local or FAL.AI; Valryn cannot run it on Modal yet. Choose Local or FAL.AI and ask again.");
  const open = db.prepare(
    "SELECT id, json_extract(params_json, '$.cost.estimated_usd') AS estimate FROM jobs WHERE project_id = ? AND type = 'video_matte' AND status IN ('queued', 'running') AND json_extract(params_json, '$.source') = ?"
  ).get(projectId, opts.source) as { id: string; estimate: number | null } | undefined;
  if (open) return { jobId: open.id, reused: true, estimate_usd: open.estimate, provider: routing.provider };
  const cost = routing.provider === "fal" ? estimateFalBackgroundRemovalCost() : { totalUsd: 0, breakdown: "Local ComfyUI" };
  const jobId = queueJob({
    project_id: projectId,
    type: "video_matte",
    backend_id: routing.connection_id ?? null,
    params: { routing, source: opts.source, duration_s: opts.durationS, cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
  }, db);
  return { jobId, reused: false, estimate_usd: cost.totalUsd, provider: routing.provider };
}

/**
 * Queue a motion graphic's render: HyperFrames on this machine, free. The
 * same composition, settings and source hash already queued or running is
 * returned instead of a second render.
 */
export function enqueueMotionRender(opts: { projectId: string; composition: string; hash: string; settings: Record<string, unknown>; timesS?: number[]; db: Database.Database }): { jobId: string; reused: boolean } {
  const { db, projectId } = opts;
  const open = db.prepare(
    "SELECT id FROM jobs WHERE project_id = ? AND type = 'motion_render' AND status IN ('queued', 'running') AND json_extract(params_json, '$.hash') = ? AND json_extract(params_json, '$.settings.target') = ?"
  ).get(projectId, opts.hash, String(opts.settings.target)) as { id: string } | undefined;
  if (open) return { jobId: open.id, reused: true };
  const jobId = queueJob({
    project_id: projectId,
    type: "motion_render",
    backend_id: null,
    params: { routing: resolveOperationRouting("motion_render", undefined, db), source: opts.composition, hash: opts.hash, settings: opts.settings,
      ...(opts.timesS ? { times_s: opts.timesS } : {}), cost: { estimated_usd: 0, details: "HyperFrames on this machine" } },
  }, db);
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
export function enqueueUpscale(opts: { projectId: string; mode: 'media' | 'film'; zip?: boolean; language?: string; versions?: 'separate' | 'tracks'; source?: string; target: string; upscaler: Upscaler; detail: boolean; outputFrames: number | null; frame: { width: number; height: number }; db: Database.Database }):
  { jobId: string; reused: boolean; estimate_usd: number | null; provider: string } {
  const { db, projectId } = opts;
  const routing = resolveOperationRouting("video_upscale", undefined, db);
  routing.model_id = opts.detail ? SEEDVR2_MODEL : opts.upscaler;
  const request = { mode: opts.mode, ...(opts.zip ? { zip: true } : {}), ...(opts.language ? { language: opts.language } : {}), ...(opts.versions ? { versions: opts.versions } : {}), source: opts.source ?? null, target: opts.target, upscaler: opts.upscaler, detail: opts.detail };
  const open = db.prepare(
    "SELECT id, json_extract(params_json, '$.cost.estimated_usd') AS estimate FROM jobs WHERE project_id = ? AND type = 'video_upscale' AND status IN ('queued', 'running') AND json_extract(params_json, '$.request') = json(?)"
  ).get(projectId, JSON.stringify(request)) as { id: string; estimate: number | null } | undefined;
  if (open) return { jobId: open.id, reused: true, estimate_usd: open.estimate, provider: routing.provider };
  const cost = { totalUsd: 0, breakdown: `${opts.upscaler === PROTEUS_MODEL ? "Topaz Proteus" : "RTX VSR in Local ComfyUI"}${opts.detail ? " after SeedVR2 7B" : ""} on this computer` };
  const jobId = queueJob({
    project_id: projectId,
    type: "video_upscale",
    backend_id: routing.connection_id ?? null,
    params: { routing, request, ...request, source: opts.source ?? "cut.json", cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
  }, db);
  return { jobId, reused: false, estimate_usd: cost.totalUsd, provider: routing.provider };
}

/**
 * Queue a project file's clean voice (AuK, with DeepFilterNet's effects
 * beside it), on Local's ComfyUI and free whatever provider is selected. The
 * same source already queued or running is returned instead of a second job.
 */
export function enqueueVoiceEnhance(opts: { projectId: string; source: string; durationS: number | null; db: Database.Database }): { jobId: string; reused: boolean; estimate_usd: number | null; provider: string } {
  const { db, projectId } = opts;
  const routing = resolveOperationRouting("audio_enhance", undefined, db);
  const open = db.prepare(
    "SELECT id, json_extract(params_json, '$.cost.estimated_usd') AS estimate FROM jobs WHERE project_id = ? AND type = 'audio_enhance' AND status IN ('queued', 'running') AND json_extract(params_json, '$.source') = ?"
  ).get(projectId, opts.source) as { id: string; estimate: number | null } | undefined;
  if (open) return { jobId: open.id, reused: true, estimate_usd: open.estimate, provider: routing.provider };
  const cost = { totalUsd: 0, breakdown: "Local ComfyUI" };
  const jobId = queueJob({
    project_id: projectId,
    type: "audio_enhance",
    backend_id: routing.connection_id ?? null,
    params: { routing, source: opts.source, duration_s: opts.durationS, cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
  }, db);
  return { jobId, reused: false, estimate_usd: cost.totalUsd, provider: routing.provider };
}

/**
 * Queue a project file's transcript (Whisper), on this machine and free
 * whatever provider is selected. The same source already queued or running
 * is returned instead of a second job.
 */
export function enqueueTranscribe(opts: { projectId: string; source: string; durationS: number | null; language?: string; wordTimes?: boolean; db: Database.Database }): { jobId: string; reused: boolean; estimate_usd: number | null; provider: string } {
  const { db, projectId } = opts;
  const routing = resolveOperationRouting("audio_transcribe", undefined, db);
  const open = db.prepare(
    // An open job joins only a request for the same language (or none forced): a forced one is not answered by a guess.
    "SELECT id, json_extract(params_json, '$.cost.estimated_usd') AS estimate FROM jobs WHERE project_id = ? AND type = 'audio_transcribe' AND status IN ('queued', 'running') AND json_extract(params_json, '$.source') = ? AND (? IS NULL OR json_extract(params_json, '$.language') IS ?)"
  ).get(projectId, opts.source, opts.language ?? null, opts.language ?? null) as { id: string; estimate: number | null } | undefined;
  if (open) return { jobId: open.id, reused: true, estimate_usd: open.estimate, provider: routing.provider };
  const cost = { totalUsd: 0, breakdown: "Local CPU" };
  const jobId = queueJob({
    project_id: projectId,
    type: "audio_transcribe",
    backend_id: null,
    params: { routing, source: opts.source, duration_s: opts.durationS, ...(opts.language ? { language: opts.language } : {}), ...(opts.wordTimes ? { word_times: true } : {}), cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
  }, db);
  return { jobId, reused: false, estimate_usd: cost.totalUsd, provider: routing.provider };
}

/** What an assemble job renders: cut.json (as the film or the Export zip), an edit list, or the current takes. */
export type AssembleRequest =
  | { mode: "cut"; zip: boolean; delivery?: DeliveryTarget; language?: string; versions?: "separate" | "tracks"; scenes?: string[] }
  | { mode: "edit"; options: Record<string, unknown> };

/**
 * Queue an assembly. Rendering a long film outlasts an API call, so it runs on
 * the worker like any other job and the agent waits for it. The same request
 * already queued or running is returned instead of a second one, so a retried
 * call never renders the film twice.
 */
export function enqueueAssemble(opts: { projectId: string; request: AssembleRequest; db: Database.Database }): { jobId: string; reused: boolean } {
  const { db, projectId } = opts;
  const request = JSON.stringify(opts.request);
  const open = db.prepare(
    "SELECT id FROM jobs WHERE project_id = ? AND type = 'assemble' AND status IN ('queued', 'running') AND json_extract(params_json, '$.request') = json(?)"
  ).get(projectId, request) as { id: string } | undefined;
  if (open) return { jobId: open.id, reused: true };
  const jobId = queueJob({
    project_id: projectId,
    type: "assemble",
    backend_id: null,
    params: { routing: resolveOperationRouting("assemble", undefined, db), request: opts.request },
  }, db);
  return { jobId, reused: false };
}

// ---------------------------------------------------------------------------
// Project folders
// ---------------------------------------------------------------------------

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
  /** A stills model named in place of the provider's own (not on FAL). */
  model?: StillsModel | null;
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
      `No ${opts.slot === "start" ? "opening" : "closing"} frame is planned in storyboard_plan. Describe it or pass a prompt.`
    );
  }

  const { references, referenceImages } = folderStoryboardReferences(scan, found, opts.slot, opts.choice);

  const routing = resolveGenerationRouting({ kind: "image", referenceCount: referenceImages.length, workflow: opts.workflow, turbo: opts.turbo, model: opts.model }, db);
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
  const firstSeed = opts.seed ?? Math.floor(Math.random() * 1000000000);
  let baseGraph: Record<string, any> | undefined;
  let checkpoint: string | undefined;
  if (!isFal) {
    ({ graph: baseGraph, checkpoint } = buildStillsGraph(routing, {
      prompt, width: frame.width, height: frame.height, seed: firstSeed, referenceImages,
    }));
  }
  const takes: Array<{ seed: number; graph?: Record<string, any> }> = [{ seed: firstSeed, graph: baseGraph }];
  for (let i = 1; i < clampCount(opts.count); i++) {
    const seed = Math.floor(Math.random() * 1000000000);
    takes.push({ seed, graph: baseGraph ? reseedStills(routing, baseGraph, seed, {
      prompt, width: frame.width, height: frame.height, referenceImages,
    }) : undefined });
  }
  const folder: FolderJobTarget = {
    target_id: found.shot.data.id, target_kind: "shot", subfolder: "storyboards",
    role: opts.slot === "start" ? "opening" : "closing",
  };
  const referenceFingerprints = referenceImages.map((file_path) => {
    const absolute = resolveProjectMediaPath(file_path, project.id);
    const fingerprint = absolute ? computeFileFingerprint(absolute) : null;
    if (!fingerprint) throw refused('Storyboard reference is missing or outside this project.');
    return { file_path, fingerprint };
  });
  const jobIds = queueBatch(db, opts.notify, () => takes.map((take) => queueJob({
    project_id: project.id,
    type: "image_generate",
    backend_id: routing.connection_id || null,
    params: {
      routing, folder, prompt,
      reference_images: referenceImages,
      reference_fingerprints: referenceFingerprints,
      seed: take.seed,
      width: frame.width, height: frame.height,
      aspect_ratio: project.aspect_ratio,
      quality,
      fal_quality: "medium",
      model_id: routing.model_id,
      checkpoint,
      promptGraph: take.graph,
    },
  }, db, { notify: opts.notify })));
  return { jobIds, routing, prompt, referenceImages };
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
export function folderGuideSpeech(scan: ScannedProject, found: NonNullable<ReturnType<typeof findFolderShot>>, db: Database.Database,
  options: { workflow?: string | null; provider: string }): { id?: string; duration_s?: number; note?: string } | null {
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
  renderPreset?: 'draft' | 'final';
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
  let count = clampCount(opts.count);

  let guideAudioGenerationId: string | undefined;
  if (opts.guideSpeech !== undefined) {
    // A clip the caller chose is sent as chosen; enqueueShotVideo applies its own guide-audio rules.
    guideAudioGenerationId = opts.guideSpeech ?? undefined;
  } else {
    const guide = folderGuideSpeech(scan, found, db, { workflow: opts.workflow, provider: resolveGenerationRouting({ kind: "video" }, db).provider });
    if (guide?.note) notes.push(guide.note);
    guideAudioGenerationId = guide?.id;
    if (guideAudioGenerationId && count !== 1) { count = 1; notes.push("A guide audio render makes one take."); }
  }

  const queued = enqueueShotVideo({
    projectId: project.id, shotId: found.shot.data.id, promptOverride: opts.promptOverride, seed: opts.seed,
    duration_s: opts.duration_s, aspectRatio: opts.aspectRatio, videoQuality: opts.videoQuality ?? project.video_quality,
    extraMediaReferences: opts.extraMediaReferences?.length ? opts.extraMediaReferences : undefined,
    renderPreset: opts.renderPreset, guideAudioGenerationId, count, workflow: opts.workflow, turbo: opts.turbo, notify: opts.notify, db,
  });
  return { ...queued, notes };
}
