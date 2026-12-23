import Database from "better-sqlite3";
import { FOLEY_DURATION_RANGE_S } from "../../../media/dims";
import { estimateFalAudioCost, estimateFalTtsCost } from "../../../providers/fal-cost";
import { ACE_MUSIC_MODEL, AUDIO_GENERATION, HUNYUAN_FOLEY_MODEL, type MusicEngine, type SpeechEngine } from "../../../providers/fixtures";
import { ACE_MUSIC_CHECKPOINT, buildAceMusicFlashGraph } from "../../comfy/graphs/ace_music_flash";
import { BREEZE_TTS_FOLDER, buildBreezeTtsGraph } from "../../comfy/graphs/breeze_tts";
import { buildDrama3TtsGraph, DRAMA3_TTS_FOLDER } from "../../comfy/graphs/drama3_tts";
import { buildDrama3W4A8TtsGraph, DRAMA3_W4A8_MODEL } from "../../comfy/graphs/drama3_w4a8_tts";
import { buildHunyuanFoleyGraph, FOLEY_MODEL_FILE } from "../../comfy/graphs/hunyuan_foley";
import { buildQwenTtsGraph, QWEN_TTS_CLONE_MODEL, QWEN_TTS_DESIGN_MODEL } from "../../comfy/graphs/qwen_tts";
import { buildYuE2Graph, buildYuE2PlanGraph, YUE2_CHECKPOINT } from "../../comfy/graphs/yue2";
import { getProject } from "../../db/accessors/projects";
import { notFound, refused } from "../../errors";
import { resolveProjectMediaPath } from "../../media/paths";
import { probeVideoAsync } from "../../media/probe";
import type { FolderJobTarget } from "../../project-fs/land";
import { projectModel } from "../../project-fs/model";
import { getAsset } from "../../project/assets";
import { getShot } from "../../project/shots";
import { computeFileFingerprint } from "../../prompt/snapshot";
import { resolveOperationRouting, type RoutingSnapshot } from "../../providers/routing";
import { hasFalEmbedding } from "../../voices/fal-embedding";
import { type ResolvedVoice, resolveVoice } from "../../voices/resolve";
import { VOICE_LANGUAGES, type VoiceLanguage, voicePassage } from "../../voices/stock";
import { MODAL_INSTRUMENTAL_REFUSAL } from "../yue2-instrumental";
import { queueJob } from "./reserve";

/* Speech, designed voices, music and sound effects. */

/** A video of this project by id, project-relative path, or stored path. */
export async function audioSourceTakePath(projectId: string, takeId: string, db: Database.Database): Promise<string> {
  const model = projectModel(projectId, db);
  const matches = (model?.generations ?? []).filter(
    (media) => media.media_kind === "video" && (media.id === takeId || media.path === takeId || media.file_path === takeId),
  );
  if (matches.length === 1) return matches[0].file_path;
  if (matches.length > 1) throw refused("Source take id is ambiguous; use its project-relative path.");
  throw notFound("Source take not found in this project.");
}

/** Lyrics made only of bracketed section tags, one or more, separated by white space. */
const SECTION_TAGS_ONLY = /^(\[[^[\]\n]{1,40}\]\s*)+$/;

/** Lyria 3.5 on FAL has one input, the prompt: lyrics and section tags are written there, never sent beside it. */
export const FAL_MUSIC_LYRICS_REFUSAL =
  "On FAL.AI, Lyria 3.5 takes only a prompt: write the lyrics, structure and length in the prompt and leave lyrics empty, or render on Local or Modal.";

/** Music/SFX use their explicit FAL connection, just like speech; never a provider fallback. */
export async function enqueueGeneratedAudio(opts: {
  projectId: string;
  kind: "music" | "sfx";
  prompt: string;
  lyrics?: string;
  instrumental?: boolean;
  durationS?: number;
  seed?: number;
  shotId?: string | null;
  sceneId?: string | null;
  /** Land in cut/audio/: score that runs across scenes. */
  cut?: boolean;
  sourceTakeId?: string;
  /** Music on a ComfyUI provider: ACE Music Flash when omitted, or YuE2. FAL refuses a named engine. */
  engine?: MusicEngine;
  /** The engine is the project's music_engine in valryn.json, for a refusal's words. */
  engineFromProject?: boolean;
  notify: boolean;
  db: Database.Database;
}): Promise<{ jobId: string; routing: RoutingSnapshot; estimateUsd: number | null }> {
  const { db } = opts;
  if (!getProject(opts.projectId, db)) throw notFound("Project not found.");
  if (opts.kind !== "music" && opts.kind !== "sfx") throw refused("Choose music or sfx.");
  if (typeof opts.prompt !== "string" || !opts.prompt.trim()) throw refused("Audio prompt is required.");
  if ([opts.shotId, opts.sceneId, opts.cut].filter(Boolean).length > 1)
    throw refused("Choose one destination: a shot, a scene or the cut.");
  const model = projectModel(opts.projectId, db);
  if (opts.shotId && !model?.shots.some((shot) => shot.id === opts.shotId)) throw notFound("Shot not found in this project.");
  if (opts.sceneId && !model?.scenes.some((scene) => scene.id === opts.sceneId)) throw notFound("Scene not found in this project.");
  const config = AUDIO_GENERATION[opts.kind];
  if (opts.seed !== undefined && (!Number.isSafeInteger(opts.seed) || opts.seed < 0 || opts.seed > config.maxSeed))
    throw refused(`Seed must be 0–${config.maxSeed}.`);
  if (opts.sourceTakeId && opts.kind !== "sfx") throw refused("Only SFX accepts a source take.");
  if (opts.kind === "sfx" && (opts.lyrics !== undefined || opts.instrumental !== undefined || opts.engine !== undefined))
    throw refused("Lyrics, instrumental mode and a music engine apply to music only.");
  if (opts.lyrics !== undefined && typeof opts.lyrics !== "string") throw refused("Lyrics must be text.");
  if (opts.instrumental !== undefined && typeof opts.instrumental !== "boolean") throw refused("Instrumental must be boolean.");
  // An instrumental may carry section tags alone ([Intro] [Build] [Outro]): they shape a longer piece without words.
  const structure = opts.instrumental === true ? opts.lyrics?.trim() || undefined : undefined;
  if (structure && !SECTION_TAGS_ONLY.test(structure))
    throw refused(
      "Instrumental lyrics may hold only section tags, such as [Intro] [Build] [Outro]; for sung words, leave instrumental off.",
    );
  const instrumental = opts.kind === "music" ? (opts.instrumental ?? !opts.lyrics?.trim()) : undefined;
  let sourcePath: string | undefined;
  let sourceHash: string | undefined;
  let sourceDuration: number | undefined;
  if (opts.sourceTakeId) {
    const source = await audioSourceTakePath(opts.projectId, opts.sourceTakeId, db);
    const absolute = resolveProjectMediaPath(source, opts.projectId);
    if (!absolute) throw refused("Source take leaves this project.");
    const probe = await probeVideoAsync(absolute);
    if (!probe.duration_s) throw refused("Source take duration is unavailable.");
    sourceDuration = probe.duration_s;
    sourcePath = source;
    sourceHash = computeFileFingerprint(absolute) ?? undefined;
    if (!sourceHash) throw new Error("Could not fingerprint the source take.");
  }
  const routing = resolveOperationRouting(
    "audio_generate",
    { audioKind: opts.kind, sourcePath, musicEngine: opts.engine, musicEngineFromProject: opts.engineFromProject },
    db,
  );
  // Foley's own range on a ComfyUI provider; FAL's endpoint's otherwise.
  const foley = routing.model_id === HUNYUAN_FOLEY_MODEL;
  const duration = opts.durationS ?? sourceDuration ?? config.defaultDuration;
  const [minimum, maximum] = foley ? FOLEY_DURATION_RANGE_S : config.fixture.supportedParams.durationRangeS!;
  if (!Number.isFinite(duration) || duration < minimum || duration > maximum)
    throw refused(`Duration must be ${minimum}–${maximum} seconds.`);
  if (sourceDuration !== undefined && duration > sourceDuration + 0.001)
    throw refused("Synchronized SFX duration exceeds the source take.");
  const seed = opts.seed ?? Math.floor(Math.random() * (Math.min(config.maxSeed, 1_000_000_000) + 1));
  const local = routing.provider !== "fal";
  // Lyria has nowhere to put lyrics or section tags beside its prompt, so they are refused rather than dropped.
  if (!local && opts.kind === "music" && opts.lyrics?.trim()) throw refused(FAL_MUSIC_LYRICS_REFUSAL);
  const lyrics = opts.kind !== "music" ? undefined : instrumental ? (structure ?? "") : (opts.lyrics ?? "");
  // Modal is priced by queueJob from measured history; Local is free.
  const cost =
    routing.provider === "modal"
      ? null
      : local
        ? { totalUsd: 0, breakdown: "Local compute" }
        : estimateFalAudioCost(opts.kind, duration, Boolean(sourcePath));
  /*
    ACE Music Flash reads empty lyrics as an instrumental, in one prompt.
    YuE2 sings whatever its planned score puts in the Vocal voice, lyrics or none, so an
    instrumental queues the planner alone; the worker moves the Vocal notes to Ins, as
    YuE2's own instrumental workflow does, and renders from that score (yue2-score.ts).
  */
  const ace = local && opts.kind === "music" && routing.model_id === ACE_MUSIC_MODEL;
  const yue2Instrumental = local && !ace && opts.kind === "music" && instrumental === true;
  if (yue2Instrumental && routing.provider === "modal") throw refused(MODAL_INSTRUMENTAL_REFUSAL);
  const comfy = !local
    ? null
    : ace
      ? {
          promptGraph: buildAceMusicFlashGraph({ caption: opts.prompt, lyrics: lyrics!, duration, seed }),
          checkpoint: ACE_MUSIC_CHECKPOINT,
        }
      : opts.kind === "music"
        ? {
            promptGraph: yue2Instrumental
              ? buildYuE2PlanGraph({ style: opts.prompt, lyrics: lyrics!, seed })
              : buildYuE2Graph({ style: opts.prompt, lyrics: lyrics!, duration, seed }),
            checkpoint: YUE2_CHECKPOINT,
            ...(yue2Instrumental ? { yue2_instrumental: true } : {}),
          }
        : {
            promptGraph: buildHunyuanFoleyGraph({ prompt: opts.prompt, duration, seed, sourceVideoPath: sourcePath }),
            checkpoint: FOLEY_MODEL_FILE,
          };

  const backend_id = routing.connection_id === "fal-default" ? null : routing.connection_id || null;
  const jobId = queueJob(
    {
      project_id: opts.projectId,
      type: "audio_generate",
      backend_id,
      params: {
        routing,
        model_id: routing.model_id,
        audio_kind: opts.kind,
        prompt: opts.prompt,
        duration_s: duration,
        requested_duration_s: duration,
        seed,
        ...(opts.kind === "music" ? { lyrics, instrumental, ...(local ? { engine: ace ? "ace" : "yue2" } : {}) } : {}),
        shot_id: opts.shotId ?? null,
        scene_id: opts.sceneId ?? null,
        folder: opts.cut
          ? { target_id: null, target_kind: null, subfolder: "cut", role: opts.kind }
          : {
              target_id: opts.shotId ?? opts.sceneId ?? null,
              target_kind: opts.shotId ? "shot" : opts.sceneId ? "scene" : null,
              subfolder: "audio",
              role: opts.kind,
            },
        ...(sourcePath
          ? {
              source_video_path: sourcePath,
              reference_video_paths: [sourcePath],
              reference_fingerprints: [{ file_path: sourcePath, fingerprint: sourceHash }],
            }
          : {}),
        ...(cost ? { cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } } : {}),
        ...(comfy ?? {}),
      },
    },
    db,
    { notify: opts.notify },
  );
  const queued = db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(jobId) as { params_json: string } | undefined;
  return { jobId, routing, estimateUsd: queued ? (JSON.parse(queued.params_json).cost?.estimated_usd ?? null) : (cost?.totalUsd ?? null) };
}

/**
 * A line on FAL: its characters, priced, unless its voice has not been cloned
 * there yet. The clone runs first and FAL does not price it, so the line's
 * cost is then unknown and needs the caller's consent.
 */
export function falSpeechCost(text: string, voice: ResolvedVoice): { totalUsd: number | null; breakdown: string } {
  const cost = estimateFalTtsCost(text.length);
  return hasFalEmbedding(voice) ? cost : { totalUsd: null, breakdown: `${cost.breakdown}, plus an unpriced first clone of this voice` };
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
  const refuse = (message: string, status = 400): never => {
    throw Object.assign(new Error(message), { status });
  };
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
  const voiceRef = asset ? (asset.qwen_voice ?? null) : (getProject(opts.projectId, opts.db)?.narrator ?? null);
  if (!voiceRef) refuse(asset ? `Give ${asset.name} a voice first` : "Choose the project's narrator first");
  const voice = resolveVoice(opts.projectId, voiceRef!);
  if (typeof voice === "string") refuse(voice);
  const resolved = voice as ResolvedVoice;

  const routing = resolveOperationRouting("audio_tts", { speechEngine: opts.engine }, opts.db);
  const folder =
    opts.folder ??
    (opts.shotId
      ? { target_id: opts.shotId, target_kind: "shot", subfolder: "audio", role: "speech" }
      : asset
        ? { target_id: asset.id, target_kind: "character", subfolder: "audio", role: "speech" }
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
    ...(projectSample
      ? {
          reference_audio_paths: [projectSample],
          reference_fingerprints: [{ file_path: projectSample, fingerprint: resolved.fingerprint }],
        }
      : {}),
    // Speech for a shot goes to its audio/; a character's own line to theirs; anything else to unassigned/.
    folder,
    model_id: routing.model_id,
  };
  if (routing.provider === "fal") {
    const cost = falSpeechCost(text, resolved);
    const jobId = queueJob(
      {
        project_id: opts.projectId,
        type: "audio_tts",
        backend_id: routing.connection_id || null,
        params: { ...common, cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
      },
      opts.db,
      { notify: opts.notify },
    );
    return { jobId, routing };
  }
  const jobId = queueJob(
    {
      project_id: opts.projectId,
      type: "audio_tts",
      backend_id: routing.connection_id || null,
      params: {
        ...common,
        // Modal is priced by queueJob from measured history; Local is free.
        ...(routing.provider === "local" ? { cost: { estimated_usd: 0, details: "Local compute" } } : {}),
        // Drama 3 is its W4A8 build on Local and Fish Audio's own FP8 checkpoint on Modal and RunningHub.
        ...(opts.engine === "drama" && routing.provider === "local"
          ? {
              promptGraph: buildDrama3W4A8TtsGraph({ text, referenceAudioPath: resolved.input, referenceText: resolved.transcript, seed }),
              checkpoint: DRAMA3_W4A8_MODEL,
            }
          : opts.engine === "drama"
            ? {
                promptGraph: buildDrama3TtsGraph({ text, referenceAudioPath: resolved.input, referenceText: resolved.transcript, seed }),
                checkpoint: DRAMA3_TTS_FOLDER,
              }
            : opts.engine === "breeze"
              ? {
                  promptGraph: buildBreezeTtsGraph({
                    mode: "clone",
                    text,
                    referenceAudioPath: resolved.input,
                    referenceText: resolved.transcript,
                    seed,
                  }),
                  checkpoint: BREEZE_TTS_FOLDER,
                }
              : {
                  promptGraph: buildQwenTtsGraph({
                    mode: "clone",
                    text,
                    referenceAudioPath: resolved.input,
                    referenceText: resolved.transcript,
                    language: opts.languageCode,
                    seed,
                  }),
                  checkpoint: QWEN_TTS_CLONE_MODEL,
                }),
        seed,
      },
    },
    opts.db,
    { notify: opts.notify },
  );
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
  sex?: "male" | "female" | string;
  age?: string;
  seed?: number;
  /** breeze: Breeze TTS 2 on any ComfyUI provider (not FAL); default Qwen3-TTS. */
  engine?: SpeechEngine;
  notify: boolean;
  db: Database.Database;
}): { jobId: string; routing: RoutingSnapshot } {
  const refuse = (message: string): never => {
    throw Object.assign(new Error(message), { status: 400 });
  };
  if (opts.engine === "drama")
    refuse("Drama 3 clones a voice but designs none. Design it with Qwen3-TTS or Breeze TTS 2, then speak its lines with Drama 3.");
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
    const jobId = queueJob(
      {
        project_id: opts.projectId,
        type: "audio_tts",
        backend_id: routing.connection_id || null,
        params: { ...common, cost: { estimated_usd: cost.totalUsd, details: cost.breakdown } },
      },
      opts.db,
      { notify: opts.notify },
    );
    return { jobId, routing };
  }
  const jobId = queueJob(
    {
      project_id: opts.projectId,
      type: "audio_tts",
      backend_id: routing.connection_id || null,
      params: {
        ...common,
        ...(routing.provider === "local" ? { cost: { estimated_usd: 0, details: "Local compute" } } : {}),
        ...(opts.engine === "breeze"
          ? { promptGraph: buildBreezeTtsGraph({ mode: "design", text, description, seed }), checkpoint: BREEZE_TTS_FOLDER }
          : {
              promptGraph: buildQwenTtsGraph({ mode: "design", text, description, language: opts.language, seed }),
              checkpoint: QWEN_TTS_DESIGN_MODEL,
            }),
        seed,
      },
    },
    opts.db,
    { notify: opts.notify },
  );
  return { jobId, routing };
}
