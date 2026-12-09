import React from "react";
import { AUDIO_GENERATION } from "@/src/server/providers/fixtures";
import { Segmented } from "./Segmented";
import { IntegerInput } from "../../ui/IntegerInput";
import type { MessageKey } from "@/src/i18n";
import { t } from "@/src/i18n";

export type AudioCreateKind = "speech" | "voice" | "music" | "sfx";

const AUDIO_KIND_KEYS: Record<AudioCreateKind, MessageKey> = { speech: "audioKind.speech", voice: "audioKind.voice", music: "audioKind.music", sfx: "audioKind.sfx" };

export const AUDIO_KINDS = Object.keys(AUDIO_KIND_KEYS) as AudioCreateKind[];

/** An audio kind's name in the interface language. */
export function audioKindLabel(kind: AudioCreateKind): string {
  return t(AUDIO_KIND_KEYS[kind]);
}

/**
 * The audio counterpart of GenerateSettingsPopover, opened from the same pill.
 * Speech, Voice, Music or SFX leads it, where Frames or Refs leads the video one; then
 * instrumental or lyrics for music, the price line, duration and seed. Every
 * value is owned by the bar; this only renders and reports changes.
 */
export function AudioSettingsPopover({
  kind,
  onKindChange,
  instrumental,
  promptOnly = false,
  onInstrumentalChange,
  duration,
  maxDuration,
  longestDuration,
  onDurationChange,
  seed,
  onSeedChange,
  priceText,
}: {
  kind: AudioCreateKind;
  onKindChange: (kind: AudioCreateKind) => void;
  instrumental: boolean;
  /** Music whose model reads everything from the prompt (Lyria on FAL): no instrumental switch, length or seed. */
  promptOnly?: boolean;
  onInstrumentalChange: (value: boolean) => void;
  duration: number;
  /** A synchronized sound cannot outlast its source take. */
  maxDuration?: number | null;
  /** The chosen model's longest, where it is not the fixture's (Hunyuan Video Foley). */
  longestDuration?: number | null;
  onDurationChange: (seconds: number) => void;
  seed: string;
  onSeedChange: (value: string) => void;
  priceText: string;
}) {
  const config = kind === "music" || kind === "sfx" ? AUDIO_GENERATION[kind] : null;
  const [min, fixtureMax] = config ? config.fixture.supportedParams.durationRangeS! : [0, 0];
  const longest = longestDuration ?? fixtureMax;
  const max = maxDuration ? Math.min(longest, maxDuration) : longest;
  return (
    <div className="absolute bottom-full right-0 mb-2 w-60 p-2.5 rounded-2xl bg-surface-2 border border-hairline shadow-2xl space-y-2.5 z-50">
      <Segmented
        options={AUDIO_KINDS.map((value) => ({ value, label: audioKindLabel(value) }))}
        value={kind}
        onChange={(value) => onKindChange(value as AudioCreateKind)}
      />

      {kind === "music" && !promptOnly && (
        <Segmented
          options={[
            { value: "instrumental", label: t("audio.instrumental") },
            { value: "lyrics", label: t("audio.lyrics") },
          ]}
          value={instrumental ? "instrumental" : "lyrics"}
          onChange={(value) => onInstrumentalChange(value === "instrumental")}
        />
      )}

      <div className="px-2 py-1.5 rounded-lg bg-surface-1 text-xs text-ink-dim flex items-center justify-between border border-hairline">
        <span>{t("createBar.price")}</span>
        <span className="text-ink font-medium">{priceText}</span>
      </div>

      {config && !promptOnly && (
        <div className="space-y-1.5 px-0.5 pt-0.5">
          <input
            type="range"
            aria-label={t("audio.durationSeconds")}
            min={min}
            max={max}
            step={maxDuration ? "any" : 1}
            value={duration}
            onChange={(e) => onDurationChange(Number(e.target.value))}
            className="w-full accent-white cursor-pointer"
          />
          <div className="flex justify-between text-2xs text-ink-faint">
            <span>{min}s</span>
            <span className="text-ink font-medium">{formatSeconds(duration)}</span>
            <span>{formatSeconds(max)}</span>
          </div>
        </div>
      )}

      {config && !promptOnly && (
        <label className="flex items-center justify-between gap-2 px-0.5 text-2xs text-ink-dim">
          {t("createBar.seed")}
          <IntegerInput
            aria-label={t("audio.seed")}
            min={0}
            max={config.maxSeed}
            allowEmpty
            placeholder={t("createBar.seedRandom")}
            value={seed === "" ? null : Number(seed)}
            onChange={(next) => onSeedChange(next === null ? "" : String(next))}
            className="w-28 px-2 py-1 rounded-lg bg-surface-1 border border-hairline text-xs text-ink placeholder:text-ink-faint focus:outline-none focus:border-ink-dim"
          />
        </label>
      )}
    </div>
  );
}

export function formatSeconds(seconds: number): string {
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}
