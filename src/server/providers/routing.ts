import Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { getBackend, getBackendByKind } from "../db/accessors/backends";
import { resolveFalApiKey } from "../fal/client";
import { isRunningHubConfigured, listProviders, type ProviderKind } from "./connections";
import { getRememberedProvider } from "./selection";
import { falWorkflowEndpoint, getWorkflowPlugin, workflowRunsOn } from "../workflows/plugins";
import {
  QWEN_TTS_MODEL,
  FAL_ENDPOINTS,
  COMFY_MUSIC_ENGINES,
  musicModelId,
  type MusicEngine,
  QWEN_STILLS_MODEL,
  QWEN_STILLS_TURBO_MODEL,
  H3_MODEL,
  H3_TURBO_MODEL,
  AUK_ENHANCE_MODEL,
  HUNYUAN_FOLEY_MODEL,
  COMFY_SPEECH_ENGINES,
  type SpeechEngine,
  WHISPER_MODEL,
  FACE_CHECK_MODEL,
  FACE_FIX_MODEL,
  BIREFNET_MODEL,
  HYPERFRAMES_MODEL,
  PROTEUS_MODEL,
} from "../../providers/fixtures";

export type OperationKind =
  | "image_generate"
  | "video_generate"
  | "video_matte"
  | "motion_render"
  | "video_upscale"
  | "assemble"
  | "audio_tts"
  | "audio_generate"
  | "audio_enhance"
  | "audio_transcribe"
  | "face_check"
  | "face_fix";

export interface RoutingSnapshot {
  schema_version: number;
  provider: ProviderKind;
  connection_id?: string;
  model_id: string;
  /** A video workflow plugin chosen instead of the provider's built-in model. */
  workflow_id?: string;
  test_policy?: string;
}

export interface OperationalState {
  ready: boolean;
  paused: boolean;
  reason?: string;
}

export {
  formatCheckAge,
  isModalConfigured,
  isRunningHubConfigured,
  listProviders,
  type ProviderInfo,
  type ProviderKind,
  type ProviderStatus,
  type RememberedProvider,
} from "./connections";
export { getProviderModelLabel, getRememberedProvider, setRememberedProvider } from "./selection";

/**
 * RunningHub renders Valryn's stills (Qwen Image), takes (MiniMax H3) and
 * speech (Qwen3-TTS, Breeze TTS 2, Drama 3), the work tested there; music, sound and
 * cutouts are refused, never sent to another provider in its place.
 */
export const RUNNINGHUB_REFUSAL =
  "RunningHub renders stills, video and speech only. Music and sound effects run on Local, Modal or FAL.AI, and cutouts on Local or FAL.AI. Choose one of those and ask again.";

export function refuseOnRunningHub(provider: string | null | undefined): void {
  if (provider === "runninghub") throw Object.assign(new Error(RUNNINGHUB_REFUSAL), { status: 409, statusCode: 409 });
}

/**
 * The music engine's refusals on a provider, before anything is queued: FAL
 * renders Lyria 3.5 and runs neither ComfyUI engine, so a named engine is
 * refused there rather than dropped. `fromProject`
 * says the engine is the project's music_engine in valryn.json.
 */
export function refuseMusicEngineOn(provider: string, engine: MusicEngine | undefined, fromProject = false): void {
  const refuse = (message: string) => {
    throw Object.assign(new Error(message), { status: 409, statusCode: 409 });
  };
  if (provider === "fal" && engine) {
    refuse(
      fromProject
        ? `This project makes music with ${engine} (${COMFY_MUSIC_ENGINES[engine].name}, music_engine in valryn.json), which runs on Local or Modal, not on FAL.AI, where music is Lyria 3.5. Select Local, or name engine for this call.`
        : `engine ${engine} (${COMFY_MUSIC_ENGINES[engine].name}) runs on Local or Modal, not on FAL.AI, where music is Lyria 3.5. Select Local, or drop engine.`,
    );
  }
}

/** The provider and connection a request names, else the remembered one. */
function chooseProvider(
  opts: { provider?: ProviderKind; connection_id?: string },
  providers: ReturnType<typeof listProviders>,
  db: Database.Database,
): { provider: ProviderKind; connection_id: string } {
  if (opts.provider) {
    const match = providers.find((p) => p.provider === opts.provider);
    return {
      provider: opts.provider,
      connection_id: opts.connection_id || match?.id || (opts.provider === "fal" ? "fal-default" : `${opts.provider}-default`),
    };
  }
  if (opts.connection_id) {
    // A connection that is not configured names no provider; guessing one from its id would price and route it wrongly.
    const match = providers.find((p) => p.id === opts.connection_id);
    if (!match) throw Object.assign(new Error(`Unknown connection ${opts.connection_id}. Choose a configured provider.`), { status: 409 });
    return { provider: match.provider, connection_id: match.id };
  }
  return getRememberedProvider(db);
}

/** A provider's display name, or a 409 saying why it cannot take work now. */
function refuseUnlessReady(provider: ProviderKind, providers: ReturnType<typeof listProviders>): string {
  const providerItem = providers.find((p) => p.provider === provider);
  const status = providerItem?.status || "not_setup";
  const name =
    providerItem?.name ||
    (provider === "fal" ? "FAL.AI" : provider === "modal" ? "Modal" : provider === "runninghub" ? "RunningHub" : "Local");
  const refuse = (message: string) => Object.assign(new Error(message), { status: 409, statusCode: 409 });
  if (status === "not_setup") throw refuse(`${name} isn't set up: Configure it in Settings`);
  if (status === "not_tested") throw refuse(`${name} is not tested: Test this connection in Settings`);
  if (status === "unavailable") throw refuse(`${name} is unavailable: ${providerItem?.statusDetail || "Last test failed"}`);
  return name;
}

/**
 * Turbo is a ComfyUI build of a built-in model (H3's LoRAs, Qwen Image's Turbo
 * checkpoint): refused on FAL and with a workflow plugin, never quietly dropped.
 * The one refusal every caller (routing, the generation ops, estimate) sends.
 */
export function refuseTurbo(turbo: boolean | undefined, provider: string, workflow?: string | null): void {
  if (turbo && (workflow || provider === "fal")) {
    throw Object.assign(
      new Error(
        "Turbo renders MiniMax H3 video and Qwen Image stills on Local, Modal or RunningHub only, not on FAL or with a workflow plugin.",
      ),
      { status: 400 },
    );
  }
}

export function resolveGenerationRouting(
  opts: {
    kind: "image" | "video";
    mode?: string;
    referenceCount?: number;
    isRefMode?: boolean;
    provider?: ProviderKind;
    connection_id?: string;
    /** A workflow plugin id of this kind; omitted for the built-in model. */
    workflow?: string | null;
    /** Video: MiniMax H3 with the Turbo LoRAs. Image: Qwen Image 2.1 Turbo. Not on FAL. */
    turbo?: boolean;
  },
  db?: Database.Database,
): RoutingSnapshot {
  const targetDb = db || getDb();
  const providers = listProviders(targetDb);
  const { provider, connection_id } = chooseProvider(opts, providers, targetDb);
  refuseTurbo(opts.turbo, provider, opts.workflow);

  const name = refuseUnlessReady(provider, providers);

  if (opts.workflow) {
    // A chosen workflow renders or the request is refused: never the built-in model instead.
    const plugin = getWorkflowPlugin(opts.workflow);
    if (!plugin)
      throw Object.assign(new Error(`No valid workflow plugin '${opts.workflow}'. Check Settings, config/workflows or data/workflows.`), {
        status: 404,
      });
    if (plugin.kind !== opts.kind)
      throw Object.assign(
        new Error(
          `${plugin.name} renders ${plugin.kind === "image" ? "stills" : "video"}, not ${opts.kind === "image" ? "stills" : "video"}.`,
        ),
        { status: 400 },
      );
    if (!workflowRunsOn(plugin, provider)) {
      const where = plugin.runtime.type === "fal" ? "FAL" : "Local, Modal or RunningHub";
      throw Object.assign(new Error(`${plugin.name} runs on ${where}, not ${name}.`), { status: 409, statusCode: 409 });
    }
    const model_id =
      plugin.runtime.type === "fal" ? falWorkflowEndpoint(plugin, opts.isRefMode ? "Ref2VA" : opts.mode).endpoint : `workflow:${plugin.id}`;
    return { schema_version: 2, provider, connection_id, model_id, workflow_id: plugin.id };
  }

  if (opts.kind === "image") {
    let model_id = FAL_ENDPOINTS.imageTextToImage;
    if (provider === "fal") {
      const refCount = opts.referenceCount ?? 0;
      model_id = refCount > 0 ? FAL_ENDPOINTS.imageEdit : FAL_ENDPOINTS.imageTextToImage;
    } else {
      model_id = opts.turbo ? QWEN_STILLS_TURBO_MODEL : QWEN_STILLS_MODEL;
    }

    return {
      schema_version: 2,
      provider,
      connection_id,
      model_id,
    };
  }

  // Video
  let model_id = FAL_ENDPOINTS.videoReference;
  if (provider === "fal") {
    // MiniMax H3 on FAL has one endpoint per input kind; the mode picks it.
    const isRef = opts.mode === "Ref2VA" || opts.isRefMode;
    model_id = isRef ? FAL_ENDPOINTS.videoReference : opts.mode === "T2VA" ? FAL_ENDPOINTS.videoText : FAL_ENDPOINTS.videoFrames;
  } else {
    model_id = opts.turbo ? H3_TURBO_MODEL : H3_MODEL;
  }

  return {
    schema_version: 2,
    provider,
    connection_id,
    model_id,
  };
}

/**
 * Resolves routing for non-generation operations.
 */
export function resolveOperationRouting(
  operation: OperationKind,
  options?: {
    mode?: string;
    shotId?: string;
    isRefMode?: boolean;
    referenceCount?: number;
    provider?: ProviderKind;
    connection_id?: string;
    audioKind?: "speech" | "music" | "sfx";
    sourcePath?: string;
    workflow?: string | null;
    /** Speech only: Breeze TTS 2 or Drama 3 on the selected provider, which must run ComfyUI (not FAL). */
    speechEngine?: SpeechEngine;
    /** Music only: ACE Music Flash (default) or YuE2 on a ComfyUI provider; FAL refuses a named engine. */
    musicEngine?: MusicEngine;
    /** The music engine is the project's music_engine, for the refusal's words. */
    musicEngineFromProject?: boolean;
  },
  db?: Database.Database,
): RoutingSnapshot {
  const targetDb = db || getDb();
  const falBackend = getBackendByKind("fal", targetDb) || getBackend("fal-default", targetDb);
  const falConnectionId = falBackend?.id || "fal-default";

  const { provider: resolvedProvider, connection_id: resolvedConnectionId } = chooseProvider(
    options ?? {},
    listProviders(targetDb),
    targetDb,
  );

  switch (operation) {
    case "image_generate":
      return resolveGenerationRouting(
        {
          kind: "image",
          referenceCount: options?.referenceCount,
          provider: options?.provider,
          connection_id: options?.connection_id,
        },
        targetDb,
      );

    case "video_generate":
      return resolveGenerationRouting(
        {
          kind: "video",
          workflow: options?.workflow,
          mode: options?.mode,
          isRefMode: options?.isRefMode,
          provider: options?.provider,
          connection_id: options?.connection_id,
        },
        targetDb,
      );

    // BiRefNet: FAL's endpoint, or ComfyUI's own nodes on Local; Modal does not stage the weights yet, so it keeps its provider and the op refuses it.
    case "video_matte":
      refuseOnRunningHub(resolvedProvider);
      if (resolvedProvider === "fal") {
        return {
          schema_version: 2,
          provider: "fal",
          connection_id: resolvedConnectionId || falConnectionId,
          model_id: FAL_ENDPOINTS.backgroundRemoval,
        };
      }
      return { schema_version: 2, provider: resolvedProvider, connection_id: resolvedConnectionId, model_id: BIREFNET_MODEL };

    case "audio_tts": {
      // Breeze and Drama 3 run where their ComfyUI nodes are: every ComfyUI provider; FAL has neither endpoint.
      if (options?.speechEngine && options.speechEngine !== "qwen") {
        const engine = COMFY_SPEECH_ENGINES[options.speechEngine];
        if (resolvedProvider === "fal") {
          throw Object.assign(
            new Error(`${engine.name} runs on Local, Modal or RunningHub, not on FAL.AI. Choose one of them, or drop engine.`),
            { status: 400 },
          );
        }
        return { schema_version: 2, provider: resolvedProvider, connection_id: resolvedConnectionId, model_id: engine.model_id };
      }
      if (resolvedProvider === "fal") {
        return {
          schema_version: 2,
          provider: "fal",
          connection_id: resolvedConnectionId || falConnectionId,
          model_id: FAL_ENDPOINTS.audioTts,
        };
      }
      return {
        schema_version: 2,
        provider: resolvedProvider,
        connection_id: resolvedConnectionId,
        model_id: QWEN_TTS_MODEL,
      };
    }

    case "audio_generate": {
      refuseOnRunningHub(resolvedProvider);
      const isMusic = options?.audioKind === "music";
      if (isMusic) refuseMusicEngineOn(resolvedProvider, options?.musicEngine, options?.musicEngineFromProject);
      if (resolvedProvider === "fal") {
        const model_id = isMusic ? FAL_ENDPOINTS.audioMusic : options?.sourcePath ? FAL_ENDPOINTS.audioSyncSfx : FAL_ENDPOINTS.audioSfx;
        return {
          schema_version: 2,
          provider: "fal",
          connection_id: resolvedConnectionId || falConnectionId,
          model_id,
        };
      }
      return {
        schema_version: 2,
        provider: resolvedProvider,
        connection_id: resolvedConnectionId,
        // Sound effects on a ComfyUI provider are Hunyuan Video Foley, from text or from a take.
        model_id: isMusic ? musicModelId(options?.musicEngine) : HUNYUAN_FOLEY_MODEL,
      };
    }

    // Always on Local: AuK in ComfyUI on this computer, whatever provider the project's work is on; Modal and FAL do not run it.
    // The job names Local's connection like upscale does: the worker runs its graphs on that connection.
    case "audio_enhance":
      return {
        schema_version: 2,
        provider: "local",
        connection_id: chooseProvider({ provider: "local" }, listProviders(targetDb), targetDb).connection_id,
        model_id: AUK_ENHANCE_MODEL,
      };

    /*
      A transcript (Whisper) runs as an executable on this machine's CPU
      whatever provider is selected: it needs no GPU, so no selection rents a
      container or pays an endpoint for it. ComfyUI has no speech-to-text node.
    */
    case "audio_transcribe":
      return { schema_version: 2, provider: "local", model_id: WHISPER_MODEL };

    /*
      Faces: measured on this machine's CPU whatever provider is selected
      (face_check), and fixed on Local (face_fix), whose ComfyUI upscales a
      small face 2x with RTX VSR first. The job names Local's connection, like
      upscale, so the worker runs that graph there. Neither runs on FAL,
      Modal or RunningHub.
    */
    case "face_check":
      return { schema_version: 2, provider: "local", model_id: FACE_CHECK_MODEL };
    case "face_fix":
      return {
        schema_version: 2,
        provider: "local",
        connection_id: chooseProvider({ provider: "local" }, listProviders(targetDb), targetDb).connection_id,
        model_id: FACE_FIX_MODEL,
      };

    // Always on Local: Topaz Proteus on this computer, whatever provider the project's video is on.
    // The job names Local's connection like any call that names its provider.
    case "video_upscale":
      return {
        schema_version: 2,
        provider: "local",
        connection_id: chooseProvider({ provider: "local" }, listProviders(targetDb), targetDb).connection_id,
        model_id: PROTEUS_MODEL,
      };

    case "motion_render":
      return { schema_version: 2, provider: "local", model_id: HYPERFRAMES_MODEL };

    case "assemble":
      return {
        schema_version: 2,
        provider: "local",
        model_id: "ffmpeg/assemble",
      };

    default: {
      // Every kind is routed above; an unknown one is refused, never sent to a paid provider.
      const unknown: never = operation;
      throw new Error(`No routing for operation '${unknown}'.`);
    }
  }
}

/**
 * Derives the operational readiness of a queued job.
 * Note: Does NOT modify database columns or check constraints.
 * Queued jobs retain status = 'queued'.
 */
export function deriveJobOperationalState(
  job: {
    type: string;
    backend_id?: string | null;
    params_json?: string;
  },
  db?: Database.Database,
): OperationalState {
  // Local ffmpeg utility jobs run locally and do not consume paid GPU compute
  if (job.type === "assemble") {
    return { ready: true, paused: false };
  }

  const targetDb = db || getDb();

  let routing: RoutingSnapshot | undefined;
  if (job.params_json) {
    try {
      const parsed = JSON.parse(job.params_json);
      routing = parsed.routing;
    } catch {}
  }

  // 1. Pinned routing check
  if (routing) {
    if (routing.provider === "fal") {
      const falKey = resolveFalApiKey(targetDb);
      if (!falKey) {
        return {
          ready: false,
          paused: true,
          reason: "FAL API key is not configured in Settings — queue paused.",
        };
      }
    }

    if (routing.provider === "runninghub" && !isRunningHubConfigured(targetDb)) {
      return { ready: false, paused: true, reason: "RunningHub API key is not configured in Settings — queue paused." };
    }

    if (routing.provider === "modal") {
      const modalBackend = routing.connection_id ? getBackend(routing.connection_id, targetDb) : null;
      const isConfigured = Boolean(modalBackend && modalBackend.url && modalBackend.url.trim().length > 0);
      if (!isConfigured) {
        return {
          ready: false,
          paused: true,
          reason: "No Modal connection is configured in Settings — queue paused.",
        };
      }
    }

    // Check if the pinned connection still exists in the database
    if (routing.connection_id) {
      const isDefaultFallback =
        (routing.provider === "fal" && routing.connection_id === "fal-default") ||
        (routing.provider === "modal" && routing.connection_id === "modal-default") ||
        (routing.provider === "runninghub" && routing.connection_id === "runninghub-default");

      if (!isDefaultFallback) {
        const backend = getBackend(routing.connection_id, targetDb);
        if (!backend) {
          return {
            ready: false,
            paused: true,
            reason: "The connection pinned to this job has been deleted or is unavailable. Assign a valid connection to proceed.",
          };
        }
      }
    }

    return { ready: true, paused: false };
  }

  // Intake gives every job a routing snapshot; the worker fails one without it.
  return { ready: true, paused: false };
}
