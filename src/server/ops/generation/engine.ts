import type Database from 'better-sqlite3';
import { estimateFalWorkflowCost, getWorkflowPlugin, workflowRunsOn, type WorkflowPlugin } from '../../workflows/plugins';
import { posix } from 'node:path';
import {
  estimateFalImageCost,
  estimateFalTtsCost,
  estimateFalVideoCost,
  estimateFromHistory,
  type MeasuredProvider,
  measuredOn,
  resolveFalImageResolution,
  resolveFalVideoResolution,
} from '../../cost';
import { getDb } from '../../db/connection';
import { FAL_ENDPOINTS, FAL_SUNBURST_IMAGE_EDIT_FIXTURE, type StillsModel } from '../../providers/fixtures';
import { QWEN_IMAGE_MAX_REFERENCE_IMAGES } from '../../comfy/graphs/qwen_image';
import { getRememberedProvider, refuseOnRunningHub, refuseStillsModel, refuseTurbo, resolveGenerationRouting, resolveOperationRouting } from '../../providers/routing';
import { redactProviderMessage } from '../../providers/redact';
import {
  enqueueAssetImage,
  enqueueAudioTts,
  enqueueVoiceDesign,
  enqueueGeneratedAudio,
  audioSourceTakePath,
  enqueueFolderShotStoryboard,
  enqueueFolderShotVideo,
  folderGuideSpeech,
  guidedTakeSeconds,
  folderStoryboardReferences,
  falSpeechCost,
  type StoryboardReferenceChoice,
} from '../../queue/intake';
import { getQueueWorker, runningQueueWorker } from '../../queue/worker';
import { resolveReferencePrompt } from '../../../prompt/reference-draft';
import {
  findFolderAsset,
  findFolderShot,
  folderCastStills,
  folderConditioning,
  folderProjectRecord,
  buildFolderShotInputs,
  type FolderShot,
} from '../../project-fs/folder-inputs';
import { currentTake, effectiveFavorite, scanProject, SHOT_NOT_FOUND, type ScannedProject } from '../../project-fs/scan';
import { allMedia } from '../../project-fs/model';
import { folderRelativePath, isStoredProjectMediaPath, storedFolderMediaPath } from '../../media/paths';
import { AUDIO_GENERATION, COMFY_SPEECH_ENGINES, speechModelId, YUE2_MUSIC_MODEL, HUNYUAN_FOLEY_MODEL, type SpeechEngine } from '../../providers/fixtures';
import { estimateFalAudioCost } from '../../cost';
import { type CharacterFile, type QwenVoice } from '../../project-fs/format';
import { resolveVoice } from '../../voices/resolve';
import { FOLEY_MODEL_FILE, FOLEY_SYNCHFORMER_FILE, FOLEY_VAE_FILE } from '../../comfy/graphs/hunyuan_foley';
import { VOICE_LANGUAGES, voicePassage, type VoiceLanguage } from '../../voices/stock';
import { characterVoiceId } from '../../queue/speech-voice';
import { registeredRoot } from '../lib/projects';
import { RENDER_PRESETS, STORYBOARD_IMAGE_QUALITY, h3QualityRefusal, isH3VideoQuality, resolveImageDimensions, type ImageQuality } from '../../comfy/dims';
import { mediaViews } from '../../project-fs/adapter';
import { resolveProjectPath } from '../../project-fs/paths';
import { checkBudget, checkStagedBudgets, intakeBatch, type StagedJob } from '../../queue/budget';
import { checkBalances, type ProviderBalance } from '../../providers/balance';
import { notFound, opError, refused } from '../../errors';
import { assertWeightsPresent } from '../../models/required';
import { randomUUID } from 'node:crypto';
import { generationCall } from '../../providers/call';
import { listProviders, type ProviderKind } from '../../providers/connections';

/*
  The paid generation ops (`./index.ts`). Each call first plans every item (queue, skip, wait,
  or refuse), prices the planned items, checks the caller's spend limit, and
  only then enqueues — through intake.ts, into the one queue the worker runs.

  Skips are the default: an item with output or queued work is reported and
  left alone. `rerender: true` is the caller's intent to make another where
  output exists, and `queue_behind: true` to queue another where work is still
  queued: the agent's second, separate call after asking, or a click in the
  app. A retried call never pays twice for work already on its way.
*/

const RERENDER_HINT = 'To render again, call once more with rerender: true when another version is wanted (the user asked, or your review failed this one within the brief and budget).';
const QUEUE_BEHIND_HINT = 'Wait for it with wait_for_jobs. To queue another behind it, call once more with queue_behind: true when another version is wanted.';

export type ItemStatus = 'queued' | 'skipped' | 'waiting' | 'failed';
export interface GenerationItemResult {
  target: string;
  status: ItemStatus;
  reason?: string;
  /** For an agent: what would change the outcome. */
  hint?: string;
  job_ids?: string[];
  prompt?: string;
  estimate_usd?: number | null;
  /** Why estimate_usd is null, when the estimator says. */
  cost_reason?: string;
  notes?: string[];
}
export interface GenerationBatchResult {
  provider: string;
  /** Names every job this call queued, for wait_for_jobs; absent when it queued none. */
  batch_id?: string;
  /** Sum of the queued items' estimates; null when any queued item has no price. */
  estimate_usd: number | null;
  /** What the providers this work runs on say is left, where they say (RunningHub; FAL with an admin key). */
  balances?: ProviderBalance[];
  /** How many items each status holds; failed > 0 alongside queued items is a partial result. */
  queued: number;
  skipped: number;
  waiting: number;
  failed: number;
  items: GenerationItemResult[];
  /** generate_speech: the engine every line of this call speaks with. */
  engine?: SpeechEngine;
}

export interface SpendOptions {
  /** Render this call on this provider in place of the selected one. */
  provider?: ProviderKind;
  max_usd?: number;
  allow_unknown_cost?: boolean;
  rerender?: boolean;
  queue_behind?: boolean;
  seed?: number;
  quality?: 'draft' | 'final';
}

interface FolderContext {
  projectId: string;
  scan: ScannedProject;
  db: Database.Database;
}

/** A registered project's folder, freshly scanned, for read-only tools. */
export async function projectScan(project: string, db: Database.Database = getDb()) {
  return (await folderContext(project, db)).scan;
}

async function folderContext(project: string, db: Database.Database): Promise<FolderContext> {
  const root = await registeredRoot(project, db);
  const scan = await scanProject(root);
  if (!scan.project) throw refused('valryn.json is missing or invalid. Run validate_project.');
  return { projectId: scan.project.id, scan, db };
}

/** Job targets still queued or running for this project, by shot, asset, and slot. */
function pendingWork(ctx: FolderContext): Set<string> {
  const rows = ctx.db.prepare(`SELECT type, params_json FROM jobs
    WHERE project_id = ? AND status IN ('queued', 'running')`).all(ctx.projectId) as Array<{ type: string; params_json: string }>;
  const keys = new Set<string>();
  for (const row of rows) {
    try {
      const folder = JSON.parse(row.params_json)?.folder;
      if (folder?.target_id) keys.add(`${folder.target_id}:${folder.role}`);
    } catch { /* A malformed row is not pending folder work. */ }
  }
  return keys;
}

/**
 * Images a caller sends beside the prompt, as stored paths: each is a
 * project-relative image path, or a stored path this project already owns
 * (the app's attachments). Anything else is refused.
 */
function referencePaths(ctx: FolderContext, references: string[] | undefined): string[] {
  if (!references?.length) return [];
  const images = new Set(allMedia(ctx.scan).filter((media) => media.kind === 'image').map((media) => media.path));
  return references.map((reference) => {
    if (folderRelativePath(reference, ctx.projectId) !== null || isStoredProjectMediaPath(reference, ctx.projectId)) return reference;
    const relative = reference.replace(/^\/+/, '');
    if (!images.has(relative)) throw Object.assign(new Error(`references must be images in this project folder; ${reference} is not one.`), { status: 400 });
    return storedFolderMediaPath(ctx.projectId, relative);
  });
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}

/** Refuse sound effects, before queueing, on a ComfyUI connection measured to lack Foley's weights (the Foley pack). */
async function assertFoleyWeights(db: Database.Database) {
  const routing = resolveOperationRouting('audio_generate', { audioKind: 'sfx' }, db);
  if (routing.model_id !== HUNYUAN_FOLEY_MODEL) return;
  await assertWeightsPresent([{ backendId: routing.connection_id ?? null, provider: routing.provider, files: [FOLEY_MODEL_FILE, FOLEY_VAE_FILE, FOLEY_SYNCHFORMER_FILE] }], db);
}

/**
 * A Modal or RunningHub audio forecast from measured jobs of the model the
 * provider fixes, the same bound the queue's budget check uses; null until one
 * such job has run.
 */
function measuredAudioEstimate(db: Database.Database, provider: MeasuredProvider, kind: 'speech' | 'music' | 'sfx', work: { text?: string; duration_s?: number }, speechEngine?: SpeechEngine): number | null {
  const model_id = kind === 'speech' ? speechModelId(speechEngine)
    : kind === 'music' ? YUE2_MUSIC_MODEL : HUNYUAN_FOLEY_MODEL;
  return estimateFromHistory(db, provider, kind === 'speech' ? 'audio_tts' : 'audio_generate', { ...work, routing: { model_id } }).totalUsd;
}

/** A line's price on FAL: unknown while its voice has not been cloned there yet (falSpeechCost). */
function falLinePrice(projectId: string, text: string, voice: QwenVoice | null | undefined): number | null {
  const resolved = voice ? resolveVoice(projectId, voice) : null;
  // A voice that does not resolve is refused when the line is queued; until then it is priced as a known voice.
  return resolved && typeof resolved !== 'string' ? falSpeechCost(text, resolved).totalUsd : estimateFalTtsCost(text.length).totalUsd;
}


/** Breeze TTS 2 and Drama 3 run on every ComfyUI provider; FAL has neither endpoint, so there they are refused before anything is queued. */
function refuseSpeechEngineOn(provider: string, engine: SpeechEngine | undefined, fromProject = false): void {
  if (engine && engine !== 'qwen' && provider === 'fal') {
    throw refused(fromProject
      ? `This project speaks with ${engine} (${COMFY_SPEECH_ENGINES[engine].name}, speech_engine in valryn.json), which runs on Local, Modal or RunningHub, not on FAL.AI. Select one of them, or name engine for this call.`
      : `engine ${engine} (${COMFY_SPEECH_ENGINES[engine].name}) runs on Local, Modal or RunningHub, not on FAL.AI. Select one of them, or drop engine.`);
  }
}

/** Drama 3 only clones; a voice is designed by Qwen3-TTS or Breeze TTS 2, and Drama 3 then speaks its lines. */
function refuseDesignBy(engine: SpeechEngine | undefined): void {
  if (engine === 'drama') {
    throw refused('engine drama (Drama 3) clones a voice but designs none. Design it with qwen or breeze, then speak its lines with drama.');
  }
}

function priced(provider: string, fal: () => number | null): number | null {
  if (provider === 'local') return 0;
  if (provider === 'fal') return fal();
  return null;
}

function checkSpend(items: GenerationItemResult[], options: SpendOptions): void {
  const queued = items.filter((item) => item.status === 'queued');
  const unknown = queued.filter((item) => item.estimate_usd === null || item.estimate_usd === undefined);
  const knownTotal = round(queued.reduce((sum, item) => sum + (item.estimate_usd ?? 0), 0));
  if (unknown.length && !options.allow_unknown_cost) {
    const reasons = [...new Set(unknown.map((item) => item.cost_reason).filter(Boolean))];
    throw refused(`The cost of ${unknown.map((item) => item.target).join(', ')} is unknown before it runs${reasons.length ? `: ${reasons.join(' ')}` : '.'} Nothing was queued. Ask the user, then pass allow_unknown_cost: true.`);
  }
  if (options.max_usd !== undefined && knownTotal > options.max_usd) {
    throw refused(`Estimated cost $${knownTotal.toFixed(4)} exceeds max_usd $${options.max_usd.toFixed(4)}. Nothing was queued.`);
  }
}

function fail(target: string, error: unknown): GenerationItemResult {
  const waiting = (error as { waiting?: boolean })?.waiting === true || (error as { status?: number })?.status === 409;
  return {
    target,
    status: waiting ? 'waiting' : 'failed',
    reason: redactProviderMessage((error as Error)?.message) || 'Could not queue.',
  };
}

async function run(
  ctx: FolderContext,
  options: SpendOptions,
  plan: GenerationItemResult[],
  enqueue: Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string; notes?: string[] }>>,
): Promise<GenerationBatchResult> {
  const provider = getRememberedProvider(ctx.db).provider;
  checkBudget(ctx.db, ctx.projectId, plan.filter((item) => item.status === 'queued').reduce((sum, item) => sum + (item.estimate_usd ?? 0), 0));
  const staged: StagedJob[] = [];
  await intakeBatch.run(staged, async () => {
    for (const item of plan) {
      const start = enqueue.get(item);
      if (item.status !== 'queued' || !start) continue;
      const before = staged.length;
      try {
        const queued = await start();
        item.job_ids = queued.job_ids;
        const built = staged.slice(before);
        item.estimate_usd = built.some((job) => job.estimate === null) ? null : round(built.reduce((sum, job) => sum + job.estimate!, 0));
        const reason = built.find((job) => job.estimate === null)?.reason;
        if (reason) item.cost_reason = reason;
        if (queued.prompt !== undefined) item.prompt = queued.prompt;
        if (queued.notes?.length) item.notes = queued.notes;
      } catch (error) {
        staged.splice(before);
        Object.assign(item, fail(item.target, error), { estimate_usd: undefined, job_ids: undefined });
      }
    }
  });
  // A connection measured to lack a weight these jobs name refuses the whole call: nothing is queued.
  await assertWeightsPresent(staged.flatMap((job) => job.need ? [job.need] : []), ctx.db);
  // A call that queued nothing because every item was refused is a failure, not a result with failures in it.
  if (plan.length && plan.every((item) => item.status === 'failed')) {
    throw opError(400, plan.length === 1 ? plan[0].reason ?? 'Could not queue.' : `Nothing was queued: all ${plan.length} items failed (data.items says why); the first: ${plan[0].reason}`, { items: plan });
  }
  checkSpend(plan, options);
  // Last, once everything else has passed: work a provider's balance cannot pay for is refused before any of it is queued.
  const balances = await checkBalances(ctx.db, staged);
  // Re-check against what intake actually built, then commit every job or none.
  const committedEstimate = ctx.db.transaction(() => {
    const actual = staged.some((job) => job.estimate === null) ? null : round(staged.reduce((sum, job) => sum + job.estimate!, 0));
    const known = staged.reduce((sum, job) => sum + (job.estimate ?? 0), 0);
    if (options.max_usd !== undefined && known > options.max_usd + 1e-9) throw refused('Actual planned estimate exceeds max_usd. Nothing was queued.');
    checkStagedBudgets(ctx.db, staged);
    for (const job of staged) job.insert();
    return actual;
  })();
  if (plan.some((item) => item.job_ids?.length)) void getQueueWorker().tick().catch((error) => console.error('Queue tick error:', error));
  const count = (status: ItemStatus) => plan.filter((item) => item.status === status).length;
  const batchId = generationCall.getStore()?.batchId;
  return { provider, ...(batchId && staged.length ? { batch_id: batchId } : {}), estimate_usd: committedEstimate, ...(balances.length ? { balances } : {}), queued: count('queued'), skipped: count('skipped'), waiting: count('waiting'), failed: count('failed'), items: plan };
}

// ---------------------------------------------------------------------------

async function generateImagesNow(project: string, input: SpendOptions & {
  targets: string[];
  prompt?: string;
  count?: number;
  /** Project-relative images to draw from, such as a real photograph the agent saved into the project. */
  references?: string[];
  /** Add another angle of an asset that already has stills, from the given prompt. */
  new_view?: boolean;
  /** Framing and tiers for this render only; omitted inherits the project's or the quality preset's. */
  aspect_ratio?: string;
  image_quality?: string;
  fal_quality?: 'low' | 'medium' | 'high';
  fal_resolution?: string;
  label?: string;
  /** A still workflow plugin id: render with it instead of the built-in model. */
  workflow?: string;
  /** Qwen Image 2.1 Turbo, not on FAL. */
  turbo?: boolean;
  /** Krea 2 Turbo in place of the provider's own model, not on FAL and without references. */
  model?: StillsModel;
}, db: Database.Database = getDb()): Promise<GenerationBatchResult> {
  refuseTurbo(input.turbo, getRememberedProvider(db).provider, input.workflow);
  refuseStillsModel(input.model, getRememberedProvider(db).provider, { ...input, referenceCount: input.references?.length });
  const ctx = await folderContext(project, db);
  const record = folderProjectRecord(ctx.scan);
  const referenceImages = referencePaths(ctx, input.references);
  const preset = input.quality ? RENDER_PRESETS[input.quality] : null;
  if (preset) record.image_quality = preset.image_quality;
  if (input.image_quality) record.image_quality = input.image_quality as ImageQuality;
  const viewRatio = input.aspect_ratio ?? record.aspect_ratio;
  const falQuality = input.fal_quality ?? preset?.fal_image_quality ?? 'low';
  const falResolution = input.fal_resolution ?? resolveFalImageResolution(record.image_quality);
  const provider = getRememberedProvider(db).provider;
  const pending = pendingWork(ctx);
  const count = Math.max(1, Math.min(4, Math.trunc(input.count ?? 1)));
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string }>>();

  for (const target of input.targets) {
    if (target === 'unassigned') {
      if (!input.prompt?.trim()) { plan.push({ target, status: 'failed', reason: 'An unassigned still needs a prompt.' }); continue; }
      const prompt = input.prompt;
      const item: GenerationItemResult = {
        target, status: 'queued', prompt,
        estimate_usd: priced(provider, () => { const one = estimateFalImageCost({ resolution: falResolution, quality: falQuality, aspectRatio: viewRatio, referenceCount: referenceImages.length }).totalUsd; return one === null ? null : one * count; }),
      };
      plan.push(item);
      enqueue.set(item, async () => ({ job_ids: enqueueAssetImage({
        projectId: ctx.projectId, prompt, aspectRatio: viewRatio, imageQuality: record.image_quality, resolution: input.fal_resolution, label: input.label ?? null,
        falQuality, seed: input.seed, renderPreset: input.quality, count, role: 'view', notify: false, db, referenceImages, workflow: input.workflow, turbo: input.turbo, model: input.model,
        folder: { target_id: null, target_kind: null, subfolder: 'images', role: 'view' },
      }).jobIds }));
      continue;
    }
    const asset = findFolderAsset(ctx.scan, target);
    if (!asset) { plan.push({ target, status: 'failed', reason: 'No character, location, or object with that name, id, or folder.' }); continue; }
    const data = asset.entity.data as CharacterFile;
    // A new view is another angle with its own prompt, added beside the asset's stills; it re-renders nothing.
    const role = input.new_view || asset.kind !== 'character' ? 'view' : 'sheet';
    if (input.new_view && !input.prompt?.trim()) { plan.push({ target, status: 'failed', reason: 'A new view needs a prompt describing the angle.' }); continue; }
    if (!input.queue_behind && pending.has(`${data.id}:${role}`)) { plan.push({ target, status: 'skipped', reason: 'A still for this asset is already queued.', hint: QUEUE_BEHIND_HINT }); continue; }
    if (!input.rerender && !input.new_view && asset.entity.media.some((item) => item.kind === 'image')) {
      plan.push({ target, status: 'skipped', reason: 'This asset already has stills.', hint: RERENDER_HINT });
      continue;
    }
    if (data.is_voice_only) { plan.push({ target, status: 'skipped', reason: 'Voice-only character; nothing to draw.' }); continue; }
    const prompt = input.prompt ?? resolveReferencePrompt({
      asset: { kind: asset.kind, name: data.name, description: data.description ?? undefined, appearance_notes: data.appearance_notes ?? undefined } as any,
      style: record.style_preset,
      referenceCount: referenceImages.length,
    }, data.reference_prompt ?? null, data.reference_prompt ? 'authored' : null);
    // A character sheet is always horizontal.
    const aspectRatio = role === 'sheet' ? '16:9' : viewRatio;
    const item: GenerationItemResult = {
      target, status: 'queued', prompt,
      estimate_usd: priced(provider, () => { const one = estimateFalImageCost({ resolution: falResolution, quality: falQuality, aspectRatio, referenceCount: referenceImages.length }).totalUsd; return one === null ? null : one * count; }),
    };
    plan.push(item);
    enqueue.set(item, async () => ({ job_ids: enqueueAssetImage({
      projectId: ctx.projectId, prompt, aspectRatio, imageQuality: record.image_quality, resolution: input.fal_resolution, label: input.label ?? null,
      falQuality, seed: input.seed, renderPreset: input.quality, count, role: 'view', notify: false, db, referenceImages, workflow: input.workflow, turbo: input.turbo, model: input.model,
      folder: { target_id: data.id, target_kind: asset.kind, subfolder: 'images', role },
    }).jobIds }));
  }
  return run(ctx, input, plan, enqueue);
}

async function generateStoryboardsNow(project: string, input: SpendOptions & {
  shots: string[];
  slot: 'opening' | 'closing';
  prompt?: string;
  /** A prompt per shot, keyed by the shot as `shots` names it, in place of one `prompt` for all. */
  prompts?: Record<string, string>;
  count?: number;
  references?: string[];
  extra_reference?: string;
  from?: string;
  /** STORYBOARD_IMAGE_QUALITY unless asked; never the project's image_quality. */
  resolution?: ImageQuality;
  /** A still workflow plugin id: render with it instead of the built-in model. */
  workflow?: string;
  /** Qwen Image 2.1 Turbo, not on FAL. */
  turbo?: boolean;
  /** Krea 2 Turbo in place of the provider's own model, not on FAL and without references. */
  model?: StillsModel;
}, db: Database.Database = getDb()): Promise<GenerationBatchResult> {
  refuseTurbo(input.turbo, getRememberedProvider(db).provider, input.workflow);
  refuseStillsModel(input.model, getRememberedProvider(db).provider, input);
  if (input.prompts && input.prompt !== undefined) throw refused('Pass prompt for every shot, or prompts for each, not both.');
  const unnamed = Object.keys(input.prompts ?? {}).filter((key) => !input.shots.includes(key));
  if (unnamed.length) throw refused(`prompts names ${unnamed.join(', ')}, which shots does not list. Nothing was queued.`);
  const ctx = await folderContext(project, db);
  const record = folderProjectRecord(ctx.scan);
  const provider = getRememberedProvider(db).provider;
  const pending = pendingWork(ctx);
  const slot = input.slot === 'opening' ? 'start' : 'end';
  const count = Math.max(1, Math.min(4, Math.trunc(input.count ?? 1)));
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string }>>();

  // Every chosen still is an image inside this project, named by media id, by an asset's
  // name (its favorite still, as in conditioning), or by a path relative to the project
  // folder or, failing that, to the shot folder.
  const media = mediaViews(ctx.scan);
  const exists = (relative: string) => /\.(png|jpe?g|webp)$/i.test(relative) &&
    resolveProjectPath(ctx.scan.root, relative).then(() => true, () => false);
  const imagePath = async (key: string, shotPath: string) => {
    const asset = [...ctx.scan.characters, ...ctx.scan.locations, ...ctx.scan.objects].find((entry) => entry.data.name === key);
    if (asset) {
      const favorite = effectiveFavorite(asset);
      if (favorite?.kind === 'image') return favorite.path;
      throw refused(`${key} has no favorite still to use as a reference.`);
    }
    const byId = media.find((entry) => entry.id === key && entry.kind === 'image')?.path;
    for (const relative of byId ? [byId] : [key, posix.join(shotPath, key)]) if (await exists(relative)) return relative;
    throw refused(/\.(png|jpe?g|webp)$/i.test(key)
      ? `Reference image ${key} not found in this project.`
      : `Reference ${key} is not an image file in this project: name one still (a .png, .jpg or .webp path, such as storyboards/opening-01.png), an asset's name, or a media id. A folder is not a reference.`);
  };
  const choiceFor = async (shotPath: string): Promise<StoryboardReferenceChoice> => ({
    references: input.references ? await Promise.all(input.references.map((key) => imagePath(key, shotPath))) : undefined,
    extra: input.extra_reference ? [await imagePath(input.extra_reference, shotPath)] : undefined,
    from: input.from === undefined || input.from === 'start' || input.from === 'none' ? input.from : { path: await imagePath(input.from, shotPath) },
  });
  const limit = provider === 'fal' ? FAL_SUNBURST_IMAGE_EDIT_FIXTURE.supportedParams.maxInputReferences!
    : QWEN_IMAGE_MAX_REFERENCE_IMAGES;

  for (const target of input.shots) {
    const found = findFolderShot(ctx.scan, target);
    if (!found) { plan.push({ target, status: 'failed', reason: SHOT_NOT_FOUND }); continue; }
    if (!input.queue_behind && pending.has(`${found.shot.data.id}:${input.slot}`)) { plan.push({ target, status: 'skipped', reason: `An ${input.slot} storyboard is already queued.`, hint: QUEUE_BEHIND_HINT }); continue; }
    const existing = found.shot.media.some((item) => item.kind === 'image' && item.sidecar?.role === input.slot);
    if (existing && !input.rerender) {
      plan.push({ target, status: 'skipped', reason: `This shot already has an ${input.slot} storyboard.`, hint: RERENDER_HINT });
      continue;
    }
    let refCount: number;
    const choice = await choiceFor(found.shot.path);
    try { refCount = folderStoryboardReferences(ctx.scan, found, slot, choice).referenceImages.length; }
    catch (error) { plan.push(fail(target, error)); continue; }
    if (refCount && input.model) {
      plan.push({ target, status: 'failed', reason: 'Krea 2 Turbo takes no reference images and this frame is drawn from some. Pass references: [] (closing: from: "none") to draw it from text alone, or drop model.' });
      continue;
    }
    if (refCount > limit) throw refused(`Too many still references (${refCount}); maximum ${limit}. Nothing was queued.`);
    const item: GenerationItemResult = {
      target, status: 'queued',
      estimate_usd: priced(provider, () => { const one = estimateFalImageCost({ resolution: resolveFalImageResolution(input.resolution ?? STORYBOARD_IMAGE_QUALITY), quality: 'medium', aspectRatio: record.aspect_ratio, referenceCount: refCount }).totalUsd; return one === null ? null : one * count; }),
    };
    plan.push(item);
    enqueue.set(item, async () => {
      const queued = enqueueFolderShotStoryboard({ scan: ctx.scan, shotId: found.shot.data.id, slot, promptOverride: input.prompts?.[target] ?? input.prompt, seed: input.seed, choice, count, resolution: input.resolution, workflow: input.workflow, turbo: input.turbo, model: input.model, notify: false, db });
      return { job_ids: queued.jobIds, prompt: queued.prompt };
    });
  }
  return run(ctx, input, plan, enqueue);
}

/**
 * New voices from description, sex, age, and language, into the project's
 * voices/. Each reads `text`, else its language's fixed passage; `count`
 * candidates differ only by seed, so they can be compared by ear.
 */
async function generateVoiceNow(project: string, input: SpendOptions & {
  description: string;
  language: VoiceLanguage;
  text?: string;
  count?: number;
  name?: string;
  sex?: 'male' | 'female' | string;
  age?: string;
  engine?: SpeechEngine;
}, db: Database.Database = getDb()): Promise<GenerationBatchResult> {
  const ctx = await folderContext(project, db);
  const provider = getRememberedProvider(db).provider;
  refuseDesignBy(input.engine);
  refuseSpeechEngineOn(provider, input.engine);
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string }>>();
  const description = input.description.trim();
  const target = 'voices';
  const count = input.count ?? 1;
  if (!description) plan.push({ target, status: 'failed', reason: 'Describe the voice.' });
  else if (!VOICE_LANGUAGES.includes(input.language)) plan.push({ target, status: 'failed', reason: 'A voice speaks English or Chinese.' });
  else if (input.text !== undefined && !input.text.trim()) plan.push({ target, status: 'failed', reason: 'The sample text is empty.' });
  else if (!Number.isInteger(count) || count < 1 || count > 4) plan.push({ target, status: 'failed', reason: 'Ask for 1 to 4 voices.' });
  else {
    const text = input.text?.trim() || voicePassage(input.language);
    const each = measuredOn(provider) ? measuredAudioEstimate(db, provider, 'speech', { text }, input.engine) : priced(provider, () => estimateFalTtsCost(text.length).totalUsd);
    const item: GenerationItemResult = { target, status: 'queued', prompt: description,
      estimate_usd: each === null ? null : each * count };
    plan.push(item);
    enqueue.set(item, async () => ({
      job_ids: Array.from({ length: count }, () => enqueueVoiceDesign({
        projectId: ctx.projectId,
        description,
        language: input.language,
        text: input.text,
        name: input.name,
        sex: input.sex,
        age: input.age,
        engine: input.engine,
        notify: false,
        db,
      }).jobId),
    }));
  }
  return run(ctx, input, plan, enqueue);
}

async function generateSpeechNow(project: string, input: SpendOptions & {
  shots?: string[];
  text?: string;
  character?: string;
  language?: string;
  cut?: boolean;
  /** With text: land the clip in this shot's audio/. */
  shot?: string;
  engine?: SpeechEngine;
}, db: Database.Database = getDb()): Promise<GenerationBatchResult> {
  const ctx = await folderContext(project, db);
  const provider = getRememberedProvider(db).provider;
  // A call that names no engine speaks with the project's own (valryn.json speech_engine), never a silent default.
  const engine = input.engine ?? ctx.scan.project?.speech_engine;
  refuseSpeechEngineOn(provider, engine, !input.engine);
  const pending = pendingWork(ctx);
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string }>>();
  const speechPrice = (text: string, voice: QwenVoice | null | undefined) => measuredOn(provider) ? measuredAudioEstimate(db, provider, 'speech', { text }, engine)
    : priced(provider, () => falLinePrice(ctx.projectId, text, voice));

  if (input.text !== undefined) {
    const text = input.text.trim();
    const found = input.character ? findFolderAsset(ctx.scan, input.character) : null;
    const character = found?.kind === 'character' ? found.entity.data as CharacterFile : null;
    const shot = input.shot ? findFolderShot(ctx.scan, input.shot) : null;
    const target = input.cut ? 'cut' : shot ? shot.shot.data.id : character ? character.name : 'unassigned';
    const reason = !text ? 'Speech text is empty.'
      : input.cut && input.shot ? 'Choose one destination: shot or cut.'
      : input.shot && !shot ? SHOT_NOT_FOUND
      : input.character && !character ? `${input.character} is not a character in this project.`
        : character && !character.qwen_voice ? `${character.name} has no qwen_voice in character.json. Choose a stock voice from list_voices, or design one with generate_voice.`
          : !character && !ctx.scan.project?.narrator ? 'The project has no narrator in valryn.json. Name a character, or set narrator to a voice from list_voices.' : null;
    if (reason) {
      plan.push({ target, status: 'failed', reason });
    } else {
      const item: GenerationItemResult = { target, status: 'queued', prompt: text, estimate_usd: speechPrice(text, character ? character.qwen_voice : ctx.scan.project?.narrator) };
      plan.push(item);
      enqueue.set(item, async () => ({ job_ids: [enqueueAudioTts({
        projectId: ctx.projectId, text, notify: false, db, languageCode: input.language, engine,
        ...(character ? { assetId: character.id } : {}),
        ...(shot ? { shotId: shot.shot.data.id } : {}),
        // Narration for the cut lands in cut/audio/; a line for a shot in its audio/; a character's line in their own audio/; the narrator's is unassigned.
        folder: input.cut ? { target_id: null, target_kind: null, subfolder: 'cut', role: 'speech' }
          : shot ? { target_id: shot.shot.data.id, target_kind: 'shot', subfolder: 'audio', role: 'speech' }
          : character ? { target_id: character.id, target_kind: 'character', subfolder: 'audio', role: 'speech' }
          : { target_id: null, target_kind: null, subfolder: 'audio', role: 'speech' },
      }).jobId] }));
    }
  }

  for (const target of input.shots ?? []) {
    const found = findFolderShot(ctx.scan, target);
    if (!found) { plan.push({ target, status: 'failed', reason: SHOT_NOT_FOUND }); continue; }
    const dialogue = found.shot.data.dialogue ?? [];
    if (dialogue.length !== 1) {
      plan.push({ target, status: 'failed', reason: dialogue.length ? 'The shot has more than one line; voice lines one at a time with text and a voice.' : 'The shot has no dialogue.' });
      continue;
    }
    const line = dialogue[0];
    const speaker = findFolderAsset(ctx.scan, line.speaker);
    const character = speaker?.kind === 'character' ? (speaker.entity.data as CharacterFile) : undefined;
    const voiceId = characterVoiceId(character);
    if (!character || !voiceId) {
      plan.push({ target, status: 'failed', reason: `${line.speaker} has no qwen_voice in character.json. Choose a stock voice from list_voices, or design one with generate_voice.` });
      continue;
    }

    if (!input.queue_behind && pending.has(`${found.shot.data.id}:speech`)) { plan.push({ target, status: 'skipped', reason: 'Speech for this shot is already queued.', hint: QUEUE_BEHIND_HINT }); continue; }
    const same = found.shot.media.some((item) => {
      const settings = item.sidecar?.settings as { voice_id?: string } | undefined;
      return item.kind === 'audio' && item.sidecar?.prompt === line.text && settings?.voice_id === voiceId;
    });
    if (same && !input.rerender) {
      plan.push({ target, status: 'skipped', reason: 'Speech for this line and voice already exists.', hint: RERENDER_HINT });
      continue;
    }
    const item: GenerationItemResult = { target, status: 'queued', prompt: line.text, estimate_usd: speechPrice(line.text, character.qwen_voice) };
    plan.push(item);
    enqueue.set(item, async () => ({ job_ids: [enqueueAudioTts({
      projectId: ctx.projectId, assetId: character.id, text: line.text, notify: false, db, languageCode: line.language, engine,
      folder: { target_id: found.shot.data.id, target_kind: 'shot', subfolder: 'audio', role: 'speech' },
    }).jobId] }));
  }
  return { ...await run(ctx, input, plan, enqueue), engine: engine ?? 'qwen' };
}

async function generateAudioNow(project: string, kind: 'music' | 'sfx', input: SpendOptions & {
  prompt: string; duration_s?: number; seed?: number; lyrics?: string; instrumental?: boolean;
  shot_id?: string; scene_id?: string; source_take_id?: string; cut?: boolean;
}, db: Database.Database = getDb()): Promise<GenerationBatchResult> {
  const ctx = await folderContext(project, db);
  const provider = getRememberedProvider(db).provider;
  refuseOnRunningHub(provider);
  if (kind === 'sfx') await assertFoleyWeights(db);
  if (input.shot_id && !findFolderShot(ctx.scan, input.shot_id)) throw notFound('Shot not found in this project.');
  if (input.scene_id && !ctx.scan.scenes.some((scene) => scene.data.id === input.scene_id)) throw notFound('Scene not found in this project.');
  if (input.cut && (input.shot_id || input.scene_id)) throw refused('Choose one destination: shot_id, scene_id or cut.');
  const target = input.shot_id ?? input.scene_id ?? (input.cut ? 'cut' : 'unassigned');
  let sourcePath: string | null = null;
  if (input.source_take_id) {
    sourcePath = await audioSourceTakePath(ctx.projectId, input.source_take_id, db);
  }
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[] }>>();
  const duration = input.duration_s ?? (input.source_take_id ? undefined : AUDIO_GENERATION[kind].defaultDuration);
  const instrumental = input.instrumental ?? !input.lyrics?.trim();
  const structure = (lyrics: string | undefined) => lyrics ?? '';
  // Music from a model the provider no longer fixes (MiniMax Music 3 on Local or FAL) is not the same work.
  const musicModel = provider === 'fal' ? FAL_ENDPOINTS.audioMusic : YUE2_MUSIC_MODEL;
  // Different providers fix different models, so their audio is never the same work.
  const matches = (params: any) => params.audio_kind === kind && params.prompt === input.prompt &&
    (params.routing?.provider ?? params.provider) === provider &&
    (kind !== 'music' || (params.routing?.model_id ?? params.model_id ?? params.model) === musicModel) &&
    // On a ComfyUI provider, sound effects from another model (MMAudio, before Foley replaced it) are not the same work.
    (kind !== 'sfx' || provider === 'fal' || (params.routing?.model_id ?? params.model_id ?? params.model) === HUNYUAN_FOLEY_MODEL) &&
    (params.source_video_path ?? null) === sourcePath &&
    (params.shot_id ?? null) === (input.shot_id ?? null) && (params.scene_id ?? null) === (input.scene_id ?? null) &&
    (params.folder ? params.folder.subfolder === 'cut' : false) === Boolean(input.cut) &&
    (duration === undefined || params.duration_s === duration) &&
    (kind !== 'music' || (instrumental
      ? params.instrumental === true && structure(params.lyrics) === structure(input.lyrics?.trim())
      : params.instrumental === false && (params.lyrics ?? '') === (input.lyrics ?? ''))) &&
    (input.seed === undefined || params.seed === input.seed);
  const pending = db.prepare(`SELECT params_json FROM jobs WHERE project_id = ? AND type = 'audio_generate' AND status IN ('queued','running')`).all(ctx.projectId) as Array<{ params_json: string }>;
  if (!input.queue_behind && pending.some((row) => matches(JSON.parse(row.params_json)))) {
    plan.push({ target, status: 'skipped', reason: 'Matching audio is already queued.', hint: QUEUE_BEHIND_HINT });
  } else {
    const scopePrefix = input.shot_id ? findFolderShot(ctx.scan, input.shot_id)!.shot.path + '/audio/'
      : input.scene_id ? ctx.scan.scenes.find((scene) => scene.data.id === input.scene_id)!.path + '/audio/'
        : input.cut ? 'cut/audio/' : 'unassigned/audio/';
    const exists = allMedia(ctx.scan).some((media) => media.path.startsWith(scopePrefix) && media.sidecar?.role === kind &&
      matches({ ...media.sidecar.settings, duration_s: media.sidecar.settings?.requested_duration_s ?? media.sidecar.settings?.duration_s,
        prompt: media.sidecar.prompt, audio_kind: kind, seed: media.sidecar.seed, shot_id: input.shot_id, scene_id: input.scene_id,
        folder: input.cut ? { subfolder: 'cut' } : undefined,
        provider: media.sidecar.provider, model: media.sidecar.model }));
    if (exists && !input.rerender) plan.push({ target, status: 'skipped', reason: 'Matching audio already exists.', hint: RERENDER_HINT });
    else {
      const item: GenerationItemResult = {
        target,
        status: 'queued',
        prompt: input.prompt,
        estimate_usd: provider === 'modal' ? (duration === undefined ? null : measuredAudioEstimate(db, 'modal', kind, { duration_s: duration }))
          : priced(provider, () => duration === undefined ? null : estimateFalAudioCost(kind, duration, sourcePath !== null).totalUsd),
      };
      plan.push(item);
      enqueue.set(item, async () => ({ job_ids: [(await enqueueGeneratedAudio({ projectId: ctx.projectId, kind, prompt: input.prompt,
        durationS: input.duration_s, seed: input.seed, lyrics: input.lyrics, instrumental: input.instrumental,
        shotId: input.shot_id, sceneId: input.scene_id, cut: input.cut, sourceTakeId: input.source_take_id, notify: false, db })).jobId] }));
    }
  }
  return run(ctx, input, plan, enqueue);
}

function videoEstimate(provider: string, ctx: FolderContext, found: FolderShot, count: number, turbo?: boolean): number | null {
  const record = folderProjectRecord(ctx.scan);
  const conditioning = folderConditioning(ctx.scan, found);
  // H3 refuses a tier above its native canvas, so it has no price.
  if (!isH3VideoQuality(record.video_quality, provider)) return null;
  if (measuredOn(provider)) {
    // A take its speech guides is priced as intake reserves it: lengthened to the speech, and one take.
    const guide = folderGuideSpeech(ctx.scan, found, ctx.db, { provider });
    if (guide?.duration_s) count = 1;
    const duration_s = guide?.duration_s ? guidedTakeSeconds(found.shot.data.duration_s, guide.duration_s) : undefined;
    const { inputs } = buildFolderShotInputs(ctx.scan, found, duration_s ? { duration_s } : {}, ctx.db);
    const routing = resolveGenerationRouting({ kind: 'video', provider, turbo }, ctx.db);
    const one = estimateFromHistory(ctx.db, provider, 'video_generate', { routing,
      width: inputs.dims.width, height: inputs.dims.height, duration_s: inputs.duration.actual,
      reference_images: inputs.references.filter((reference) => reference.kind === 'image'),
    }).totalUsd;
    return one === null ? null : round(one * count);
  }
  const modelId = conditioning.mode === 'Ref2VA' ? FAL_ENDPOINTS.videoReference
    : conditioning.mode === 'T2VA' ? FAL_ENDPOINTS.videoText : FAL_ENDPOINTS.videoFrames;
  return priced(provider, () => {
    const one = estimateFalVideoCost({
      modelId, durationS: found.shot.data.duration_s,
      resolution: resolveFalVideoResolution(record.video_quality),
      referenceCount: conditioning.assets.length + conditioning.files.filter((file) => file.kind === 'image').length,
    }).totalUsd;
    return one === null ? null : round(one * count);
  });
}

/** A workflow plugin's price for one shot: its own FAL rate, $0 on Local, measured history on Modal or RunningHub. */
function workflowEstimate(plugin: WorkflowPlugin, provider: string, ctx: FolderContext, found: FolderShot, count: number): number | null {
  if (plugin.runtime.type === 'comfyui') {
    if (provider === 'local') return 0;
    if (!measuredOn(provider)) return null;
    // Priced on the same work intake reserves: dimensions, length and image references.
    const { inputs } = buildFolderShotInputs(ctx.scan, found, {}, ctx.db);
    const one = estimateFromHistory(ctx.db, provider, 'video_generate', { routing: { model_id: `workflow:${plugin.id}` },
      width: inputs.dims.width, height: inputs.dims.height, duration_s: Math.round(inputs.duration.requested),
      reference_images: plugin.runtime.references ? inputs.references.filter((reference) => reference.kind === 'image') : [],
    }).totalUsd;
    return one === null ? null : round(one * count);
  }
  const quality = folderProjectRecord(ctx.scan).video_quality;
  const resolution = plugin.runtime.resolutions[quality as keyof typeof plugin.runtime.resolutions];
  if (!resolution) return null;
  const one = estimateFalWorkflowCost(plugin.runtime.pricing, resolution, Math.round(found.shot.data.duration_s)).totalUsd;
  return one === null ? null : round(one * count);
}

async function generateVideosNow(project: string, input: SpendOptions & {
  shots: string[];
  prompt?: string;
  workflow?: string;
  /** MiniMax H3 with the Turbo LoRAs, not on FAL. */
  turbo?: boolean;
  count?: number;
  /** Framing and tier for this render only; omitted inherits the project's or the quality preset's. */
  aspect_ratio?: string;
  video_quality?: string;
  /** Stills sent beside the shot's conditioning. */
  references?: string[];
  /** The speech to render against: omitted, the shot's current speech; null, none; an id, that clip. */
  guide_speech?: string | null;
}, db: Database.Database = getDb()): Promise<GenerationBatchResult> {
  const ctx = await folderContext(project, db);
  const provider = getRememberedProvider(db).provider;
  const plugin = input.workflow ? getWorkflowPlugin(input.workflow) : null;
  if (input.workflow && !plugin) throw Object.assign(new Error(`No valid workflow plugin '${input.workflow}'; get_studio_status lists them.`), { status: 404 });
  if (plugin && !workflowRunsOn(plugin, provider)) {
    throw Object.assign(new Error(`${plugin.name} runs on ${plugin.runtime.type === 'fal' ? 'FAL' : 'Local, Modal or RunningHub'}, not ${provider}.`), { status: 409 });
  }
  refuseTurbo(input.turbo, provider, plugin?.id);
  const preset = input.quality ? RENDER_PRESETS[input.quality] : null;
  const videoQuality = input.video_quality ?? preset?.video_quality;
  if (ctx.scan.project && (videoQuality || input.aspect_ratio)) {
    ctx.scan.project = { ...ctx.scan.project, ...(videoQuality ? { video_quality: videoQuality } : {}), ...(input.aspect_ratio ? { aspect_ratio: input.aspect_ratio } : {}) } as typeof ctx.scan.project;
  }
  const quality = folderProjectRecord(ctx.scan).video_quality;
  const extraMediaReferences = referencePaths(ctx, input.references).map((file_path) => ({ file_path, kind: 'image' as const }));
  const pending = pendingWork(ctx);
  const count = Math.max(1, Math.min(4, Math.trunc(input.count ?? 1)));
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string; notes?: string[] }>>();

  for (const target of input.shots) {
    const found = findFolderShot(ctx.scan, target);
    if (!found) { plan.push({ target, status: 'failed', reason: SHOT_NOT_FOUND }); continue; }
    if (!input.queue_behind && pending.has(`${found.shot.data.id}:take`)) { plan.push({ target, status: 'skipped', reason: 'A take for this shot is already queued.', hint: QUEUE_BEHIND_HINT }); continue; }
    if (currentTake(found.shot) && !input.rerender) {
      plan.push({ target, status: 'skipped', reason: 'This shot already has a take.', hint: RERENDER_HINT });
      continue;
    }
    if (!plugin && !isH3VideoQuality(quality, provider)) { plan.push({ target, status: 'failed', reason: h3QualityRefusal(quality, provider) }); continue; }
    const waiting = folderConditioning(ctx.scan, found).waiting;
    if (waiting) { plan.push({ target, status: 'waiting', reason: waiting }); continue; }
    const item: GenerationItemResult = { target, status: 'queued',
      estimate_usd: plugin ? workflowEstimate(plugin, provider, ctx, found, count) : videoEstimate(provider, ctx, found, count, input.turbo) };
    plan.push(item);
    enqueue.set(item, async () => {
      const queued = await enqueueFolderShotVideo({
        scan: ctx.scan, shotId: found.shot.data.id, promptOverride: input.prompt, seed: input.seed, renderPreset: input.quality, count,
        workflow: plugin?.id, turbo: input.turbo, aspectRatio: input.aspect_ratio, videoQuality, extraMediaReferences, guideSpeech: input.guide_speech,
        notify: false, db,
      });
      return { job_ids: queued.jobIds, prompt: queued.inputs.promptText, notes: queued.notes };
    });
  }
  return run(ctx, input, plan, enqueue);
}

// ---------------------------------------------------------------------------
// Jobs: read and cancel from SQLite only. Nothing here calls a provider.

/*
  A wait sends no response headers until it returns, and common HTTP clients
  (Node's fetch among them) give up after 300 seconds without them, so the cap
  stays well under that.
*/
export const WAIT_MAX_SECONDS = 240;

// The columns jobView reads; params_json carries whole graphs and is never needed here.
const JOB_COLUMNS = `id, type, status, progress, error, output_path, created_at, started_at, finished_at,
  cost_usd, cost_basis, cost_reason, gpu_attempts_json, result_json, progress_at, json_extract(params_json, '$.routing.provider') AS provider,
  json_extract(params_json, '$.requested_duration_s') AS requested_duration_s, json_extract(params_json, '$.batch_id') AS batch_id,
  COALESCE(json_extract(params_json, '$.shot_id'), json_extract(params_json, '$.folder.target_id'), json_extract(params_json, '$.scene_id')) AS target_id,
  json_extract(params_json, '$.source') AS source`;

interface JobRow {
  id: string; type: string; status: string; progress: number | null; error: string | null;
  output_path: string | null; created_at: string; started_at: string | null; finished_at: string | null;
  cost_usd: number | null; cost_basis: string | null; cost_reason: string | null; gpu_attempts_json: string | null;
  result_json: string | null; provider: string | null; requested_duration_s: number | null; batch_id: string | null;
  progress_at: string | null; target_id: string | null; source: string | null;
}

const TERMINAL = new Set(['done', 'failed', 'canceled']);

/** Why a job has no recorded cost, when the row itself does not say. Never a guess at the amount. */
function missingCostReason(row: JobRow): string {
  if (!TERMINAL.has(row.status)) return 'Cost is recorded when the job finishes.';
  if (row.status === 'canceled' && !row.started_at) return 'Canceled before it ran; nothing was billed.';
  if (row.provider === 'modal') return 'This job finished before per-job Modal timing was recorded, so its GPU cost is unknown.';
  if (row.provider === 'fal') return 'No FAL charge was recorded for this job.';
  if (row.provider === 'runninghub') return 'RunningHub reported no credits for this job.';
  return 'No cost was recorded for this job.';
}

/** A running job whose progress has not moved for this long is reported stalled, and its ETA as unknown. */
export const STALL_SECONDS = 600;

function jobView(row: JobRow) {
  const elapsed = row.started_at ? Math.max(0, (Date.now() - Date.parse(row.started_at)) / 1000) : null;
  const moved = row.progress_at ?? row.started_at;
  const still = row.status === 'running' && moved ? Math.max(0, (Date.now() - Date.parse(moved)) / 1000) : null;
  const stalled = still !== null && still >= STALL_SECONDS;
  const eta = !stalled && row.status === 'running' && elapsed !== null && (row.progress ?? 0) > 0 && (row.progress ?? 0) < 1
    ? elapsed * (1 - row.progress!) / row.progress! : null;
  return {
    id: row.id, type: row.type, status: row.status,
    ...(row.provider ? { provider: row.provider } : {}), ...(row.batch_id ? { batch_id: row.batch_id } : {}),
    progress: row.status === 'running' ? row.progress ?? 0 : undefined,
    ...(stalled ? { stalled: true, stalled_for_seconds: Math.round(still!),
      stall_note: `Progress has not moved for ${Math.round(still! / 60)} min. It may still finish; cancel_jobs stops it, and nothing is retried on its own.` } : {}),
    output_path: row.output_path, error: row.error ? redactProviderMessage(row.error) : null,
    created_at: row.created_at, started_at: row.started_at, finished_at: row.finished_at,
    // Measured from the queue's own start and finish stamps: how long it ran, or has run so far.
    run_seconds: row.started_at ? Math.round(((row.finished_at ? Date.parse(row.finished_at) : Date.now()) - Date.parse(row.started_at)) / 1000) : null,
    cost_usd: row.cost_usd, cost_basis: row.cost_basis,
    cost_reason: row.cost_reason ?? (row.cost_usd === null ? missingCostReason(row) : null),
    // An attempt's own `complete` is renamed so it is never read as the wait's top-level `complete`.
    gpu_attempts: (row.gpu_attempts_json ? JSON.parse(row.gpu_attempts_json) as Array<Record<string, unknown>> : [])
      .map(({ complete, ...attempt }) => complete === undefined ? attempt : { ...attempt, gpu_attempt_complete: complete }),
    eta_seconds: eta === null || !Number.isFinite(eta) ? null : Math.round(eta), eta_basis: eta === null ? null : 'estimated',
    ...(row.result_json ? { result: JSON.parse(row.result_json) as Record<string, unknown> } : {}),
    ...(row.requested_duration_s != null ? { requested_duration_s: row.requested_duration_s } : {}),
  };
}

/** An output shorter than this share of the length asked for is reported as short. */
const SHORT_OUTPUT_SHARE = 0.5;

/**
 * What a finished job left behind, read from the folder once it has landed:
 * the output's measured length (a model may return less than was asked for,
 * e.g. the music models treat duration_s as a maximum), and for a take, which
 * take is now its shot's current one (pinned, else newest).
 */
/**
 * What a job works on, so a wait's results can be matched to shots without
 * relying on queue order: the shot, scene or asset it writes into, by id and
 * folder, or the file it reads (an upscale's take, a composition).
 */
function jobTarget(scan: ScannedProject, row: JobRow): { target?: { id: string | null; path: string | null } } {
  if (row.target_id) {
    const owner = [...scan.characters, ...scan.locations, ...scan.objects, ...scan.scenes, ...scan.scenes.flatMap((scene) => scene.shots)]
      .find((entry) => entry.data.id === row.target_id);
    return { target: { id: row.target_id, path: owner?.path ?? null } };
  }
  return typeof row.source === 'string' ? { target: { id: null, path: row.source } } : {};
}

async function withLandedOutput(ctx: FolderContext, jobs: ReturnType<typeof jobView>[]) {
  if (!jobs.some((job) => job.status === 'done' && job.output_path)) return jobs;
  const scan = await scanProject(ctx.scan.root);
  const media = new Map([...allMedia(scan), ...scan.exports].map((item) => [item.path, item]));
  return jobs.map((job) => {
    if (job.status !== 'done' || !job.output_path) return job;
    const duration = media.get(job.output_path)?.sidecar?.duration_s;
    const shot = job.type === 'video_generate'
      ? scan.scenes.flatMap((scene) => scene.shots).find((entry) => job.output_path!.startsWith(`${entry.path}/takes/`)) : undefined;
    const current = shot ? currentTake(shot)?.path ?? null : undefined;
    const measured = typeof duration === 'number' ? duration : null;
    const asked = 'requested_duration_s' in job ? job.requested_duration_s as number : null;
    return {
      ...job,
      output_duration_s: measured,
      // Kept like any output, but named: a model may stop far short of the length asked for.
      ...(measured !== null && asked && measured < asked * SHORT_OUTPUT_SHARE
        ? { short_output: `${measured.toFixed(1)} s of the ${asked} s asked for. Listen before using it; generating again is a new call.` } : {}),
      ...(shot ? { current_take: current, is_current_take: current === job.output_path } : {}),
    };
  });
}

/**
 * How much of a batch is left, estimated from this batch's own finished jobs:
 * the serial queue runs the rest one at a time, each at the mean duration of
 * finished jobs of its own type (a still is not a take), else of all of them,
 * less what the running job has done. Null until one job has finished.
 */
function batchRemaining(rows: JobRow[], jobs: ReturnType<typeof jobView>[]) {
  const finished = rows.filter((row) => row.status === 'done' && row.started_at && row.finished_at)
    .map((row) => ({ type: row.type, seconds: (Date.parse(row.finished_at!) - Date.parse(row.started_at!)) / 1000 }))
    .filter((job) => job.seconds > 0);
  const counts = { queued: jobs.filter((job) => job.status === 'queued').length, running: jobs.filter((job) => job.status === 'running').length };
  if (!finished.length || counts.queued + counts.running === 0) return { ...counts, remaining_eta_seconds: null, remaining_eta_basis: null };
  const mean = (list: typeof finished) => list.reduce((sum, job) => sum + job.seconds, 0) / list.length;
  const overall = mean(finished);
  const meanFor = (type: string) => { const same = finished.filter((job) => job.type === type); return same.length ? mean(same) : overall; };
  const remaining = jobs.reduce((sum, job) => job.status === 'queued' ? sum + meanFor(job.type)
    : job.status === 'running' ? sum + (job.eta_seconds ?? meanFor(job.type)) : sum, 0);
  return { ...counts, remaining_eta_seconds: Math.round(remaining), remaining_eta_basis: 'estimated' as const };
}

export interface JobFilter { status?: string[]; type?: string[]; provider?: string; batch_id?: string; since?: string; limit?: number }

/** This project's jobs, newest first, narrowed by status, type, provider, batch or creation time. */
export async function listProjectJobs(project: string, db: Database.Database = getDb(), filter: JobFilter = {}) {
  const ctx = await folderContext(project, db);
  const where = ['project_id = ?'];
  const params: unknown[] = [ctx.projectId];
  if (filter.status?.length) { where.push(`status IN (${filter.status.map(() => '?').join(', ')})`); params.push(...filter.status); }
  if (filter.type?.length) { where.push(`type IN (${filter.type.map(() => '?').join(', ')})`); params.push(...filter.type); }
  if (filter.provider) { where.push("json_extract(params_json, '$.routing.provider') = ?"); params.push(filter.provider); }
  if (filter.batch_id) { where.push("json_extract(params_json, '$.batch_id') = ?"); params.push(filter.batch_id); }
  if (filter.since) { where.push('created_at >= ?'); params.push(filter.since); }
  const rows = db.prepare(`SELECT ${JOB_COLUMNS}
    FROM jobs WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`).all(...params, filter.limit ?? 100) as JobRow[];
  // Each job names what it works on (a shot, scene or asset by id and folder, or the file it reads), as wait_for_jobs does.
  return { jobs: rows.map((row) => ({ ...jobView(row), ...jobTarget(ctx.scan, row) })) };
}

/**
 * Wait until every listed job (mode `all`, the default) or the first of them
 * (mode `any`) is finished, or the timeout passes. `batchIds` adds every job
 * the generation calls that returned those batch ids queued.
 */
export async function waitForJobs(project: string, jobIds: string[], timeoutSeconds = 30, db: Database.Database = getDb(), options: {
  mode?: 'any' | 'all'; signal?: AbortSignal; batchIds?: string[];
} = {}) {
  const ctx = await folderContext(project, db);
  const mode = options.mode ?? 'all';
  // A job or batch id may be given whole or by a unique prefix of 8 or more characters, as ops print them short.
  const prefix = (id: string) => `${id.replace(/[!%_]/g, (mark) => `!${mark}`)}%`;
  jobIds = jobIds.map((id) => {
    if (id.length >= 36 || id.length < 8) return id;
    const found = ctx.db.prepare(`SELECT id FROM jobs WHERE project_id = ? AND id LIKE ? ESCAPE '!' LIMIT 2`).all(ctx.projectId, prefix(id)) as Array<{ id: string }>;
    if (found.length > 1) throw refused(`Job id ${id} is the start of more than one job of this project; give more of it.`);
    return found[0]?.id ?? id;
  });
  for (const named of options.batchIds ?? []) {
    let batchId = named;
    if (named.length >= 8 && named.length < 36) {
      const found = ctx.db.prepare(`SELECT DISTINCT json_extract(params_json, '$.batch_id') AS batch_id FROM jobs WHERE project_id = ? AND json_valid(params_json) AND json_extract(params_json, '$.batch_id') LIKE ? ESCAPE '!' LIMIT 2`)
        .all(ctx.projectId, prefix(named)) as Array<{ batch_id: string }>;
      if (found.length > 1) throw refused(`Batch id ${named} is the start of more than one batch of this project; give more of it.`);
      if (found.length) batchId = found[0].batch_id;
    }
    const rows = ctx.db.prepare(`SELECT id FROM jobs WHERE project_id = ? AND json_valid(params_json) AND json_extract(params_json, '$.batch_id') = ? ORDER BY created_at, rowid`)
      .all(ctx.projectId, batchId) as Array<{ id: string }>;
    if (!rows.length) throw notFound(`No job of this project has batch_id ${named}.`);
    jobIds = [...jobIds, ...rows.map((row) => row.id).filter((id) => !jobIds.includes(id))];
  }
  if (!jobIds.length) throw refused('Name job_ids or batch_ids to wait for.');
  const deadline = Date.now() + Math.min(WAIT_MAX_SECONDS, Math.max(1, timeoutSeconds)) * 1000;
  const select = db.prepare(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ? AND project_id = ?`);
  for (;;) {
    const rows = jobIds.map((id) => select.get(id, ctx.projectId) as JobRow | undefined);
    if (rows.some((row) => !row)) throw notFound('Job not found in this project.');
    const jobs = (rows as JobRow[]).map((row) => ({ ...jobView(row), ...jobTarget(ctx.scan, row) }));
    const finished = jobs.filter((job) => TERMINAL.has(job.status)).length;
    const complete = mode === 'any' ? finished > 0 : finished === jobs.length;
    if (options.signal?.aborted) throw new Error('Wait canceled.');
    if (complete || Date.now() >= deadline) {
      return { complete, mode, finished, total: jobs.length, ...batchRemaining(rows as JobRow[], jobs), jobs: await withLandedOutput(ctx, jobs) };
    }
    await jobFinishes(jobIds, 1000, options.signal);
  }
}

/**
 * Resolves when one of `jobIds` reports a finished status, or after `ms`:
 * a wait returns as its job lands instead of up to a second later, and the
 * timer still reads SQLite when the event comes from another process (a second
 * dev server) or the queue is not running here.
 */
function jobFinishes(jobIds: string[], ms: number, signal?: AbortSignal): Promise<void> {
  const watched = new Set(jobIds);
  return new Promise((resolve) => {
    let unsubscribe = () => {};
    // A request the caller dropped ends the wait at once; the loop then reports it canceled.
    const done = () => { clearTimeout(timer); unsubscribe(); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    unsubscribe = runningQueueWorker()?.subscribe((event) => {
      if (event.jobId && watched.has(event.jobId) && event.status && TERMINAL.has(event.status)) done();
    }) ?? unsubscribe;
    if (signal?.aborted) done();
  });
}

/**
 * Cancel jobs of this project by id, or all of its open jobs (only the queued
 * ones with `queuedOnly`). Each result says what the job was doing, so a job
 * that had already started (and may have been billed) is told apart.
 */
export async function cancelJobs(project: string, input: { job_ids?: string[]; all?: boolean; batchId?: string; queuedOnly?: boolean }, db: Database.Database = getDb()) {
  const ctx = await folderContext(project, db);
  const open = input.queuedOnly ? "('queued')" : "('queued', 'running')";
  // Queued jobs first: a slot a running job's cancel frees is never handed to work about to be canceled.
  const ids = input.all || input.batchId
    ? (db.prepare(`SELECT id FROM jobs WHERE project_id = ? AND status IN ${open} AND (? IS NULL OR json_extract(params_json, '$.batch_id') = ?)
        ORDER BY CASE status WHEN 'queued' THEN 0 ELSE 1 END, created_at`)
      .all(ctx.projectId, input.batchId ?? null, input.batchId ?? null) as Array<{ id: string }>).map((row) => row.id)
    : input.job_ids ?? [];
  const results = [];
  for (const id of ids) {
    const owned = db.prepare('SELECT status, started_at FROM jobs WHERE id = ? AND project_id = ?').get(id, ctx.projectId) as { status: string; started_at: string | null } | undefined;
    if (!owned) { results.push({ id, canceled: false, reason: 'Not a job of this project.' }); continue; }
    results.push({ id, canceled: await getQueueWorker().cancelJob(id), was: owned.status, started: !!owned.started_at });
  }
  return { results };
}

/** Pure pricing for planned work; queues nothing. */
export async function estimateWork(project: string, input: {
  quality?: 'draft' | 'final';
  images?: string[];
  storyboards?: { shots: string[]; slot: 'opening' | 'closing'; resolution?: ImageQuality };
  speech_shots?: string[];
  /** Price the speech as Breeze TTS 2 speaks it; refused where it does not run. */
  speech_engine?: SpeechEngine;
  music_duration_s?: number;
  sfx_duration_s?: number;
  videos?: string[];
  /** The videos' tier for this estimate; omitted uses quality's preset or valryn.json's. */
  video_quality?: string;
  /** A video workflow plugin id: price the videos as it renders them. */
  workflow?: string;
  /** Price the videos as MiniMax H3 Turbo and the stills as Qwen Image Turbo render them. */
  turbo?: boolean;
  /** Price the stills as this model draws them. */
  image_model?: StillsModel;
  count?: number;
  /** Price on this provider instead of the selected one; nothing is switched. */
  provider?: 'local' | 'modal' | 'fal' | 'runninghub';
}, db: Database.Database = getDb()) {
  const ctx = await folderContext(project, db);
  const preset = input.quality ? RENDER_PRESETS[input.quality] : null;
  const provider = input.provider ?? getRememberedProvider(db).provider;
  const videoQuality = input.video_quality ?? preset?.video_quality;
  if (ctx.scan.project && (preset || videoQuality)) {
    ctx.scan.project = { ...ctx.scan.project, ...(preset ? { image_quality: preset.image_quality } : {}), ...(videoQuality ? { video_quality: videoQuality } : {}) } as typeof ctx.scan.project;
  }
  const record = folderProjectRecord(ctx.scan);
  const count = Math.max(1, Math.min(4, Math.trunc(input.count ?? 1)));
  const items: Array<{ kind: string; target: string; estimate_usd: number | null; provider?: string }> = [];
  for (const kind of ['music', 'sfx'] as const) {
    const duration = kind === 'music' ? input.music_duration_s : input.sfx_duration_s;
    if (duration !== undefined) {
      items.push({
        kind,
        target: 'audio',
        provider,
        estimate_usd: provider === 'modal' ? measuredAudioEstimate(db, 'modal', kind, { duration_s: duration })
          : priced(provider, () => estimateFalAudioCost(kind, duration).totalUsd),
      });
    }
  }
  if (input.images?.length || input.storyboards?.shots.length) refuseStillsModel(input.image_model, provider, { turbo: input.turbo });
  for (const target of input.images ?? []) {
    const asset = findFolderAsset(ctx.scan, target);
    const aspectRatio = asset?.kind === 'character' ? '16:9' : record.aspect_ratio;
    items.push({ kind: 'image', target, estimate_usd: priced(provider, () => { const one = estimateFalImageCost({ resolution: resolveFalImageResolution(record.image_quality), quality: preset?.fal_image_quality ?? 'low', aspectRatio }).totalUsd; return one === null ? null : one * count; }) });
    if (measuredOn(provider)) {
      const dims = resolveImageDimensions(aspectRatio, record.image_quality);
      const one = estimateFromHistory(db, provider, 'image_generate', { ...dims,
        routing: resolveGenerationRouting({ kind: 'image', provider, turbo: input.turbo, model: input.image_model }, db), reference_images: [] }).totalUsd;
      items[items.length - 1].estimate_usd = one === null ? null : round(one * count);
    }
  }
  for (const target of input.storyboards?.shots ?? []) {
    const found = findFolderShot(ctx.scan, target);
    const refCount = !found ? 0 : input.storyboards!.slot === 'closing' ? 1 : folderCastStills(ctx.scan, found).references.length;
    const resolution = input.storyboards!.resolution ?? STORYBOARD_IMAGE_QUALITY;
    items.push({ kind: 'storyboard', target, estimate_usd: priced(provider, () => { const one = estimateFalImageCost({ resolution: resolveFalImageResolution(resolution), quality: 'medium', aspectRatio: record.aspect_ratio, referenceCount: refCount }).totalUsd; return one === null ? null : one * count; }) });
    if (measuredOn(provider)) {
      const dims = resolveImageDimensions(record.aspect_ratio, resolution);
      const one = estimateFromHistory(db, provider, 'image_generate', { ...dims,
        routing: resolveGenerationRouting({ kind: 'image', provider, turbo: input.turbo, model: input.image_model }, db), reference_images: Array(refCount).fill(null) }).totalUsd;
      items[items.length - 1].estimate_usd = one === null ? null : round(one * count);
    }
  }
  const speechEngine = input.speech_engine ?? ctx.scan.project?.speech_engine;
  if (input.speech_shots?.length) refuseSpeechEngineOn(provider, speechEngine, !input.speech_engine);
  for (const target of input.speech_shots ?? []) {
    const found = findFolderShot(ctx.scan, target);
    const line = found?.shot.data.dialogue?.[0];
    const text = line?.text ?? '';
    const speaker = line ? findFolderAsset(ctx.scan, line.speaker) : null;
    const voice = speaker?.kind === 'character' ? (speaker.entity.data as CharacterFile).qwen_voice : null;
    items.push({
      kind: 'speech',
      target,
      provider,
      estimate_usd: measuredOn(provider) ? measuredAudioEstimate(db, provider, 'speech', { text }, speechEngine)
        : priced(provider, () => falLinePrice(ctx.projectId, text, voice)),
    });
  }
  const plugin = input.workflow ? getWorkflowPlugin(input.workflow) : null;
  if (input.workflow && !plugin) throw Object.assign(new Error(`No valid workflow plugin '${input.workflow}'; get_studio_status lists them.`), { status: 404 });
  refuseTurbo(input.turbo, provider, plugin?.id);
  for (const target of input.videos ?? []) {
    const found = findFolderShot(ctx.scan, target);
    // A shot that is not there has no price; a null would read as a price unknown.
    if (!found) throw Object.assign(new Error(`No shot '${target}' in this project; pass a shot id or folder as describe_project lists it.`), { status: 404 });
    items.push({ kind: 'video', target, estimate_usd: plugin ? workflowEstimate(plugin, provider, ctx, found, count)
      : videoEstimate(provider, ctx, found, count, input.turbo) });
  }
  const unknown = items.some((item) => item.estimate_usd === null);
  return {
    provider,
    estimate_usd: unknown ? null : round(items.reduce((sum, item) => sum + (item.estimate_usd ?? 0), 0)),
    note: provider === 'modal' ? 'Bounded from measured jobs of the same model: equal or smaller work at its measured cost, larger frames, longer clips or more image references scaled quadratically, plus a margin. Measurements from every project count. Excludes boot and idle; not a guaranteed ceiling. Unknown only until the model has one measured job on the current GPU. Intake rechecks the built inputs.'
      : provider === 'runninghub' ? 'Bounded from measured RunningHub jobs of the same model (credits the task used × the price per credit, model loading included): equal or smaller work at its measured cost, larger work scaled quadratically, plus a margin. Unknown until the model has one measured job there. Intake rechecks the built inputs.' : undefined,
    items,
  };
}

/*
  The provider one generation call renders on, and its batch id (call.ts).
  A provider the caller names must be available, and the whole call runs on
  it. Otherwise the call runs on the selected provider.
*/
async function onItsProvider<Result extends GenerationBatchResult>(args: unknown[], work: () => Promise<Result>): Promise<Result> {
  const input = args.find((arg): arg is SpendOptions => !!arg && typeof arg === 'object' && !('prepare' in arg)) ?? {};
  const db = (args.find((arg) => !!arg && typeof arg === 'object' && 'prepare' in arg) as Database.Database | undefined) ?? getDb();
  const batchId = randomUUID();
  const on = (provider?: ProviderKind) => generationCall.run({ provider, batchId }, work);
  if (input.provider) {
    const item = listProviders(db).find((entry) => entry.provider === input.provider);
    if (item?.status !== 'available') throw opError(409, `${item?.name ?? input.provider} is not available${item?.statusDetail ? `: ${item.statusDetail}` : '.'} Nothing was queued.`);
    return on(input.provider);
  }
  return on();
}

/*
  One generation call per project at a time. A call plans (what already has
  output, what is already queued), then reads the disk or asks a connection for
  its weights, then queues. Two calls in flight together both planned against
  the queue before either had added to it, so a request sent twice bought the
  work twice. Valryn is one server process, so a queue per project is the whole
  lock; the second call plans after the first has queued and reports its work
  as already queued.
*/
const generationLocks = new Map<string, Promise<unknown>>();
function onePerProject<Args extends [project: string, ...rest: any[]], Result extends GenerationBatchResult>(work: (...args: Args) => Promise<Result>) {
  return async (...args: Args): Promise<Result> => {
    const key = args[0].toLowerCase();
    const before = generationLocks.get(key) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(() => onItsProvider(args, () => work(...args)));
    const tail = run.catch(() => undefined);
    generationLocks.set(key, tail);
    try { return await run; }
    finally { if (generationLocks.get(key) === tail) generationLocks.delete(key); }
  };
}

export const generateImages = onePerProject(generateImagesNow);
export const generateStoryboards = onePerProject(generateStoryboardsNow);
export const generateVoice = onePerProject(generateVoiceNow);
export const generateSpeech = onePerProject(generateSpeechNow);
export const generateAudio = onePerProject(generateAudioNow);
export const generateVideos = onePerProject(generateVideosNow);
