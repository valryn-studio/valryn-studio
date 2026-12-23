"use client";

import { useEffect, useState } from "react";
import { AUDIO_GENERATION } from "@/src/providers/fixtures";
import { replaceVoiceTraitLead, voiceTraitLead, type VoiceAge, type VoiceSex } from "@/src/prompt/voice-traits";
import type { AudioCreateKind } from "./AudioSettingsPopover";
import { kindDuration, reusedDuration, reusedVoice, sfxDuration, type AudioTrigger, type SourceTake, type VoiceLanguage } from "./audio";

/**
 * The audio composer's settings: the kind, a track's length, seed, lyrics and
 * the take a sound follows, who speaks a line, and a designed voice's name,
 * language, sex and age.
 *
 * A reuse or a take's Generate sound (`trigger`) sets them, and inside a
 * character's folder that character speaks. The changes that depend on the
 * provider take it, since the bar decides where the render runs.
 */
export function useAudioComposer(
  trigger: AudioTrigger | null | undefined,
  selectedAsset: { id: string; kind?: string | null } | null | undefined,
) {
  const [audioKind, setAudioKind] = useState<AudioCreateKind>("speech");
  const [audioDuration, setAudioDuration] = useState<number>(AUDIO_GENERATION.music.defaultDuration);
  const [audioSeed, setAudioSeed] = useState("");
  const [audioLyrics, setAudioLyrics] = useState("");
  const [audioInstrumental, setAudioInstrumental] = useState(true);
  const [audioSource, setAudioSource] = useState<SourceTake | null>(null);
  const [showTakePicker, setShowTakePicker] = useState(false);
  /** Who speaks: a character, in their own voice, or null for the project's narrator. */
  const [speakerId, setSpeakerId] = useState<string | null>(null);
  /** Voice mode: the voice's name, the language it reads its passage in, and its sex and age. */
  const [voiceName, setVoiceName] = useState<string>("");
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguage>("Chinese");
  /** Chosen only by a click; each choice rewrites the visible lead of the description. */
  const [voiceSex, setVoiceSex] = useState<VoiceSex | null>(null);
  const [voiceAge, setVoiceAge] = useState<VoiceAge | null>(null);

  useEffect(() => {
    if (!trigger?.audioKind) return;
    const kind = trigger.audioKind;
    setAudioKind(kind);
    if (kind === "music" || kind === "sfx") setAudioDuration(reusedDuration(trigger, kind));
    setAudioSource(trigger.sourceTake ?? null);
    if (kind === "speech") setSpeakerId(trigger.speakerId ?? null);
    if (kind === "music" && trigger.instrumental !== undefined) {
      setAudioInstrumental(trigger.instrumental);
      setAudioLyrics(trigger.lyrics ?? "");
    }
    if (kind === "voice" && trigger.voice) {
      const voice = reusedVoice(trigger.voice);
      setVoiceName(voice.name);
      if (voice.language) setVoiceLanguage(voice.language);
      setVoiceSex(voice.sex);
      setVoiceAge(voice.age);
    }
  }, [trigger]);

  // Inside a character's folder, that character speaks.
  useEffect(() => {
    if (selectedAsset?.kind === "character") setSpeakerId(selectedAsset.id);
  }, [selectedAsset?.id, selectedAsset?.kind]);

  /** Another kind: music starts at its default length, a sound at its take's. */
  const changeKind = (kind: AudioCreateKind, provider: string) => {
    setAudioKind(kind);
    if (kind === "music" || kind === "sfx") setAudioDuration(kindDuration(kind, audioSource, provider));
  };

  /** The take a sound follows, or none; the sound runs as long as it, up to the provider's longest. */
  const changeSource = (source: SourceTake | null, provider: string) => {
    setAudioSource(source);
    setAudioDuration(sfxDuration(source, provider));
  };

  /** Sex, age and language write their words into the description, which is sent as shown; this answers the description they leave. */
  const changeVoiceTraits = (sex: VoiceSex | null, age: VoiceAge | null, language: VoiceLanguage, description: string): string => {
    const next = replaceVoiceTraitLead(description, voiceTraitLead(voiceSex, voiceAge, voiceLanguage), voiceTraitLead(sex, age, language));
    setVoiceSex(sex);
    setVoiceAge(age);
    setVoiceLanguage(language);
    return next;
  };

  return {
    audioKind,
    audioDuration,
    setAudioDuration,
    audioSeed,
    setAudioSeed,
    audioLyrics,
    setAudioLyrics,
    audioInstrumental,
    setAudioInstrumental,
    audioSource,
    showTakePicker,
    setShowTakePicker,
    speakerId,
    setSpeakerId,
    voiceName,
    setVoiceName,
    voiceLanguage,
    voiceSex,
    setVoiceSex,
    voiceAge,
    setVoiceAge,
    changeKind,
    changeSource,
    changeVoiceTraits,
  };
}
