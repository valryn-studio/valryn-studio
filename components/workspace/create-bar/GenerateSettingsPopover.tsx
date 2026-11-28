import React from "react";
import {
  ASPECT_RATIOS,
  IMAGE_QUALITIES,
  MAX_DURATION_S,
  MIN_DURATION_S,
} from "@/src/server/comfy/dims";
import { Segmented } from "./Segmented";
import { ENDPOINT_FIXTURES, FAL_ENDPOINTS } from "@/src/server/providers/fixtures";
import { useT } from "@/src/i18n";

const FAL_VIDEO_MIN_DURATION_S = ENDPOINT_FIXTURES[FAL_ENDPOINTS.videoReference].supportedParams.durationRangeS![0];

export type BatchCount = 1 | 2 | 3 | 4;

/** The stored value stays `2K`; the screen calls that frame 1440p. */
export const qualityLabel = (value: string) => (value === "2K" ? "1440p" : value);

/**
 * The settings popover the create bar's pill opens: generator, provider tiers,
 * aspect, quality, the price line, duration and the x1–x4 batch.
 * Every value is owned by the bar; this only renders and reports changes.
 */
export function GenerateSettingsPopover({
  isVideoMode,
  isFal,
  providerKind,
  videoQualities,
  falImageResolution,
  onFalImageResolutionChange,
  falImageQuality,
  onFalImageQualityChange,
  aspectValue,
  onAspectChange,
  qualityValue,
  onQualityChange,
  priceText,
  duration,
  frameCount,
  onDurationChange,
  batchCount,
  onBatchCountChange,
  workflowDurationS = null,
}: {
  isVideoMode: boolean;
  isFal: boolean;
  providerKind: "fal" | "local" | "modal" | "runninghub";
  /** The video tiers this provider and workflow render (`videoQualityOptions`). */
  videoQualities: Array<{ value: string; label: string }>;
  falImageResolution: "1080p" | "2K";
  onFalImageResolutionChange: (value: "1080p" | "2K") => void;
  falImageQuality: "low" | "medium" | "high";
  onFalImageQualityChange: (value: "low" | "medium" | "high") => void;
  aspectValue: string;
  onAspectChange: (value: string) => void;
  qualityValue: string;
  onQualityChange: (value: string) => void;
  priceText: string;
  duration: number;
  frameCount: number;
  onDurationChange: (seconds: number) => void;
  batchCount: BatchCount;
  onBatchCountChange: (count: BatchCount) => void;
  /** A chosen workflow plugin's own [shortest, longest] take, within the project format's range. */
  workflowDurationS?: [number, number] | null;
}) {
  const t = useT();
  const minimumDuration = workflowDurationS
    ? Math.max(MIN_DURATION_S, Math.ceil(workflowDurationS[0]))
    : isFal ? FAL_VIDEO_MIN_DURATION_S : MIN_DURATION_S;
  const maximumDuration = workflowDurationS ? Math.min(MAX_DURATION_S, Math.floor(workflowDurationS[1])) : MAX_DURATION_S;
  return (
    <div className="absolute bottom-full right-0 mb-2 w-60 p-2.5 rounded-2xl bg-surface-2 border border-hairline shadow-2xl space-y-2.5 z-50">
      {/* Resolution & Quality Selector for FAL Image */}
      {!isVideoMode && isFal && (
        <>
          <div className="space-y-1">
            <span className="text-2xs text-ink-dim">{t("createBar.resolution")}</span>
            <Segmented
              options={[
                { value: "1080p", label: "1080p" },
                { value: "2K", label: "1440p" },
              ]}
              value={falImageResolution}
              onChange={(val) => onFalImageResolutionChange(val as "1080p" | "2K")}
            />
          </div>
          <div className="space-y-1">
            <span className="text-2xs text-ink-dim">{t("createBar.quality")}</span>
            <Segmented
              options={[
                { value: "low", label: t("quality.low") },
                { value: "medium", label: t("quality.medium") },
                { value: "high", label: t("quality.high") },
              ]}
              value={falImageQuality}
              onChange={(val) => onFalImageQualityChange(val as "low" | "medium" | "high")}
            />
          </div>
        </>
      )}

      {/* Aspect Ratio */}
      <Segmented
        options={ASPECT_RATIOS.map((r) => ({
          value: r,
          label: (
            <span className="flex items-center justify-center gap-1.5">
              <span className="text-xs">{r === "9:16" ? "▯" : "▭"}</span>
              <span>{r}</span>
            </span>
          ),
        }))}
        value={aspectValue}
        onChange={onAspectChange}
      />

      {/* Video tiers on every provider; Local/Modal image tiers (FAL's are above). */}
      {isVideoMode ? (
        <Segmented options={videoQualities} value={qualityValue} onChange={onQualityChange} />
      ) : !isFal && (
        <Segmented
          options={IMAGE_QUALITIES.map((q) => ({ value: q, label: qualityLabel(q) }))}
          value={qualityValue}
          onChange={onQualityChange}
        />
      )}

      {/* Local has no provider charge. Modal and RunningHub show the forecast intake reserves,
          bounded from measured jobs of the same model; unknown until one exists. */}
      <div className="px-2 py-1.5 rounded-lg bg-surface-1 text-xs text-ink-dim flex items-center justify-between border border-hairline">
        <span>{t("createBar.price")}</span>
        <span className="text-ink font-medium">
          {isFal || providerKind === "modal" || providerKind === "runninghub"
            ? priceText
            : providerKind === "local"
            ? t("createBar.priceLocal")
            : t("createBar.estimateUnavailable")}
        </span>
      </div>

      {/* Duration: Local and Modal from 2 s, FAL from its endpoint's minimum. */}
      {isVideoMode && (
        <div className="space-y-1.5 px-0.5 pt-0.5">
          <input
            type="range"
            min={minimumDuration}
            max={maximumDuration}
            step={1}
            value={duration}
            onChange={(e) => onDurationChange(Number(e.target.value))}
            className="w-full accent-white cursor-pointer"
          />
          <div className="flex justify-between text-2xs text-ink-faint">
            <span>{minimumDuration}s</span>
            <span className="text-ink font-medium">
              {duration}s · {frameCount} frames
            </span>
            <span>{maximumDuration}s</span>
          </div>
        </div>
      )}

      {/* Batch Multiplier (x1–x4) */}
      <Segmented
        options={[
          { value: "1", label: "x1" },
          { value: "2", label: "x2" },
          { value: "3", label: "x3" },
          { value: "4", label: "x4" },
        ]}
        value={String(batchCount)}
        onChange={(val) => onBatchCountChange(Number(val) as BatchCount)}
      />
    </div>
  );
}
