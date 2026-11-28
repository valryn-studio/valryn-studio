import { AUDIO_GENERATION } from "@/src/server/providers/fixtures";
import { FOLEY_DURATION_RANGE_S } from "@/src/server/comfy/graphs/hunyuan_foley";
import { VOICE_AGE_OPTIONS, VOICE_SEX_OPTIONS, type VoiceAge, type VoiceSex } from "@/src/prompt/voice-traits";
import { t } from "@/src/i18n";
import type { AudioCreateKind } from "./AudioSettingsPopover";
import type { AttachedReference } from "./model";
import { speakerHasVoice, type SpeakerCharacter } from "./SpeakerPicker";

/**
 * The audio composer's rules, without React: how long a track runs, what a
 * reused card hands back, and why a line cannot be voiced yet.
 */

/** The take an SFX follows, shown as a reference tile. */
export interface SourceTake {
  id: string;
  name: string;
  duration_s?: number | null;
  url?: string;
  filePath?: string;
  thumbUrl?: string | null;
}

/** The language a designed voice reads its passage in. */
export type VoiceLanguage = "English" | "Chinese";

/** What a reuse, or a take's Generate sound, hands the audio composer. */
export interface AudioTrigger {
  audioKind?: AudioCreateKind;
  /** The character who speaks the line, for a speech request. */
  speakerId?: string;
  sourceTake?: SourceTake;
  /** Reuse Prompt on an audio card: the settings the clip was sent with. */
  instrumental?: boolean;
  lyrics?: string;
  durationS?: number;
  voice?: { name: string; language: string | null; sex: string | null; age: string | null };
}

/** The longest sound the provider makes: Local and Modal render Foley; FAL its own endpoint. */
export function sfxLongestDuration(provider: string): number {
  return (provider !== "fal" ? FOLEY_DURATION_RANGE_S : AUDIO_GENERATION.sfx.fixture.supportedParams.durationRangeS!)[1];
}

/** A sound runs as long as the take it follows, up to the provider's longest; without one, the default. */
export function sfxDuration(source: SourceTake | null, provider: string): number {
  return source?.duration_s ? Math.min(source.duration_s, sfxLongestDuration(provider)) : AUDIO_GENERATION.sfx.defaultDuration;
}

/** The length a kind starts at when chosen: music its default, a sound its take's. */
export function kindDuration(kind: "music" | "sfx", source: SourceTake | null, provider: string): number {
  return kind === "sfx" ? sfxDuration(source, provider) : AUDIO_GENERATION.music.defaultDuration;
}

/** A reused track's length: what it asked for, else its take's, else the kind's default. */
export function reusedDuration(trigger: AudioTrigger, kind: "music" | "sfx"): number {
  return trigger.durationS ?? trigger.sourceTake?.duration_s ?? AUDIO_GENERATION[kind].defaultDuration;
}

/**
 * A reused voice's labels. The reused description already carries its sex and
 * age words; the chips only mark them, so a label they do not offer is dropped,
 * as is a language the passages do not cover.
 */
export function reusedVoice(voice: NonNullable<AudioTrigger["voice"]>): {
  name: string;
  language: VoiceLanguage | null;
  sex: VoiceSex | null;
  age: VoiceAge | null;
} {
  return {
    name: voice.name,
    language: voice.language === "English" || voice.language === "Chinese" ? voice.language : null,
    sex: VOICE_SEX_OPTIONS.some((option) => option.value === voice.sex) ? (voice.sex as VoiceSex) : null,
    age: VOICE_AGE_OPTIONS.some((option) => option.value === voice.age) ? (voice.age as VoiceAge) : null,
  };
}

/** Why this line cannot be voiced yet, or null: a speaker without a voice of their own, or no narrator to read it. */
export function unvoicedReason(opts: {
  isAudioMode: boolean;
  audioKind: AudioCreateKind;
  speaker: SpeakerCharacter | null;
  narratorVoice: unknown;
}): string | null {
  if (!opts.isAudioMode || opts.audioKind !== "speech") return null;
  if (opts.speaker) return speakerHasVoice(opts.speaker) ? null : t("createBar.chooseVoiceFor", { name: opts.speaker.name });
  return opts.narratorVoice ? null : t("createBar.chooseNarrator");
}

/** The take an SFX follows, drawn like any other reference. */
export function sourceTakeReference(source: SourceTake): AttachedReference {
  return {
    id: source.id,
    name: source.name,
    url: source.url ?? "",
    filePath: source.filePath ?? source.id,
    kind: "video",
    thumbUrl: source.thumbUrl,
    duration_s: source.duration_s,
  };
}
