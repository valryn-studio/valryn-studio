import type Database from "better-sqlite3";
import { estimateFalAudioCost, estimateFalTtsCost } from "../../../providers/fal-cost";
import {
  AUDIO_GENERATION,
  FAL_ENDPOINTS,
  HUNYUAN_FOLEY_MODEL,
  type MusicEngine,
  musicModelId,
  type SpeechEngine,
} from "../../../providers/fixtures";
import { measuredOn } from "../../cost";
import { getDb } from "../../db/connection";
import { notFound, refused } from "../../errors";
import { findFolderAsset, findFolderShot } from "../../project-fs/folder-inputs";
import type { CharacterFile, QwenVoice } from "../../project-fs/format";
import { allMedia } from "../../project-fs/model";
import { SHOT_NOT_FOUND } from "../../project-fs/scan";
import { getRememberedProvider, refuseMusicEngineOn, refuseOnRunningHub } from "../../providers/routing";
import { audioSourceTakePath, enqueueAudioTts, enqueueGeneratedAudio, enqueueVoiceDesign } from "../../queue/intake";
import { characterVoiceId } from "../../queue/speech-voice";
import { VOICE_LANGUAGES, type VoiceLanguage, voicePassage } from "../../voices/stock";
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
import { folderContext, pendingWork } from "./context";
import { assertFoleyWeights, refuseDesignBy, refuseSpeechEngineOn } from "./engines";
import { falLinePrice, measuredAudioEstimate, priced } from "./prices";

/**
 * New voices from description, sex, age, and language, into the project's
 * voices/. Each reads `text`, else its language's fixed passage; `count`
 * candidates differ only by seed, so they can be compared by ear.
 */
async function generateVoiceNow(
  project: string,
  input: SpendOptions & {
    description: string;
    language: VoiceLanguage;
    text?: string;
    count?: number;
    name?: string;
    sex?: "male" | "female" | string;
    age?: string;
    engine?: SpeechEngine;
  },
  db: Database.Database = getDb(),
): Promise<GenerationBatchResult> {
  const ctx = await folderContext(project, db);
  const provider = getRememberedProvider(db).provider;
  refuseDesignBy(input.engine);
  refuseSpeechEngineOn(provider, input.engine);
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string }>>();
  const description = input.description.trim();
  const target = "voices";
  const count = input.count ?? 1;
  if (!description) plan.push({ target, status: "failed", reason: "Describe the voice." });
  else if (!VOICE_LANGUAGES.includes(input.language)) plan.push({ target, status: "failed", reason: "A voice speaks English or Chinese." });
  else if (input.text !== undefined && !input.text.trim()) plan.push({ target, status: "failed", reason: "The sample text is empty." });
  else if (!Number.isInteger(count) || count < 1 || count > 4) plan.push({ target, status: "failed", reason: "Ask for 1 to 4 voices." });
  else {
    const text = input.text?.trim() || voicePassage(input.language);
    const each = measuredOn(provider)
      ? measuredAudioEstimate(db, provider, "speech", { text }, input.engine)
      : priced(provider, () => estimateFalTtsCost(text.length).totalUsd);
    const item: GenerationItemResult = { target, status: "queued", prompt: description, estimate_usd: each === null ? null : each * count };
    plan.push(item);
    enqueue.set(item, async () => ({
      job_ids: Array.from(
        { length: count },
        () =>
          enqueueVoiceDesign({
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
          }).jobId,
      ),
    }));
  }
  return run(ctx, input, plan, enqueue);
}

async function generateSpeechNow(
  project: string,
  input: SpendOptions & {
    shots?: string[];
    text?: string;
    character?: string;
    language?: string;
    cut?: boolean;
    /** With text: land the clip in this shot's audio/. */
    shot?: string;
    engine?: SpeechEngine;
  },
  db: Database.Database = getDb(),
): Promise<GenerationBatchResult> {
  const ctx = await folderContext(project, db);
  const provider = getRememberedProvider(db).provider;
  // A call that names no engine speaks with the project's own (valryn.json speech_engine), never a silent default.
  const engine = input.engine ?? ctx.scan.project?.speech_engine;
  refuseSpeechEngineOn(provider, engine, !input.engine);
  const pending = pendingWork(ctx);
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[]; prompt?: string }>>();
  const speechPrice = (text: string, voice: QwenVoice | null | undefined) =>
    measuredOn(provider)
      ? measuredAudioEstimate(db, provider, "speech", { text }, engine)
      : priced(provider, () => falLinePrice(ctx.projectId, text, voice));

  if (input.text !== undefined) {
    const text = input.text.trim();
    const found = input.character ? findFolderAsset(ctx.scan, input.character) : null;
    const character = found?.kind === "character" ? (found.entity.data as CharacterFile) : null;
    const shot = input.shot ? findFolderShot(ctx.scan, input.shot) : null;
    const target = input.cut ? "cut" : shot ? shot.shot.data.id : character ? character.name : "unassigned";
    const reason = !text
      ? "Speech text is empty."
      : input.cut && input.shot
        ? "Choose one destination: shot or cut."
        : input.shot && !shot
          ? SHOT_NOT_FOUND
          : input.character && !character
            ? `${input.character} is not a character in this project.`
            : character && !character.qwen_voice
              ? `${character.name} has no qwen_voice in character.json. Choose a stock voice from list_voices, or design one with generate_voice.`
              : !character && !ctx.scan.project?.narrator
                ? "The project has no narrator in valryn.json. Name a character, or set narrator to a voice from list_voices."
                : null;
    if (reason) {
      plan.push({ target, status: "failed", reason });
    } else {
      const item: GenerationItemResult = {
        target,
        status: "queued",
        prompt: text,
        estimate_usd: speechPrice(text, character ? character.qwen_voice : ctx.scan.project?.narrator),
      };
      plan.push(item);
      enqueue.set(item, async () => ({
        job_ids: [
          enqueueAudioTts({
            projectId: ctx.projectId,
            text,
            notify: false,
            db,
            languageCode: input.language,
            engine,
            ...(character ? { assetId: character.id } : {}),
            ...(shot ? { shotId: shot.shot.data.id } : {}),
            // Narration for the cut lands in cut/audio/; a line for a shot in its audio/; a character's line in their own audio/; the narrator's is unassigned.
            folder: input.cut
              ? { target_id: null, target_kind: null, subfolder: "cut", role: "speech" }
              : shot
                ? { target_id: shot.shot.data.id, target_kind: "shot", subfolder: "audio", role: "speech" }
                : character
                  ? { target_id: character.id, target_kind: "character", subfolder: "audio", role: "speech" }
                  : { target_id: null, target_kind: null, subfolder: "audio", role: "speech" },
          }).jobId,
        ],
      }));
    }
  }

  const named = new Set<string>();
  for (const target of input.shots ?? []) {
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
    const dialogue = found.shot.data.dialogue ?? [];
    if (dialogue.length !== 1) {
      plan.push({
        target,
        status: "failed",
        reason: dialogue.length
          ? "The shot has more than one line; voice lines one at a time with text and a voice."
          : "The shot has no dialogue.",
      });
      continue;
    }
    const line = dialogue[0];
    const speaker = findFolderAsset(ctx.scan, line.speaker);
    const character = speaker?.kind === "character" ? (speaker.entity.data as CharacterFile) : undefined;
    const voiceId = characterVoiceId(character);
    if (!character || !voiceId) {
      plan.push({
        target,
        status: "failed",
        reason: `${line.speaker} has no qwen_voice in character.json. Choose a stock voice from list_voices, or design one with generate_voice.`,
      });
      continue;
    }

    if (!input.queue_behind && pending.has(`${found.shot.data.id}:speech`)) {
      plan.push({ target, status: "skipped", reason: "Speech for this shot is already queued.", hint: QUEUE_BEHIND_HINT });
      continue;
    }
    const same = found.shot.media.some((item) => {
      const settings = item.sidecar?.settings as { voice_id?: string } | undefined;
      return item.kind === "audio" && item.sidecar?.prompt === line.text && settings?.voice_id === voiceId;
    });
    if (same && !input.rerender) {
      plan.push({ target, status: "skipped", reason: "Speech for this line and voice already exists.", hint: RERENDER_HINT });
      continue;
    }
    const item: GenerationItemResult = {
      target,
      status: "queued",
      prompt: line.text,
      estimate_usd: speechPrice(line.text, character.qwen_voice),
    };
    plan.push(item);
    enqueue.set(item, async () => ({
      job_ids: [
        enqueueAudioTts({
          projectId: ctx.projectId,
          assetId: character.id,
          text: line.text,
          notify: false,
          db,
          languageCode: line.language,
          engine,
          folder: { target_id: found.shot.data.id, target_kind: "shot", subfolder: "audio", role: "speech" },
        }).jobId,
      ],
    }));
  }
  return { ...(await run(ctx, input, plan, enqueue)), engine: engine ?? "qwen" };
}

async function generateAudioNow(
  project: string,
  kind: "music" | "sfx",
  input: SpendOptions & {
    prompt: string;
    duration_s?: number;
    seed?: number;
    lyrics?: string;
    instrumental?: boolean;
    shot_id?: string;
    scene_id?: string;
    source_take_id?: string;
    cut?: boolean;
    /** Music: ace (ACE Music Flash) or yue2 on a ComfyUI provider. Omitted: the project's music_engine, else ace; FAL renders Lyria 3.5. */
    engine?: MusicEngine;
  },
  db: Database.Database = getDb(),
): Promise<GenerationBatchResult> {
  const ctx = await folderContext(project, db);
  const provider = getRememberedProvider(db).provider;
  refuseOnRunningHub(provider);
  if (kind === "sfx" && input.engine) throw refused("engine applies to music only.");
  // A call that names no engine makes music with the project's own (valryn.json music_engine), never a silent default.
  const engine = kind === "music" ? (input.engine ?? ctx.scan.project?.music_engine) : undefined;
  if (kind === "music") refuseMusicEngineOn(provider, engine, !input.engine);
  if (kind === "sfx") await assertFoleyWeights(db);
  const shot = input.shot_id ? findFolderShot(ctx.scan, input.shot_id)?.shot : undefined;
  if (input.shot_id && !shot) throw notFound("Shot not found in this project.");
  // A shot may be named by its folder; jobs and sidecars are matched and queued by its id.
  const shotId = shot?.data.id;
  if (input.scene_id && !ctx.scan.scenes.some((scene) => scene.data.id === input.scene_id))
    throw notFound("Scene not found in this project.");
  if (input.cut && (input.shot_id || input.scene_id)) throw refused("Choose one destination: shot_id, scene_id or cut.");
  const target = input.shot_id ?? input.scene_id ?? (input.cut ? "cut" : "unassigned");
  let sourcePath: string | null = null;
  if (input.source_take_id) {
    sourcePath = await audioSourceTakePath(ctx.projectId, input.source_take_id, db);
  }
  const plan: GenerationItemResult[] = [];
  const enqueue = new Map<GenerationItemResult, () => Promise<{ job_ids: string[] }>>();
  const duration = input.duration_s ?? (input.source_take_id ? undefined : AUDIO_GENERATION[kind].defaultDuration);
  const instrumental = input.instrumental ?? !input.lyrics?.trim();
  const structure = (lyrics: string | undefined) => lyrics ?? "";
  // Music from a model the provider no longer fixes (MiniMax Music 3 on Local or FAL) is not the same work.
  const musicModel = provider === "fal" ? FAL_ENDPOINTS.audioMusic : musicModelId(engine);
  // Different providers fix different models, so their audio is never the same work.
  const matches = (params: any) =>
    params.audio_kind === kind &&
    params.prompt === input.prompt &&
    (params.routing?.provider ?? params.provider) === provider &&
    (kind !== "music" || (params.routing?.model_id ?? params.model_id ?? params.model) === musicModel) &&
    // On a ComfyUI provider, sound effects from another model (MMAudio, before Foley replaced it) are not the same work.
    (kind !== "sfx" || provider === "fal" || (params.routing?.model_id ?? params.model_id ?? params.model) === HUNYUAN_FOLEY_MODEL) &&
    (params.source_video_path ?? null) === sourcePath &&
    (params.shot_id ?? null) === (shotId ?? null) &&
    (params.scene_id ?? null) === (input.scene_id ?? null) &&
    (params.folder ? params.folder.subfolder === "cut" : false) === Boolean(input.cut) &&
    (duration === undefined || params.duration_s === duration) &&
    (kind !== "music" ||
      (instrumental
        ? params.instrumental === true && structure(params.lyrics) === structure(input.lyrics?.trim())
        : params.instrumental === false && (params.lyrics ?? "") === (input.lyrics ?? ""))) &&
    (input.seed === undefined || params.seed === input.seed);
  const pending = db
    .prepare(`SELECT params_json FROM jobs WHERE project_id = ? AND type = 'audio_generate' AND status IN ('queued','running')`)
    .all(ctx.projectId) as Array<{ params_json: string }>;
  if (!input.queue_behind && pending.some((row) => matches(JSON.parse(row.params_json)))) {
    plan.push({ target, status: "skipped", reason: "Matching audio is already queued.", hint: QUEUE_BEHIND_HINT });
  } else {
    const scopePrefix = shot
      ? shot.path + "/audio/"
      : input.scene_id
        ? ctx.scan.scenes.find((scene) => scene.data.id === input.scene_id)!.path + "/audio/"
        : input.cut
          ? "cut/audio/"
          : "unassigned/audio/";
    const exists = allMedia(ctx.scan).some(
      (media) =>
        media.path.startsWith(scopePrefix) &&
        media.sidecar?.role === kind &&
        matches({
          ...media.sidecar.settings,
          duration_s: media.sidecar.settings?.requested_duration_s ?? media.sidecar.settings?.duration_s,
          prompt: media.sidecar.prompt,
          audio_kind: kind,
          seed: media.sidecar.seed,
          shot_id: shotId,
          scene_id: input.scene_id,
          folder: input.cut ? { subfolder: "cut" } : undefined,
          provider: media.sidecar.provider,
          model: media.sidecar.model,
        }),
    );
    if (exists && !input.rerender) plan.push({ target, status: "skipped", reason: "Matching audio already exists.", hint: RERENDER_HINT });
    else {
      const item: GenerationItemResult = {
        target,
        status: "queued",
        prompt: input.prompt,
        estimate_usd:
          provider === "modal"
            ? duration === undefined
              ? null
              : measuredAudioEstimate(db, "modal", kind, { duration_s: duration }, undefined, engine)
            : priced(provider, () => (duration === undefined ? null : estimateFalAudioCost(kind, duration, sourcePath !== null).totalUsd)),
      };
      plan.push(item);
      enqueue.set(item, async () => ({
        job_ids: [
          (
            await enqueueGeneratedAudio({
              projectId: ctx.projectId,
              kind,
              prompt: input.prompt,
              durationS: input.duration_s,
              seed: input.seed,
              lyrics: input.lyrics,
              instrumental: input.instrumental,
              shotId,
              sceneId: input.scene_id,
              cut: input.cut,
              sourceTakeId: input.source_take_id,
              ...(kind === "music" && provider !== "fal" ? { engine: engine ?? "ace", engineFromProject: !input.engine } : {}),
              notify: false,
              db,
            })
          ).jobId,
        ],
      }));
    }
  }
  const result = await run(ctx, input, plan, enqueue);
  return kind === "music" ? { ...result, engine: provider === "fal" ? "lyria" : (engine ?? "ace") } : result;
}

export const generateVoice = onePerProject(generateVoiceNow);

export const generateSpeech = onePerProject(generateSpeechNow);

export const generateAudio = onePerProject(generateAudioNow);
