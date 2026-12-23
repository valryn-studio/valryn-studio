import { computeFileFingerprint } from "../prompt/snapshot";
import { resolveProjectMediaPath, storedFolderMediaPath } from "../media/paths";
import type { QwenVoice } from "../project-fs/format";
import { qwenVoiceId } from "../queue/speech-voice";
import { getStockVoice, stockVoiceFile, stockVoiceInput, voicePassage } from "./stock";

/** A voice made ready to clone: where its sample is, what it says, and how a graph names it. */
export interface ResolvedVoice {
  /** Stable across providers; the same voice always has the same id. */
  id: string;
  name: string;
  /** The value a ComfyUI LoadAudio node carries: a stored project path or a `stock-voice:` input. */
  input: string;
  absolute: string;
  transcript: string;
  fingerprint: string;
  voice: QwenVoice;
}

/** The voice ready to clone, or a sentence saying why it is not. */
export function resolveVoice(projectId: string, voice: QwenVoice): ResolvedVoice | string {
  if ("stock" in voice) {
    const stock = getStockVoice(voice.stock);
    if (!stock) return `There is no stock voice '${voice.stock}'.`;
    const absolute = stockVoiceFile(stock.id);
    if (!absolute) return `The stock voice '${stock.name}' is missing from this install's voices/ folder.`;
    return {
      id: qwenVoiceId(voice),
      name: stock.name,
      input: stockVoiceInput(stock.id),
      absolute,
      transcript: voicePassage(stock.language),
      fingerprint: computeFileFingerprint(absolute)!,
      voice,
    };
  }
  const input = storedFolderMediaPath(projectId, voice.reference_audio);
  const absolute = resolveProjectMediaPath(input, projectId);
  const fingerprint = absolute && /\.(wav|mp3|flac|ogg|m4a)$/i.test(absolute) ? computeFileFingerprint(absolute) : null;
  if (!absolute || !fingerprint) return "The voice sample must be an audio file in this project.";
  return {
    id: qwenVoiceId(voice),
    name: voice.reference_audio
      .split("/")
      .pop()!
      .replace(/\.[^.]+$/, ""),
    input,
    absolute,
    transcript: voice.reference_text,
    fingerprint,
    voice,
  };
}
