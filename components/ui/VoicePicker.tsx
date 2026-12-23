"use client";

import React, { useEffect, useRef, useState } from "react";
import { callStudioOp } from "./ops";
import { Chips } from "./Chips";
import { Dialog } from "./Dialog";
import { SearchField } from "./SearchField";
import { createPortal } from "react-dom";
import { Icon, ICON_STROKE } from "./icons";
import { t, useT, type MessageKey } from "@/src/i18n";

/** A voice a character or the project default can name: one of the project's own, or a stock voice. */
export type VoiceRef = { stock: string } | { reference_audio: string; reference_text: string; description?: string | null };

export interface VoiceOption {
  voice: VoiceRef;
  name: string;
  description: string | null;
  language: string | null;
  sex: string | null;
  age: string | null;
  role: string | null;
  previewUrl: string;
  stock: boolean;
}

/** One string per voice, for comparing a saved voice with the listed ones. */
export function voiceKey(voice: VoiceRef | null | undefined): string {
  if (!voice) return "";
  return "stock" in voice ? `stock:${voice.stock}` : `file:${voice.reference_audio}`;
}

/** The project's voices and its narrator; `reload` re-reads them after a voice lands or a setting changes. */
export function useProjectVoices(projectId: string | null | undefined) {
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [narratorVoice, setNarratorVoice] = useState<VoiceRef | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    // list_voices: the project's designed voices first, then Valryn's stock voices.
    type Listed = {
      qwen_voice: VoiceRef;
      name: string;
      description?: string | null;
      language: string | null;
      sex?: string | null;
      age?: string | null;
      role?: string | null;
      preview_url: string;
    };
    callStudioOp<{ stock: Listed[]; project: Listed[]; narrator: VoiceRef | null }>("list_voices", { project: projectId })
      .then((data) => {
        if (!live) return;
        const option = (voice: Listed, stock: boolean): VoiceOption => ({
          voice: voice.qwen_voice,
          name: voice.name,
          description: voice.description ?? null,
          language: voice.language,
          sex: voice.sex ?? null,
          age: voice.age ?? null,
          role: voice.role ?? null,
          previewUrl: voice.preview_url,
          stock,
        });
        setVoices([...data.project.map((voice) => option(voice, false)), ...data.stock.map((voice) => option(voice, true))]);
        setNarratorVoice(data.narrator ?? null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [projectId, version]);
  const reload = React.useCallback(() => setVersion((value) => value + 1), []);
  return { voices, narratorVoice, reload };
}

/** Age bands the picker filters by, from the stock voices' `age` values. */
const AGE_BANDS: Array<{ value: string; label: MessageKey; ages: string[] }> = [
  { value: "child", label: "voice.age.child", ages: ["child"] },
  { value: "teen", label: "voice.age.teen", ages: ["teen"] },
  { value: "young", label: "voice.age.young", ages: ["young", "20s", "30s", "20s-30s", "20s–30s"] },
  { value: "middle", label: "voice.age.middle", ages: ["middle", "40s", "50s", "40s-50s", "40s–50s"] },
  { value: "old", label: "voice.age.old", ages: ["old", "60s", "70s", "60+", "60s+"] },
];

/** A voice's name as the lists show it, or a plain fallback for one no longer listed. */
export function voiceLabel(voice: VoiceRef | null | undefined, voices: VoiceOption[]): string {
  if (!voice) return "";
  const option = voices.find((item) => voiceKey(item.voice) === voiceKey(voice));
  if (option) return option.name;
  return "stock" in voice ? voice.stock : voice.reference_audio.split("/").pop() || t("voice.fallback");
}

function subtitleOf(option: VoiceOption): string {
  const sex = option.sex === "female" ? t("voice.female") : option.sex === "male" ? t("voice.male") : option.sex;
  const meta = [sex, option.age, option.role].filter(Boolean).join(" · ");
  if (!option.stock) {
    if (meta && option.description) return `${meta} · ${option.description}`;
    if (meta) return meta;
    return option.description || t("voice.designedForProject");
  }
  return meta;
}

/** A round play/stop button for one clip. */
function PlayButton({
  name,
  src,
  playing,
  onStart,
  onStop,
}: {
  name: string;
  src: string;
  playing: boolean;
  onStart: () => void;
  onStop: () => void;
}) {
  const t = useT();
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) audio.play().catch(() => onStop());
    else {
      audio.pause();
      audio.currentTime = 0;
    }
  }, [playing, onStop]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.addEventListener("ended", onStop);
    return () => audio.removeEventListener("ended", onStop);
  }, [onStop]);

  return (
    <>
      <audio ref={audioRef} aria-label={t("voice.previewAria", { name })} preload="none" src={src} className="sr-only" />
      <button
        type="button"
        onClick={() => (playing ? onStop() : onStart())}
        aria-label={playing ? t("voice.stop", { name }) : t("voice.preview", { name })}
        className="inline-flex items-center p-1.5 rounded-full border border-hairline text-xs text-ink-dim hover:text-ink hover:bg-surface-2 transition-colors"
      >
        {playing ? <Icon.pause size={12} strokeWidth={ICON_STROKE} /> : <Icon.play size={12} strokeWidth={ICON_STROKE} />}
      </button>
    </>
  );
}

/** Icon-only playback of one clip, such as a voice's sample. */
export function SampleListenButton({ name, src }: { name: string; src: string }) {
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    setPlaying(false);
  }, [src]);
  const onStop = React.useCallback(() => setPlaying(false), []);
  return <PlayButton name={name} src={src} playing={playing} onStart={() => setPlaying(true)} onStop={onStop} />;
}

/** Icon-only playback of a chosen voice's sample. */
export function VoiceListenButton({ voice, voices }: { voice: VoiceRef; voices: VoiceOption[] }) {
  const option = voices.find((item) => voiceKey(item.voice) === voiceKey(voice));
  if (!option) return null;
  return <SampleListenButton name={option.name} src={option.previewUrl} />;
}

/** The voice chooser itself: filters, search, listen, and Use. */
export function VoiceDialog({
  voices,
  value,
  onChange,
  onClose,
}: {
  voices: VoiceOption[];
  value: VoiceRef | null;
  onChange: (voice: VoiceRef | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [language, setLanguage] = useState<"English" | "Chinese">("Chinese");
  const [sex, setSex] = useState<"" | "male" | "female">("");
  const [age, setAge] = useState("");
  const [query, setQuery] = useState("");
  const [playing, setPlaying] = useState<string | null>(null);
  const stop = React.useCallback(() => setPlaying(null), []);

  useEffect(() => {
    const current = voices.find((item) => voiceKey(item.voice) === voiceKey(value));
    if (current?.language === "English" || current?.language === "Chinese") setLanguage(current.language);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const band = AGE_BANDS.find((item) => item.value === age);
  // A designed voice has no recorded sex or age, so those filters leave it out.
  const shown = voices.filter(
    (item) =>
      (!item.language || item.language === language) &&
      (!sex || item.sex === sex) &&
      (!band || band.ages.includes(item.age ?? "")) &&
      terms.every((term) =>
        `${item.name} ${item.description ?? ""} ${item.role ?? ""} ${item.age ?? ""} ${item.sex ?? ""}`.toLowerCase().includes(term),
      ),
  );
  const sections = [
    { label: t("voice.thisProject"), items: shown.filter((item) => !item.stock) },
    { label: t("voice.stock"), items: shown.filter((item) => item.stock) },
  ].filter((section) => section.items.length > 0);

  // Portaled: an ancestor such as a sticky side panel is its own stacking
  // context, and later cards would paint over a fixed modal left inside it.
  return createPortal(
    <Dialog
      label={t("voice.chooseAVoice")}
      onClose={() => onClose()}
      closeOnScrim
      overlayClassName="fixed inset-0 z-[80] bg-scrim backdrop-blur-md flex items-center justify-center p-4"
      className="w-full max-w-3xl max-h-[82vh] bg-surface-1 border border-hairline rounded-block shadow-2xl flex flex-col overflow-hidden"
    >
      <div className="p-3 border-b border-hairline flex items-center justify-between">
        <h2 className="text-lg font-light text-ink">{t("voice.choose")}</h2>
        <button type="button" aria-label={t("common.close")} onClick={() => onClose()} className="p-1 text-ink-faint hover:text-ink">
          <Icon.close size={16} strokeWidth={ICON_STROKE} />
        </button>
      </div>
      <div className="p-3 border-b border-hairline space-y-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Chips
            label={t("voice.language")}
            options={[
              { value: "Chinese", label: t("voice.chinese") },
              { value: "English", label: t("voice.english") },
            ]}
            value={language}
            onChange={setLanguage}
          />
          <Chips
            label={t("voice.sex")}
            options={[
              { value: "", label: t("voice.any") },
              { value: "female", label: t("voice.female") },
              { value: "male", label: t("voice.male") },
            ]}
            value={sex}
            onChange={setSex}
          />
          <Chips
            label={t("voice.age")}
            options={[{ value: "", label: t("voice.anyAge") }, ...AGE_BANDS.map((band) => ({ ...band, label: t(band.label) }))]}
            value={age}
            onChange={setAge}
          />
        </div>
        <SearchField
          label={t("voice.search")}
          value={query}
          onChange={setQuery}
          placeholder={t("voice.searchPlaceholder")}
          className="relative w-full"
          inputClassName="w-full pl-8 pr-8 py-1.5 rounded-full bg-surface-2 border border-hairline text-sm text-ink placeholder:text-ink-faint focus:outline-none focus:border-accent"
        />
      </div>
      <div className="p-3 overflow-y-auto min-h-0 flex-1 space-y-4">
        {sections.map((section) => (
          <section key={section.label}>
            <h3 className="text-2xs uppercase tracking-wider text-ink-faint mb-1">{section.label}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1.5">
              {section.items.map((option) => {
                const key = voiceKey(option.voice);
                return (
                  <div
                    key={key}
                    className={`min-w-0 flex items-center gap-2.5 py-2 px-1 border-b border-hairline/60 rounded-md hover:bg-surface-2/40 transition-colors ${voiceKey(value) === key ? "bg-accent-soft" : ""}`}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-ink truncate">{option.name}</p>
                      <p className="text-2xs text-ink-dim mt-0.5 truncate" title={option.description ?? undefined}>
                        {subtitleOf(option)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 flex-none">
                      <PlayButton
                        name={option.name}
                        src={option.previewUrl}
                        playing={playing === key}
                        onStart={() => setPlaying(key)}
                        onStop={stop}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          onChange(option.voice);
                          onClose();
                        }}
                        className="px-2.5 py-1 rounded-full bg-accent text-bg text-xs font-medium hover:opacity-90 transition-opacity"
                      >
                        {t("voice.use")}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
        {sections.length === 0 && <p className="py-8 text-sm text-ink-dim">{t("voice.noMatch")}</p>}
      </div>
      <div className="p-2.5 border-t border-hairline flex items-center justify-between gap-3 text-xs">
        <button
          type="button"
          onClick={() => {
            onChange(null);
            onClose();
          }}
          className="text-xs text-ink-dim hover:text-ink"
        >
          {t("voice.clearSelection")}
        </button>
      </div>
    </Dialog>,
    document.body,
  );
}

/**
 * Chooses a voice; it never makes one. The project's designed voices are
 * listed first, then Valryn's stock voices, by language.
 */
export function VoicePicker({
  voices,
  value,
  onChange,
  emptyLabel,
  disabled = false,
}: {
  voices: VoiceOption[];
  value: VoiceRef | null;
  onChange: (voice: VoiceRef | null) => void;
  emptyLabel?: string;
  disabled?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => !disabled && setOpen(true)}
        className={`min-w-48 max-w-72 truncate bg-surface-2 border border-hairline rounded-full px-3 py-1.5 text-left text-xs text-ink hover:border-ink-faint ${
          disabled ? "opacity-40 cursor-not-allowed pointer-events-none" : ""
        }`}
      >
        {value ? voiceLabel(value, voices) : (emptyLabel ?? t("voice.choose"))}
      </button>
      {open && <VoiceDialog voices={voices} value={value} onChange={onChange} onClose={() => setOpen(false)} />}
    </>
  );
}
