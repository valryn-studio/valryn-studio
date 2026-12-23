import type Database from "better-sqlite3";
import { COMFY_SPEECH_ENGINES, HUNYUAN_FOLEY_MODEL, type SpeechEngine } from "../../../providers/fixtures";
import { FOLEY_MODEL_FILE, FOLEY_SYNCHFORMER_FILE, FOLEY_VAE_FILE } from "../../comfy/graphs/hunyuan_foley";
import { refused } from "../../errors";
import { assertWeightsPresent } from "../../models/required";
import { refuseTurbo, resolveOperationRouting } from "../../providers/routing";
import type { FolderContext } from "./context";

/* Which built-in engine a call renders with, and the refusals for one its provider does not run. */

/** Refuse sound effects, before queueing, on a ComfyUI connection measured to lack Foley's weights (the Foley pack). */
export async function assertFoleyWeights(db: Database.Database) {
  const routing = resolveOperationRouting("audio_generate", { audioKind: "sfx" }, db);
  if (routing.model_id !== HUNYUAN_FOLEY_MODEL) return;
  await assertWeightsPresent(
    [
      {
        backendId: routing.connection_id ?? null,
        provider: routing.provider,
        files: [FOLEY_MODEL_FILE, FOLEY_VAE_FILE, FOLEY_SYNCHFORMER_FILE],
      },
    ],
    db,
  );
}

/**
 * Turbo for a call: its own `turbo`, else the project's image_engine or
 * video_engine in valryn.json (`qwen-turbo`, `h3-turbo`). A workflow plugin
 * renders as itself, so the project's default never applies to one. A
 * project's Turbo on FAL is refused, naming valryn.json, never quietly dropped.
 */
export function turboFor(
  ctx: FolderContext,
  kind: "image" | "video",
  turbo: boolean | undefined,
  provider: string,
  workflow?: string | null,
): boolean {
  if (turbo !== undefined) {
    refuseTurbo(turbo, provider, workflow);
    return turbo;
  }
  if (workflow) return false;
  const engine = kind === "image" ? ctx.scan.project?.image_engine : ctx.scan.project?.video_engine;
  const fromProject = engine === "qwen-turbo" || engine === "h3-turbo";
  if (fromProject && provider === "fal") {
    throw refused(
      kind === "image"
        ? "This project draws stills with Qwen Image 2.1 Turbo (image_engine in valryn.json), which runs on Local, Modal or RunningHub, not on FAL.AI. Select one of them, or pass turbo: false for this call."
        : "This project renders video with MiniMax H3 Turbo (video_engine in valryn.json), which runs on Local, Modal or RunningHub, not on FAL.AI. Select one of them, or pass turbo: false for this call.",
    );
  }
  return fromProject;
}

/** Breeze TTS 2 and Drama 3 run on every ComfyUI provider; FAL has neither endpoint, so there they are refused before anything is queued. */
export function refuseSpeechEngineOn(provider: string, engine: SpeechEngine | undefined, fromProject = false): void {
  if (engine && engine !== "qwen" && provider === "fal") {
    throw refused(
      fromProject
        ? `This project speaks with ${engine} (${COMFY_SPEECH_ENGINES[engine].name}, speech_engine in valryn.json), which runs on Local, Modal or RunningHub, not on FAL.AI. Select one of them, or name engine for this call.`
        : `engine ${engine} (${COMFY_SPEECH_ENGINES[engine].name}) runs on Local, Modal or RunningHub, not on FAL.AI. Select one of them, or drop engine.`,
    );
  }
}

/** Drama 3 only clones; a voice is designed by Qwen3-TTS or Breeze TTS 2, and Drama 3 then speaks its lines. */
export function refuseDesignBy(engine: SpeechEngine | undefined): void {
  if (engine === "drama") {
    throw refused(
      "engine drama (Drama 3) clones a voice but designs none. Design it with qwen or breeze, then speak its lines with drama.",
    );
  }
}
