import fs from "node:fs";
import path from "node:path";
import library from "../../../config/voices.json";

/**
 * Valryn's stock voices: Qwen3-TTS samples designed once from
 * `config/voices.json` (`npm run design:voices`) and shipped in the install's
 * `voices/`, never copied into a project. Each reads its language's passage,
 * which is therefore its exact transcript for cloning.
 */
export interface StockVoice {
  id: string;
  name: string;
  language: "English" | "Chinese";
  sex: "male" | "female";
  age: string;
  role: string;
  description: string;
}

export const VOICE_LANGUAGES = ["English", "Chinese"] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

/** Graph inputs naming a stock sample carry this prefix instead of a project path. */
export const STOCK_VOICE_INPUT_PREFIX = "stock-voice:";

export const STOCK_VOICES = library.voices as StockVoice[];

/** The fixed passage every designed voice reads, and so its transcript. */
export function voicePassage(language: VoiceLanguage): string {
  return (library.passages as Record<VoiceLanguage, string>)[language];
}

export function getStockVoice(id: string): StockVoice | null {
  return STOCK_VOICES.find((voice) => voice.id === id) ?? null;
}

export function stockVoiceFile(id: string): string | null {
  if (!getStockVoice(id)) return null;
  const file = path.resolve(process.cwd(), "voices", `${id}.mp3`);
  return fs.existsSync(file) ? file : null;
}

/**
 * A graph input value for a stock sample, resolved by `resolveStockVoiceInput`.
 * It keeps the file's extension: Modal stages an input under its name's suffix.
 */
export function stockVoiceInput(id: string): string {
  return `${STOCK_VOICE_INPUT_PREFIX}${id}.mp3`;
}

/** The install file a `stock-voice:` graph input names, or null when it names none. */
export function resolveStockVoiceInput(value: string): string | null {
  if (!value.startsWith(STOCK_VOICE_INPUT_PREFIX) || !value.endsWith(".mp3")) return null;
  return stockVoiceFile(value.slice(STOCK_VOICE_INPUT_PREFIX.length, -".mp3".length));
}
