import React from "react";
import { Chips } from "../../ui/Chips";
import { UnifiedMediaPickerModal } from "../../ui/UnifiedMediaPickerModal";
import type { VoiceOption, VoiceRef } from "../../ui/VoicePicker";
import { VOICE_AGE_OPTIONS, VOICE_SEX_OPTIONS, type VoiceAge, type VoiceSex } from "@/src/prompt/voice-traits";
import { useT } from "@/src/i18n";
import type { SourceTake, VoiceLanguage } from "./audio";
import { Tabs } from "../../ui/Tabs";
import { SpeakerPicker, type SpeakerCharacter } from "./SpeakerPicker";

/** Speech: who speaks the line, a character in their own voice or the project's narrator. */
export function SpeechControls({
  disabled,
  characters,
  voices,
  narratorVoice,
  speakerId,
  onSpeakerChange,
  onAssignVoice,
}: {
  disabled: boolean;
  characters: SpeakerCharacter[];
  voices: VoiceOption[];
  narratorVoice: VoiceRef | null;
  speakerId: string | null;
  onSpeakerChange: (id: string | null) => void;
  onAssignVoice: (characterId: string | null, voice: VoiceRef) => Promise<void>;
}) {
  return (
    <div className={`flex flex-col gap-2 px-1${disabled ? " opacity-40 pointer-events-none" : ""}`}>
      <div className="flex flex-wrap items-center gap-2">
        <SpeakerPicker
          characters={characters}
          voices={voices}
          narratorVoice={narratorVoice}
          speakerId={speakerId}
          onChange={onSpeakerChange}
          onAssignVoice={onAssignVoice}
          disabled={disabled}
        />
      </div>
    </div>
  );
}

/**
 * Voice design: the voice's name and the language it reads its passage in,
 * its sex and age, and the passage, shown as it will be spoken. Sex, age and
 * language write their words into the description (`onTraitsChange`).
 */
export function VoiceDesignControls({
  disabled,
  name,
  onNameChange,
  language,
  sex,
  age,
  onTraitsChange,
  passage,
}: {
  disabled: boolean;
  name: string;
  onNameChange: (name: string) => void;
  language: VoiceLanguage;
  sex: VoiceSex | null;
  age: VoiceAge | null;
  onTraitsChange: (sex: VoiceSex | null, age: VoiceAge | null, language: VoiceLanguage) => void;
  passage: string;
}) {
  const t = useT();
  return (
    <div className={`flex flex-col gap-2.5 px-1${disabled ? " opacity-40 pointer-events-none" : ""}`}>
      <div className="flex flex-wrap items-center gap-3">
        <input
          type="text"
          aria-label={t("createBar.voiceName")}
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={t("createBar.voiceNamePlaceholder")}
          className="flex-1 min-w-[200px] max-w-xs bg-surface-2 border border-hairline rounded-lg px-2.5 py-1 text-xs text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
        />
        <div className="w-36 flex-none">
          <Tabs
            fill
            tabs={[
              { value: "Chinese", label: t("voice.chinese") },
              { value: "English", label: t("voice.english") },
            ]}
            value={language}
            onChange={(value) => onTraitsChange(sex, age, value as VoiceLanguage)}
          />
        </div>
        <span className="text-2xs text-ink-faint hidden sm:inline">{t("createBar.voiceLandsIn")}</span>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <div className="flex items-center gap-1.5">
          <span className="text-2xs text-ink-faint">{t("voice.sex")}</span>
          <Chips
            label={t("createBar.voiceSex")}
            options={VOICE_SEX_OPTIONS.map((option) => ({
              ...option,
              label: option.value === "female" ? t("voice.female") : t("voice.male"),
            }))}
            value={sex}
            onChange={(value) => onTraitsChange(sex === value ? null : value, age, language)}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-2xs text-ink-faint">{t("voice.age")}</span>
          <Chips
            label={t("createBar.voiceAge")}
            options={VOICE_AGE_OPTIONS.map((option) => ({
              ...option,
              label: option.value === "child" ? t("voice.age.child") : option.value === "teen" ? t("voice.age.teen") : option.label,
            }))}
            value={age}
            onChange={(value) => onTraitsChange(sex, age === value ? null : value, language)}
          />
        </div>
      </div>

      <p className="text-2xs leading-relaxed text-ink-dim" aria-label={t("createBar.passageAria")}>
        <span className="text-ink-faint">{t("createBar.reads")}</span>
        {passage}
      </p>
    </div>
  );
}

/**
 * The take an SFX follows, picked from the project's videos. It opens outside
 * the positioned bar, where the image and video pickers open.
 */
export function TakePicker({ projectId, onClose, onPick }: { projectId: string; onClose: () => void; onPick: (take: SourceTake) => void }) {
  const t = useT();
  return (
    <UnifiedMediaPickerModal
      isOpen
      onClose={onClose}
      projectId={projectId}
      title={t("createBar.chooseTake")}
      allowedKinds={["video"]}
      initialCategory="video"
      actionLabel={t("createBar.useTake")}
      onAdd={(items) => {
        const item = items[0];
        if (item)
          onPick({
            id: item.id,
            name: item.name,
            duration_s: item.duration_s,
            url: item.url,
            filePath: item.filePath,
            thumbUrl: item.thumbUrl,
          });
        onClose();
      }}
    />
  );
}
