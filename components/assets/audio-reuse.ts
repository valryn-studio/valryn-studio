import type { AudioCreateKind } from "../workspace/create-bar/AudioSettingsPopover";

/** The fields Reuse Prompt reads off an audio card. */
export interface ReusableAudio {
  id: string;
  shot_id: string | null;
  prompt_json: string | null;
  prompt_mode: string | null;
  speaker_id?: string | null;
}

export interface AudioReuseOptions {
  mode: "shot";
  audioKind: AudioCreateKind;
  prompt: string;
  targetShotId?: string;
  speakerId?: string;
  /** Music: what was sent, lyrics or the instrumental marker. */
  instrumental?: boolean;
  lyrics?: string;
  /** Music and SFX: the length asked for. */
  durationS?: number;
  voice?: { name: string; language: string | null; sex: string | null; age: string | null };
}

function parse(text: string | null): Record<string, any> {
  if (!text) return {};
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

/**
 * What Reuse Prompt hands the Create bar for an audio card: the text exactly as
 * it was sent and the settings it was sent with, landing where the clip came
 * from. A designed voice reuses its description, which is what its prompt box
 * holds; its recorded prompt is the fixed passage it read. Null for audio no
 * generator made (an upload or an extraction).
 */
export function audioReuseOptions(audio: ReusableAudio): AudioReuseOptions | null {
  const settings = parse(audio.prompt_json);
  const kind: AudioCreateKind | null =
    settings.audio_kind === "voice"
      ? "voice"
      : audio.prompt_mode === "tts"
        ? "speech"
        : audio.prompt_mode === "music" || audio.prompt_mode === "sfx"
          ? audio.prompt_mode
          : null;
  if (!kind) return null;
  const prompt = kind === "voice" ? settings.voice_design : settings.text;
  if (typeof prompt !== "string" || !prompt.trim()) return null;
  const options: AudioReuseOptions = { mode: "shot", audioKind: kind, prompt };
  if (audio.shot_id) options.targetShotId = audio.shot_id;
  if (kind === "speech" && audio.speaker_id) options.speakerId = audio.speaker_id;
  if (kind === "music") {
    options.instrumental = settings.instrumental !== false;
    if (!options.instrumental && typeof settings.lyrics === "string") options.lyrics = settings.lyrics;
  }
  if (kind === "music" || kind === "sfx") {
    const asked = Number(settings.requested_duration_s ?? settings.duration_s);
    if (Number.isFinite(asked) && asked > 0) options.durationS = asked;
  }
  if (kind === "voice") {
    options.voice = {
      name: typeof settings.voice_name === "string" ? settings.voice_name : "",
      language: typeof settings.language_code === "string" ? settings.language_code : null,
      sex: typeof settings.voice_sex === "string" ? settings.voice_sex : null,
      age: typeof settings.voice_age === "string" ? settings.voice_age : null,
    };
  }
  return options;
}
