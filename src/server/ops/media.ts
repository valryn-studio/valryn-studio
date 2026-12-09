import { mkdtemp, rm, stat } from 'node:fs/promises';
import { layerTracks } from '../project-fs/format';
import { checkTrackFree } from '../project-fs/cut-picture';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { checkSpend, defineOp, opError, spendInput } from './define';

// FAL's published rates, as fixtures.ts records them, for the descriptions below.
import { probeAudioAsync, probeVideoAsync } from '../media/probe';
import { resolveProjectPath } from '../project-fs/paths';
import { scanProject } from '../project-fs/scan';
import { cleanVersions, cutouts, effectsVersions, exportLanguages, readCut, resolveCut } from '../project-fs/cut';
import { writeEffectsLocally } from '../media/deep-filter';
import { landEffects } from '../queue/media-job-kit';
import { allMedia } from '../project-fs/model';
import { FILM_FPS } from '../project-fs/edit-assembly';
import { resolveUpscaleDimensions, UPSCALE_TARGETS, type UpscaleTarget } from '../comfy/dims';
import { editCut } from '../project-fs/cut-edit';
import { continueShot } from '../project-fs/continue-shot';
import { enqueueTranscribe, enqueueUpscale, enqueueVideoMatte, enqueueVoiceEnhance } from '../queue/intake';
import { estimateFalBackgroundRemovalCost } from '../cost';
import { FAL_BIREFNET_VIDEO_FIXTURE, PROTEUS_MODEL, UPSCALER_CHOICES, type Upscaler, type UpscalerChoice } from '../providers/fixtures';
import { topazFfmpeg, TOPAZ_MISSING } from '../media/topaz';
import { DETAIL_FILES, resolveUpscaler, RTX_VSR_NODE } from '../media/upscalers';
import { ComfyClient } from '../comfy/client';
import { getBackend } from '../db/accessors/backends';
import { findHeardMedia, hasWordTimes, heardInLanguage, transcriptOf, transcriptReport } from '../project-fs/transcripts';
import { assertHostPackInstalled } from '../models/host';
import { TRANSCRIPTS_PACK } from '../media/whisper';
import { DEEP_FILTER_PACK } from '../media/deep-filter';
import { resolveOperationRouting } from '../providers/routing';
import { findTake } from '../project-fs/edit-assembly';
import { randomUUID } from 'node:crypto';
import { base, exportLanguage, exportVersions } from './cut';
import { excerptAudio as excerptAudioNow } from '../project-fs/excerpt';
import type Database from 'better-sqlite3';
import { assertWeightsPresent } from '../models/required';
import { BIREFNET_MODEL_FILE } from '../comfy/graphs/birefnet';
import { AUK_CHECKPOINT_FOLDER, AUK_ENCODER_FOLDER, AUK_PIECE_MAX_S } from '../comfy/graphs/auk';

/** Refuse, before queueing, a Local connection measured to lack AuK's weights (models/required.ts). */
async function assertVoiceWeights(db: Database.Database) {
  const routing = resolveOperationRouting('audio_enhance', undefined, db);
  await assertWeightsPresent([{ backendId: routing.connection_id ?? null, provider: routing.provider, files: [AUK_CHECKPOINT_FOLDER, AUK_ENCODER_FOLDER] }], db);
}

/** Refuse, before queueing, a connection measured to lack the weights background removal loads (models/required.ts). */
async function assertMatteWeights(db: Database.Database) {
  const routing = resolveOperationRouting('video_matte', undefined, db);
  await assertWeightsPresent([{ backendId: routing.connection_id ?? null, provider: routing.provider, files: [BIREFNET_MODEL_FILE] }], db);
}

/*
  Ops that make a new file from one the project has, for the editor: each is
  a queued job (media-jobs.ts) whose output lands beside its source with the
  source as its sidecar `parent`. Existing output is never made again.
  excerpt_audio is the exception: an FFmpeg cut of seconds, made in the call
  and landed in the shot it is for.
*/

const media = z.string().min(1).describe('Project-relative path of the file, such as scenes/01-intro/shots/02-door/takes/take-01.mp4.');

/** A project file's sound length, or a refusal saying why it has none. */
async function soundLength(root: string, relative: string): Promise<number | null> {
  let absolute: string;
  try { absolute = await resolveProjectPath(root, relative); await stat(absolute); }
  catch { throw opError(400, `${relative} is not a file in this project.`); }
  if (/\.(mp4|mov|webm|mkv)$/i.test(relative)) {
    const probe = await probeVideoAsync(absolute);
    if (!probe.has_audio) throw opError(400, `${relative} has no sound.`);
    return probe.duration_s || null;
  }
  const probe = await probeAudioAsync(absolute).catch(() => null);
  if (!probe?.duration_s) throw opError(400, `${relative} is not an audio file.`);
  return probe.duration_s;
}

export const enhanceVoice = defineOp({
  name: 'enhance_voice',
  description: `Make a clean version of a take's or audio file's voice with AuK (Tencent Hunyuan's speech model, base, its "enhance speech" task: noise and room removed, the speakers and words kept, the voice regenerated clean), as a new 48 kHz WAV beside it exactly as long as the source (role clean, sidecar parent = the source; a take's lands in its shot's audio/), and everything else in its sound (the source less DeepFilterNet 3's voice, which lines up with it sample for sample) as an effects WAV beside it (role effects), for separate_audio with stems. A file longer than ${AUK_PIECE_MAX_S} s is cleaned in pieces cut at its pauses. The source never changes, and nothing switches to it: set voice "clean" on the cut's item (update_item) or cue (update_cue) to play it. Free, and always on Local, whichever provider is selected (measured on an RTX 5080: about 0.7 s of GPU per second of sound, plus up to 80 s to load the model; needs AuK installed in ComfyUI's Python and the AuK voice enhance pack's weights, which a refusal names when missing: install_model_packs({packs: ["enhance"]})). The effects need the DeepFilterNet clean-up pack on this computer (install_model_packs({packs: ["voice"]})). A file that already has a clean version is not made again (its sidecar's settings.engine names what made it: auk, or deepfilternet3 from before; delete that clean file to make an AuK one); the same file already queued returns that job.`,
  kind: 'job',
  input: { media },
  run: async ({ media: relative }, ctx) => {
    const { project, db } = ctx;
    const scan = await scanProject(project.root);
    const existing = cleanVersions(scan).get(relative);
    if (existing) {
      // A clean voice made before effects were kept beside it gets them now: DeepFilterNet and FFmpeg on this machine's CPU, free.
      let effects = effectsVersions(scan).get(relative) ?? null;
      if (!effects) {
        await assertHostPackInstalled(DEEP_FILTER_PACK);
        const work = await mkdtemp(path.join(os.tmpdir(), 'valryn-effects-'));
        try {
          const file = path.join(work, 'effects.wav');
          await writeEffectsLocally(await resolveProjectPath(project.root, relative), file);
          effects = landEffects(project.root, relative, file).path;
        } finally { await rm(work, { recursive: true, force: true }); }
      }
      return { status: 'exists', path: existing, effects_path: effects, job_id: null, estimate_usd: 0 };
    }
    const durationS = await soundLength(project.root, relative);
    await assertHostPackInstalled(DEEP_FILTER_PACK);
    await assertVoiceWeights(db);
    const queued = enqueueVoiceEnhance({ projectId: project.id, source: relative, durationS, db });
    return { status: queued.reused ? 'already_queued' : 'queued', path: null, job_id: queued.jobId, estimate_usd: queued.estimate_usd, provider: queued.provider };
  },
});

export const excerptAudio = defineOp({
  name: 'excerpt_audio',
  description: "Cut a stretch of a project audio file or take (a song's clean vocal from enhance_voice, say) into a shot's audio/ as a 48 kHz WAV speech clip, so a take can lip-sync to it: role speech, prompt_mode excerpt, sidecar parent = the source, settings in_s, out_s and the measured duration_s. Either source with in_s and out_s (or duration_s) on the source's own clock, or cue: a cut cue's id, which takes the stretch of the cue's file (its clean or effects version when the cue plays one) under item on the film, by default the shot's own item. Times snap to the film's frames. It is the shot's current speech unless a favorite speech clip holds the shot (current_speech says which; the result's media_id can be passed as guide_speech either way). An excerpt guides generate_videos as it is, without the line and voice match a generated line needs, so a sung or mumbled vocal still drives the mouth. transcribe hears it like any speech, beside the shot's dialogue; set the lyric there by editing shot.json. Free, FFmpeg on this computer in the call itself, never queued. The source never changes, and each call makes a new clip.",
  kind: 'write',
  input: {
    shot: z.string().min(1).describe("The shot whose audio/ the clip lands in: its id or folder."),
    source: z.string().min(1).optional().describe('A project audio file or take, by media id or project path, such as cut/audio/clean-01.wav.'),
    in_s: z.number().min(0).optional().describe("Where the stretch starts on the source's own clock."),
    out_s: z.number().positive().optional().describe("Where it ends on the source's clock; or pass duration_s."),
    duration_s: z.number().positive().optional(),
    cue: z.string().min(1).optional().describe('Instead of source and times: a cue id from get_cut, cut under item.'),
    item: z.string().min(1).optional().describe("With cue: the picture item whose stretch of film to take; by default the shot's item."),
  },
  run: async (input, { project }) => excerptAudioNow(project.root, project.id, input),
});

export const transcribe = defineOp({
  name: 'transcribe',
  description: `Read what is said in takes, audio files or exports (an assemble or extract_audio result in exports/, to hear the finished mix): the words with each segment's start and end in seconds and confidence (the recognizer's mean probability for its words, low on noise heard as speech), the language, and has_speech (false when no voice was found). Name one file or up to 50 by media id or project path. Each is a queued job (free, and always on this computer's CPU, whichever provider is selected: Whisper large-v3-turbo through whisper.cpp, with voice-activity detection so silence is not made into words, from the Whisper transcripts pack, which a refusal names when it is not installed: install_model_packs({packs: ["transcripts"]})). The transcript is kept in the file's own sidecar, so a file is transcribed once: asked again it answers at once with status exists, and list_media shows its has_speech, language and text. wait_for_jobs returns the same transcript in the job's result. For a shot's take or speech it adds check: the shot's written dialogue (expected) beside heard, matches (the same once case, punctuation and spacing are dropped; Chinese is compared character by character), matches_by_sound (Chinese read as toneless pinyin, so a homophone the recognizer wrote still matches), stock_phrases (Whisper's stock lines over silence, such as 谢谢观看 or "Thanks for watching", set apart and not compared), speech_without_dialogue, dialogue_not_heard, line_repeated with each line's times_heard, words_missing and words_extra, and word_times (whether its words are timed one by one on the file's clock, kept in the sidecar for get_beat_sheet; word_times: true returns them, transcribing again a file whose older transcript lacks them), line_end_s (the end of the heard segment that completes the written dialogue, in order: a take's out_s to cut after the line; null until all of it is heard) with speech_after_line (a segment starts after it, such as a mumble past the line). The check is a text comparison, not a judgement: a recognizer mishears, so read heard beside expected. non_speech_notes carries what Whisper itself noted in passing that is not speech (such as music) and is a hint, not a music detector: nothing there does not mean no music. language forces a Whisper code (en, zh) where detection gets it wrong. Nothing is changed but the sidecar, and nothing is regenerated.`,
  kind: 'job',
  input: {
    media: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(50)]).describe('One file or a list: media ids from list_media, or project-relative paths of takes, audio or exports.'),
    language: z.string().regex(/^[a-z]{2,3}$/).optional().describe('A Whisper language code such as en or zh. Omit to detect it.'),
    word_times: z.boolean().default(false).describe("Return each segment's words with their own start and end in seconds, on the file's clock. A file whose transcript lacks them (its word_times is false: made before word times were kept, or before they were mapped onto the file's clock, when they ran early) is transcribed again first, so the beat sheet, snap_cuts and export_srt can time it word by word. Free and local; a file that has them answers exists, with its words."),
  },
  run: async ({ media: named, language, word_times }, ctx) => {
    const { project, db } = ctx;
    const scan = await scanProject(project.root);
    const files = [...new Set(Array.isArray(named) ? named : [named])].map((name) => {
      const found = findHeardMedia(scan, name);
      if (!found || found.kind === 'image') throw opError(400, `${name} is not a take, audio file or export in this project.`);
      return found;
    });
    const plan = await Promise.all(files.map(async (file) => {
      const existing = transcriptOf(file);
      if (existing && !(word_times && !hasWordTimes(existing)) && heardInLanguage(existing, language)) return { file, existing };
      const absolute = await resolveProjectPath(project.root, file.path);
      if (file.kind === 'video') {
        const probe = await probeVideoAsync(absolute);
        return probe.has_audio ? { file, durationS: probe.duration_s || null } : { file, silent: true };
      }
      return { file, durationS: (await probeAudioAsync(absolute).catch(() => null))?.duration_s ?? null };
    }));
    const routing = resolveOperationRouting('audio_transcribe', undefined, db);
    // The recognizer runs here: refuse before queueing when this computer lacks it.
    if (plan.some((entry) => !entry.existing && !entry.silent)) await assertHostPackInstalled(TRANSCRIPTS_PACK);
    const results = plan.map((entry) => {
      if (entry.existing) return { path: entry.file.path, status: 'exists' as const, job_id: null, transcript: transcriptReport(scan, entry.file, entry.existing, { words: word_times }) };
      // A video without an audio stream has nothing to hear; nothing is queued or stored for it.
      if (entry.silent) return { path: entry.file.path, status: 'no_audio' as const, job_id: null, has_speech: false };
      const queued = enqueueTranscribe({ projectId: project.id, source: entry.file.path, durationS: entry.durationS ?? null, language, wordTimes: word_times, db });
      return { path: entry.file.path, status: queued.reused ? 'already_queued' as const : 'queued' as const, job_id: queued.jobId };
    });
    const jobIds = results.flatMap((result) => result.job_id ? [result.job_id] : []);
    return {
      files: results, job_ids: jobIds, provider: routing.provider, estimate_usd: 0,
      ...(jobIds.length ? { next: "Call wait_for_jobs with job_ids; each job's result.transcript is that file's transcript." } : {}),
    };
  },
});

/** A project video's length, or a refusal saying it is not one. */
async function videoLength(root: string, relative: string): Promise<number | null> {
  let absolute: string;
  try { absolute = await resolveProjectPath(root, relative); await stat(absolute); }
  catch { throw opError(400, `${relative} is not a file in this project.`); }
  const probe = await probeVideoAsync(absolute);
  if (!probe.width) throw opError(400, `${relative} is not a video.`);
  return probe.duration_s || null;
}

export const removeBackground = defineOp({
  name: 'remove_background',
  description: `Cut the subject of a take or project video out of its background with BiRefNet, as a new transparent WebM beside it (in the shot's takes/ with prompt_mode remove_bg, so it never becomes the shot's current take; sidecar parent = the source). The source never changes. Free on Local (ComfyUI's own BiRefNet nodes; birefnet.safetensors in models/background_removal/); on FAL ($${FAL_BIREFNET_VIDEO_FIXTURE.pricing.rates.perComputeSecond} per compute second, unknown before the run, so pass allow_unknown_cost after asking the user). Not on Modal or RunningHub. A video that already has a cutout is not cut again. Then use_cutout lays it on a layer of the cut.`,
  kind: 'paid',
  input: { media, ...spendInput },
  run: async ({ media: relative, ...spend }, ctx) => {
    const { project, db } = ctx;
    const existing = cutouts(await scanProject(project.root)).get(relative);
    if (existing) return { status: 'exists', path: existing, job_id: null, estimate_usd: 0 };
    const durationS = await videoLength(project.root, relative);
    const routing = resolveOperationRouting('video_matte', undefined, db);
    if (routing.provider !== 'modal') checkSpend(routing.provider === 'fal' ? estimateFalBackgroundRemovalCost().totalUsd : 0, spend);
    await assertMatteWeights(db);
    const queued = enqueueVideoMatte({ projectId: project.id, source: relative, durationS, db });
    return { status: queued.reused ? 'already_queued' : 'queued', path: null, job_id: queued.jobId, estimate_usd: queued.estimate_usd, provider: queued.provider };
  },
});

const backdrop = z.union([z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).strict(), z.object({ image: z.string().min(1) }).strict()]);

export const useCutout = defineOp({
  name: 'use_cutout',
  description: "Put a take's cutout (from remove_background) to use in the cut. For a picture item (item_id): the cutout goes on the Overlay track over the item's stretch of film (refused if that stretch of Overlay is taken), and the item shows a backdrop (a colour, default black, or a still in the project) in place of its take's picture while its sound plays on. For a layer clip (clip_id): the clip plays the cutout of its video instead. `cutout` names one; by default the newest cutout of the take.",
  kind: 'write',
  input: {
    item_id: z.string().min(1).optional(),
    clip_id: z.string().min(1).optional(),
    cutout: z.string().min(1).optional().describe('A cutout to use; by default the newest one made from the take.'),
    backdrop: backdrop.optional().describe('What the item shows behind the cutout: {color: "#RRGGBB"} or {image: path}. Default black.'),
    base,
  },
  run: async ({ item_id, clip_id, cutout, backdrop: chosen, base: given }, { project }) => {
    if (!!item_id === !!clip_id) throw opError(400, 'Name one item_id or one clip_id.');
    const scan = await scanProject(project.root);
    const made = cutouts(scan);
    const pick = (source: string) => {
      const path = cutout ?? made.get(source);
      if (!path) throw opError(400, `${source} has no cutout yet. Make one with remove_background({media: "${source}"}).`);
      return path;
    };
    if (chosen && 'image' in chosen) await resolveProjectPath(project.root, chosen.image).catch(() => { throw opError(400, `${chosen.image} is not a file in this project.`); });
    const { result, base: next } = await editCut(project.root, project.id, { base: given, needsEdit: !!item_id }, async (cut, ctx) => {
      if (clip_id) {
        const clip = layerTracks(cut).flatMap(([, clips]) => clips).find((entry) => entry.id === clip_id);
        if (!clip) throw opError(404, `Layer clip ${clip_id} is not in the cut.`);
        clip.path = pick(clip.path);
        return { clip_id, cutout: clip.path };
      }
      const item = cut.edit!.find((entry) => (entry as { id?: string }).id === item_id) as Record<string, unknown> | undefined;
      if (!item) throw opError(404, `Item ${item_id} is not in the cut.`);
      if ('title' in item || 'image' in item) throw opError(400, 'Only a take has a cutout.');
      const take = findTake(scan, item as { shot?: string; take?: string }, 'The item').take.path;
      const placed = (await ctx.timeline()).items.find((entry) => entry.item_id === item_id);
      if (!placed) throw opError(400, 'The item is in a skipped scene, so it is not on the film.');
      const path = pick(take);
      item.backdrop = chosen ?? { color: '#000000' };
      const clip = { id: randomUUID(), path, start_s: placed.start_s, in_s: (item.in_s as number | undefined) ?? 0, duration_s: placed.duration_s, note: `Cutout of ${placed.label}` };
      await checkTrackFree(project.root, cut, 'overlay', clip);
      cut.layers.overlay.push(clip);
      return { item_id, cutout: path, track: 'overlay', clip_id: clip.id };
    });
    return { ...result, base: next };
  },
});

const upscalerInput = z.enum(UPSCALER_CHOICES).optional().describe("Omitted: auto. auto: Topaz Proteus when the Topaz Video app is installed with Proteus downloaded, else rtx-vsr; decided once when the job is queued. topaz-proteus: sharpest and steadiest, about 3 s of GPU per second of video at 2x; needs the Topaz Video app (open it if Proteus fails with a licence error). rtx-vsr: NVIDIA RTX Video Super Resolution in Local ComfyUI, about as fast, the most faithful but plainer; needs an RTX GPU and Comfy-Org's comfyui_nvidia_rtx_nodes.");

const detailInput = z.boolean().optional().describe("Omitted: false. true: first give the picture detail with SeedVR2 7B at the source's own size (finer real texture, keeps faces; about 16 s more GPU per second of video, redraws more than the upscaler alone and can shimmer, so a finishing pass for the final take or cut). Needs the SeedVR2 detail pack in Local ComfyUI.");

/** The upscaler and detail an upscale runs with: the call's own, else auto without detail, `auto` decided now. */
export function chooseUpscale(upscaler: UpscalerChoice | undefined, detail: boolean | undefined): { upscaler: Upscaler; detail: boolean } {
  return { upscaler: resolveUpscaler(upscaler ?? 'auto'), detail: detail ?? false };
}

/**
 * Refuse before queueing what cannot run here: Proteus without the Topaz app,
 * RTX VSR or detail without a Local ComfyUI, RTX VSR when that ComfyUI
 * answers without the node, detail when it is measured to lack SeedVR2's
 * weights. A ComfyUI that does not answer is not refused: the job waits for it.
 */
async function requireUpscale(db: Database.Database, upscaler: Upscaler, detail: boolean): Promise<void> {
  if (upscaler === PROTEUS_MODEL && !topazFfmpeg()) throw opError(400, TOPAZ_MISSING);
  if (upscaler === PROTEUS_MODEL && !detail) return;
  const routing = resolveOperationRouting('video_upscale', undefined, db);
  const backend = routing.connection_id ? getBackend(routing.connection_id, db) : null;
  if (!backend) throw opError(409, `${detail ? 'Add detail' : 'RTX Video Super Resolution'} runs in Local ComfyUI, which is not set up. Set it up under Settings › Providers.`);
  if (upscaler !== PROTEUS_MODEL) {
    const hasNode = await new ComfyClient(backend.url).hasNode(RTX_VSR_NODE).catch(() => null);
    if (hasNode === false) throw opError(409, `${backend.name} has no ${RTX_VSR_NODE} node. Install Comfy-Org's comfyui_nvidia_rtx_nodes (search RTX in ComfyUI-Manager), restart ComfyUI, and upscale again.`);
  }
  if (detail) await assertWeightsPresent([{ backendId: backend.id, provider: 'local', files: DETAIL_FILES }], db);
}

const upscaleTarget = z.enum(Object.keys(UPSCALE_TARGETS) as [UpscaleTarget, ...UpscaleTarget[]]).describe('The delivered frame: 1080p (1080x1920 or 1920x1080), 1440p or 2160p, in the project\'s aspect.');

export const upscale = defineOp({
  name: 'upscale',
  description: `Upscale one take or project video to the target frame, as a new video beside it (a take's lands in its shot's takes/ with prompt_mode upscale, so it never becomes the current take by itself: pin it to use it). Sound is never sent to the model; the source's own track is copied back. Long videos are upscaled in segments of at most 4 s, kept in .valryn/upscale/ so a canceled or failed upscale queued again continues where it stopped. Free, always on this computer, never on FAL or Modal, with the upscaler and detail the call names, else auto without detail (see upscaler, detail). Segments are sent with a lead-in of the frames before them, trimmed after, so no seam shows at their joins. Nothing is laid on the upscaled picture: no sharpening, no grain. A video already upscaled at that target with the same upscaler and detail is not upscaled again.`,
  kind: 'job',
  input: { media, target: upscaleTarget, upscaler: upscalerInput, detail: detailInput },
  run: async ({ media: relative, target, upscaler: asked, detail: askedDetail }, ctx) => {
    const { project, db } = ctx;
    const { upscaler, detail } = chooseUpscale(asked, askedDetail);
    await requireUpscale(db, upscaler, detail);
    const scan = await scanProject(project.root);
    const frame = resolveUpscaleDimensions(scan.project!.aspect_ratio, target);
    const existing = allMedia(scan).find((item) => {
      const sidecar = item.sidecar as { prompt_mode?: string; parent?: string; settings?: { target?: string; upscaler?: string; detail?: boolean; provider?: string; sharpen?: boolean; grain?: boolean } } | null;
      // An upscale made while a finish (sharpen, grain) existed is not this picture.
      return sidecar?.prompt_mode === 'upscale' && sidecar.parent === relative && sidecar.settings?.target === target
        && sidecar.settings.upscaler === upscaler && (sidecar.settings.detail === true) === detail
        && !sidecar.settings.sharpen && !sidecar.settings.grain;
    });
    if (existing) return { status: 'exists', path: existing.path, job_id: null, estimate_usd: 0 };
    const durationS = await videoLength(project.root, relative);
    const frames = durationS ? Math.round(durationS * FILM_FPS) : null;
    const queued = enqueueUpscale({ projectId: project.id, mode: 'media', source: relative, target, upscaler, detail, outputFrames: frames, frame, db });
    return { status: queued.reused ? 'already_queued' : 'queued', path: null, job_id: queued.jobId, estimate_usd: queued.estimate_usd, provider: queued.provider, upscaler, detail };
  },
});

export const upscaleFilm = defineOp({
  name: 'upscale_film',
  description: `Render cut.json as assemble({cut: true}) does (or with zip: true its Export zip), with the graded picture upscaled to the target frame (the upscaler and detail the call names, else auto without detail, as upscale) before layers, motion graphics and subtitles are laid on at that size (so text never goes through the model; title cards are scaled, not upscaled) and before the sound is mixed. Segments meet at the cut's cuts and are kept in .valryn/upscale/, so a canceled or failed render queued again continues. The export lands in exports/ like any render. Free, always on this computer, never on FAL or Modal. plan: true queues nothing and answers with each target's frame.`,
  kind: 'job',
  input: {
    target: upscaleTarget,
    upscaler: upscalerInput,
    detail: detailInput,
    zip: z.boolean().default(false).describe('Write the Export zip (picture, stems, subtitles) with the upscaled picture instead of the mixed film.'),
    language: exportLanguage, versions: exportVersions,
    plan: z.boolean().default(false).describe("Queue nothing: answer with every target's frame for this cut."),
  },
  run: async ({ target, upscaler: asked, detail: askedDetail, zip, plan, language, versions }, ctx) => {
    const { project, db } = ctx;
    if (zip && versions) throw opError(400, 'The Export zip holds one version: name its language.');
    exportLanguages((await readCut(project.root)).cut, { language, versions });
    const timeline = await resolveCut(project.root, undefined, { language });
    if (!timeline.items.length) throw opError(400, 'Nothing to assemble yet: no shot has a take.');
    const scan = await scanProject(project.root);
    const frames = Math.round(timeline.total_s * FILM_FPS);
    if (plan) {
      return { status: 'plan', targets: (Object.keys(UPSCALE_TARGETS) as UpscaleTarget[]).map((name) => {
        const frame = resolveUpscaleDimensions(scan.project!.aspect_ratio, name);
        return { target: name, width: frame.width, height: frame.height };
      }) };
    }
    const { upscaler, detail } = chooseUpscale(asked, askedDetail);
    await requireUpscale(db, upscaler, detail);
    const frame = resolveUpscaleDimensions(scan.project!.aspect_ratio, target);
    const queued = enqueueUpscale({ projectId: project.id, mode: 'film', zip, language, versions, target, upscaler, detail, outputFrames: frames, frame, db });
    return { status: queued.reused ? 'already_queued' : 'queued', job_id: queued.jobId, estimate_usd: queued.estimate_usd, provider: queued.provider, upscaler, detail,
      next: 'Call wait_for_jobs with this job_id; when done, output_path is the upscaled export.' };
  },
});

export const continueShotOp = defineOp({
  name: 'continue_shot',
  description: "Continue a shot from one of its takes: a new shot right after it in the same scene, whose opening frame is the take's last frame (saved into the new shot's storyboards/ with the take as its parent) and whose conditioning start is that frame, with the same cast. Nothing renders; write the new shot's action and prompt, then generate it.",
  kind: 'write',
  input: { take_id: z.string().min(1).describe('The take\'s media id or project path.') },
  run: async ({ take_id }, { project, db }) => continueShot(project.root, project.id, take_id, db),
});
