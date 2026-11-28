import crypto from "node:crypto";
import type { QwenVoice } from "../project-fs/format";

const digest = (parts: string[]) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12);

/**
 * The `voice_id` a speech clip records. A stock voice is its stock id; a
 * project voice is its sample and transcript, so the id is derived from them:
 * the same voice always yields the same id and a new sample or transcript a
 * new one, which is what lets "this line in this voice already exists" and the
 * take's Audio slot compare clips by `voice_id` alone. Every provider speaks
 * the same voice under the same id. The description is only a note and does
 * not change the voice.
 */
export function qwenVoiceId(voice: QwenVoice): string {
  if ("stock" in voice) return `stock:${voice.stock}`;
  return `qwen:${digest([voice.reference_audio, voice.reference_text.trim()])}`;
}

/** The voice id a character speaks in, or null when it has none. */
export function characterVoiceId(character: { qwen_voice?: QwenVoice | null } | null | undefined): string | null {
  return character?.qwen_voice ? qwenVoiceId(character.qwen_voice) : null;
}
