"use client";

import React, { useEffect, useRef, useState } from "react";
import { useDismiss } from "../../ui/useDismiss";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { VoiceDialog, VoiceListenButton, voiceLabel, type VoiceOption, type VoiceRef } from "../../ui/VoicePicker";
import { mediaRequestUrl } from "@/src/media/media-url";
import { useT } from "@/src/i18n";

export interface SpeakerCharacter {
  id: string;
  name: string;
  qwen_voice?: VoiceRef | null;
  primary_thumb_path?: string | null;
}

/** Whether this character can speak: every provider clones the character's one voice. */
export function speakerHasVoice(speaker: SpeakerCharacter | null | undefined): boolean {
  return !!speaker?.qwen_voice;
}

function Avatar({ speaker }: { speaker: SpeakerCharacter | null }) {
  if (speaker?.primary_thumb_path) {
    return <img src={mediaRequestUrl(speaker.primary_thumb_path)} alt="" className="w-6 h-6 rounded-full object-cover flex-none" />;
  }
  return (
    <span className="w-6 h-6 rounded-full bg-surface-1 border border-hairline text-ink-dim flex items-center justify-center flex-none">
      <Icon.user size={12} strokeWidth={ICON_STROKE} />
    </span>
  );
}

/**
 * Who speaks the line, and in which voice: a character in their own voice,
 * or nobody, in the project's narrator. Characters with a voice are listed
 * to pick; those without one wait under "Need a voice" until one is chosen
 * for them here, which saves it to the character (or the narrator) and picks
 * them. A speaker is never voiced by anything but their own voice.
 */
export function SpeakerPicker({
  characters,
  voices,
  narratorVoice,
  speakerId,
  onChange,
  onAssignVoice,
  disabled,
}: {
  characters: SpeakerCharacter[];
  voices: VoiceOption[];
  narratorVoice: VoiceRef | null;
  speakerId: string | null;
  onChange: (id: string | null) => void;
  /** Saves a voice to a character, or to the narrator for null. */
  onAssignVoice: (characterId: string | null, voice: VoiceRef) => Promise<void>;
  disabled?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showNeedy, setShowNeedy] = useState(false);
  // Whose voice the dialog is choosing: a character id, "" for the narrator, or closed.
  const [voicing, setVoicing] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const speaker = characters.find((character) => character.id === speakerId) ?? null;
  const voice = speaker ? (speaker.qwen_voice ?? null) : narratorVoice;
  const ready = !!voice;
  const summary = (value: VoiceRef | null | undefined) => (value ? voiceLabel(value, voices) : t("speaker.noVoice"));

  useDismiss(open && voicing === null, rootRef, () => setOpen(false));

  useEffect(() => {
    if (!open) {
      setQuery("");
      setShowNeedy(false);
    }
  }, [open]);

  const choose = (id: string | null) => {
    onChange(id);
    setOpen(false);
  };

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (text: string) => terms.every((term) => text.toLowerCase().includes(term));
  // Names only, and a voice's name when there is one: "No voice yet" would match most searches.
  const voiceName = (value: VoiceRef | null | undefined) => (value ? voiceLabel(value, voices) : "");
  const shown = characters.filter((character) => matches(`${character.name} ${voiceName(character.qwen_voice)}`));
  const voiced = shown.filter(speakerHasVoice);
  const needy = shown.filter((character) => !speakerHasVoice(character));
  const narratorShown = matches(`${t("speaker.narrator")} ${voiceName(narratorVoice)}`);
  const voicingCharacter = voicing ? (characters.find((character) => character.id === voicing) ?? null) : null;

  const row = (id: string | null, name: string, current: VoiceRef | null | undefined, avatar: SpeakerCharacter | null) => {
    const has = !!current;
    return (
      <div
        key={id ?? "narrator"}
        className={`group flex items-center gap-1 rounded-lg pr-1 hover:bg-surface-1 ${id === speakerId ? "bg-surface-1" : ""}`}
      >
        <button
          type="button"
          role="option"
          aria-selected={id === speakerId}
          aria-label={t("speaker.option", { name, voice: summary(current) })}
          onClick={() => (has ? choose(id) : setVoicing(id ?? ""))}
          className="flex-1 min-w-0 flex items-center gap-2 px-2 py-1.5 text-left"
        >
          <Avatar speaker={avatar} />
          <span className="flex flex-col min-w-0 leading-tight">
            <span className={`text-xs truncate ${has ? "text-ink" : "text-ink-dim"}`}>{name}</span>
            <span className={`text-2xs truncate ${has ? "text-ink-dim" : "text-warn"}`}>{summary(current)}</span>
          </span>
        </button>
        {has ? (
          <button
            type="button"
            aria-label={t("speaker.changeVoice", { name })}
            title={t("speaker.changeVoice", { name })}
            onClick={() => setVoicing(id ?? "")}
            className="p-1 rounded-full text-ink-faint hover:text-ink opacity-0 group-hover:opacity-100 focus:opacity-100"
          >
            <Icon.edit size={12} strokeWidth={ICON_STROKE} />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setVoicing(id ?? "")}
            className="px-2 py-0.5 rounded-full border border-hairline text-2xs text-ink hover:border-ink-dim flex-none"
          >
            {t("speaker.giveVoice")}
          </button>
        )}
      </div>
    );
  };

  return (
    <div ref={rootRef} className="relative flex items-center gap-1 min-w-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("speaker.named", { name: speaker ? speaker.name : t("speaker.narrator") })}
        className={`flex items-center gap-2 max-w-72 rounded-full border bg-surface-2 pl-1 pr-2.5 py-1 text-left transition-colors hover:border-ink-dim disabled:opacity-40 ${ready ? "border-hairline" : "border-warn"}`}
      >
        <Avatar speaker={speaker} />
        <span className="flex flex-col min-w-0 leading-tight">
          <span className="text-xs text-ink truncate">{speaker ? speaker.name : t("speaker.narrator")}</span>
          <span className={`text-2xs truncate ${ready ? "text-ink-dim" : "text-warn"}`}>{summary(voice)}</span>
        </span>
        <Icon.chevron size={10} strokeWidth={ICON_STROKE} className="text-ink-faint flex-none" />
      </button>
      {voice && <VoiceListenButton voice={voice} voices={voices} />}
      {open && (
        <div className="absolute bottom-full left-0 mb-2 z-50 w-80 rounded-2xl border border-hairline bg-surface-2 shadow-2xl flex flex-col max-h-96">
          <div className="p-1.5 border-b border-hairline">
            <input
              autoFocus
              aria-label={t("speaker.search")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("speaker.search")}
              className="w-full bg-surface-1 border border-hairline rounded-full px-3 py-1 text-xs text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
            />
          </div>
          <div role="listbox" aria-label={t("speaker.label")} className="overflow-y-auto min-h-0 p-1">
            {narratorShown && row(null, t("speaker.narrator"), narratorVoice, null)}
            {voiced.map((character) => row(character.id, character.name, character.qwen_voice, character))}
            {needy.length > 0 && (
              <>
                <button
                  type="button"
                  aria-expanded={showNeedy || terms.length > 0}
                  onClick={() => setShowNeedy((value) => !value)}
                  className="w-full flex items-center justify-between mt-1 px-2 py-1 border-t border-hairline text-2xs uppercase tracking-wider text-ink-faint hover:text-ink-dim"
                >
                  {t("speaker.needVoice", { count: needy.length })}
                  <Icon.chevron size={10} strokeWidth={ICON_STROKE} className={showNeedy || terms.length > 0 ? "rotate-180" : ""} />
                </button>
                {(showNeedy || terms.length > 0) && needy.map((character) => row(character.id, character.name, null, character))}
              </>
            )}
            {!narratorShown && shown.length === 0 && <p className="px-2 py-3 text-xs text-ink-dim">{t("speaker.noMatch")}</p>}
          </div>
        </div>
      )}
      {voicing !== null && (
        <VoiceDialog
          voices={voices}
          value={voicingCharacter ? (voicingCharacter.qwen_voice ?? null) : narratorVoice}
          onChange={(chosen) => {
            if (!chosen) return;
            const id = voicingCharacter?.id ?? null;
            // A voice that fails to save leaves the speaker as it was.
            onAssignVoice(id, chosen).then(
              () => choose(id),
              () => {},
            );
          }}
          onClose={() => setVoicing(null)}
        />
      )}
    </div>
  );
}
