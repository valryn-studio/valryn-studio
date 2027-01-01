"use client";

import React, { useEffect, useState } from "react";
import { Dialog } from "../../ui/Dialog";
import { IntegerInput } from "../../ui/IntegerInput";
import { Tabs } from "../../ui/Tabs";
import { callOp } from "../../ui/ops";
import { useT } from "@/src/i18n";
import { DETAIL_OPTIONS, UPSCALER_OPTIONS, type DetailChoice, type UpscalerChoice } from "../../ui/upscalers";
import { languageLabel } from "./model";
import { SHARE_PRESET_NAMES, SHARE_PRESETS } from "@/src/media/share-presets";

/*
  Export, CapCut's way: one button, then what to make. The full film or a zip
  of picture, stems and subtitles for another editor (the agent's assemble
  job), at the cut's own size or upscaled first (upscale_film). Each upscale
  target shows its frame in the project's aspect, from upscale_film's plan
  (upscaling is free, on this computer). An upscale shows the upscaler and
  Add detail (SeedVR2 7B first), chosen here for each export: Auto (Proteus
  when Topaz is ready, else RTX VSR) without detail until changed. Share (fit size)
  writes the film and a copy sized for a platform's upload limit beside it
  (assemble's delivery), its frame and bitrate shown from the cut's plan. A film
  in more than one language exports one of them, or all: a file each, or one
  file with a sound and a subtitle track for each (not as a zip, and not with a
  share copy). Volume and color are the cut's own, set in the Inspector.
*/

export type ExportFormat = "film" | "zip";
export type ExportSize = "preview" | "1080p" | "1440p" | "2160p" | "share";
/** A share copy's limit: a platform preset, or a size in MB. */
export type ShareTarget = { preset: string } | { target_mb: number };
export type ExportChoice = {
  format: ExportFormat;
  size: ExportSize;
  share?: ShareTarget;
  upscaler?: UpscalerChoice;
  detail?: DetailChoice | boolean;
  /** One version, or all of them; neither is the main one. */
  language?: string;
  versions?: "separate" | "tracks";
};

const SIZE_LABELS: Record<Exclude<ExportSize, "preview" | "share">, string> = { "1080p": "1080p", "1440p": "2K", "2160p": "4K" };

type PlanTarget = { target: Exclude<ExportSize, "preview" | "share">; width: number; height: number };

type SharePlan = { preset: string; target_mb: number; width?: number; height?: number; video_kbps?: number; issue?: string };

/** The platforms offered first; any other size is Custom. */
const SHARE_OPTIONS = (["wechat", "whatsapp", "discord", "email"] as const).map((value) => ({ value, size: `${SHARE_PRESETS[value]} MB` }));

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <span className="text-2xs text-ink-faint">{label}</span>
      {children}
    </div>
  );
}

export function ExportDialog({
  projectId,
  languages,
  viewed,
  onExport,
  onClose,
}: {
  projectId: string;
  languages: string[];
  viewed: string | null;
  onExport: (choice: ExportChoice) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [format, setFormat] = useState<ExportFormat>("film");
  const [size, setSize] = useState<ExportSize>("preview");
  const [preset, setPreset] = useState<string>("wechat");
  const [customMb, setCustomMb] = useState(50);
  const [upscaler, setUpscaler] = useState<UpscalerChoice>("auto");
  const [detail, setDetail] = useState<DetailChoice>("none");
  // A language tag, or "separate" or "tracks" for all of them.
  const [picked, setPicked] = useState(viewed ?? "");
  const [shares, setShares] = useState<SharePlan[]>([]);
  const [previewFrame, setPreviewFrame] = useState<{ width: number; height: number } | null>(null);
  // Null until the plan answers.
  const [targets, setTargets] = useState<PlanTarget[] | null>(null);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    callOp<{ targets: PlanTarget[] }>(projectId, "upscale_film", { target: "1080p", plan: true })
      .then((plan) => {
        if (live) setTargets(plan.targets);
      })
      .catch((error) => {
        if (live) setTargetsError(error instanceof Error ? error.message : String(error));
      });
    callOp<{ share?: SharePlan[]; export_plan?: { frame: { width: number; height: number } } }>(projectId, "assemble", {
      cut: true,
      plan: true,
    })
      .then((plan) => {
        if (!live) return;
        setShares(plan.share ?? []);
        if (plan.export_plan?.frame) setPreviewFrame(plan.export_plan.frame);
      })
      .catch(() => {
        if (live) setShares([]);
      });
    return () => {
      live = false;
    };
  }, [projectId]);
  const formats: Array<{ value: ExportFormat; label: string }> = [
    { value: "film", label: t("export.fullFilm") },
    { value: "zip", label: t("export.tracksZip") },
  ];
  const sizes = [
    {
      value: "preview",
      label: previewFrame ? (
        <span className="block leading-tight">
          {t("export.preview")}
          <span className="block font-mono text-2xs opacity-85">
            {previewFrame.width}×{previewFrame.height}
          </span>
        </span>
      ) : (
        t("export.preview")
      ),
    },
    ...(targets ?? []).map((target) => ({
      value: target.target,
      label: (
        <span className="block leading-tight">
          {SIZE_LABELS[target.target]}
          <span className="block font-mono text-2xs opacity-85">
            {target.width}×{target.height}
          </span>
        </span>
      ),
    })),
    ...(format === "film" ? [{ value: "share", label: t("export.share") }] : []),
  ];
  const versions =
    languages.length < 2
      ? []
      : [
          ...languages.map((tag) => ({ value: tag, label: languageLabel(tag) })),
          ...(format === "film" ? [{ value: "separate", label: t("export.separate") }] : []),
          ...(format === "film" && size !== "share" ? [{ value: "tracks", label: t("export.tracks") }] : []),
        ];
  // A choice the format or size rules out falls back to the version being viewed.
  const version = versions.some((option) => option.value === picked) ? picked : (viewed ?? "");
  const sharePlan = shares.find((share) => share.preset === preset);
  const upscaling = size !== "preview" && size !== "share";
  return (
    <Dialog label={t("export.title")} onClose={onClose} className="w-full max-w-md">
      <div className="space-y-4 rounded-block border border-hairline bg-surface-1 p-6 shadow-2xl">
        <h3 className="text-base text-ink">{t("export.title")}</h3>
        <Field label={t("export.format")}>
          <Tabs
            fill
            tabs={formats}
            value={format}
            onChange={(value) => {
              setFormat(value as ExportFormat);
              if (value === "zip" && size === "share") setSize("preview");
            }}
          />
        </Field>
        <Field label={t("export.resolution")}>
          <Tabs fill tabs={sizes} value={size} onChange={(value) => setSize(value as ExportSize)} />
          {targetsError !== null && (
            <p role="alert" className="pt-1 text-2xs text-fail">
              {t("export.sizesFailed", { reason: targetsError })}
            </p>
          )}
        </Field>
        {versions.length > 0 && (
          <Field label={t("export.language")}>
            <div>
              <select
                aria-label={t("export.language")}
                value={version}
                onChange={(event) => setPicked(event.target.value)}
                className="rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink"
              >
                {versions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </Field>
        )}
        {size === "share" && format === "film" && (
          <Field label={t("export.shareTarget")}>
            <div className="flex items-center gap-2">
              <select
                aria-label={t("export.shareTarget")}
                value={preset}
                onChange={(event) => setPreset(event.target.value)}
                className="rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink"
              >
                {SHARE_OPTIONS.map((option) => (
                  <option
                    key={option.value}
                    value={option.value}
                  >{`${option.value === "email" ? t("export.shareEmail") : SHARE_PRESET_NAMES[option.value]} ${option.size}`}</option>
                ))}
                <option value="custom">{t("export.shareCustom")}</option>
              </select>
              {preset === "custom" && (
                <label className="flex items-center gap-1 text-xs text-ink-dim">
                  <IntegerInput
                    min={1}
                    max={4000}
                    value={customMb}
                    aria-label="MB"
                    onChange={(mb) => {
                      if (mb !== null) setCustomMb(mb);
                    }}
                    className="w-20 rounded-md border border-hairline bg-surface-2 px-2 py-1 text-xs text-ink"
                  />{" "}
                  MB
                </label>
              )}
            </div>
            {sharePlan && (
              <p className="pt-1 font-mono text-2xs text-ink-faint">
                {sharePlan.issue ?? `${sharePlan.width}×${sharePlan.height} · ${((sharePlan.video_kbps ?? 0) / 1000).toFixed(1)} Mb/s`}
              </p>
            )}
          </Field>
        )}
        {upscaling && (
          <>
            <Field label={t("upscale.upscaler")}>
              <div>
                <select
                  aria-label={t("upscale.upscaler")}
                  value={upscaler}
                  onChange={(event) => setUpscaler(event.target.value as UpscalerChoice)}
                  className="rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink"
                >
                  {UPSCALER_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {t(option.label)}
                    </option>
                  ))}
                </select>
              </div>
            </Field>
            <Field label={t("upscale.detail")}>
              <div>
                <select
                  aria-label={t("upscale.detail")}
                  value={detail}
                  onChange={(event) => setDetail(event.target.value as DetailChoice)}
                  className="rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-xs text-ink"
                >
                  {DETAIL_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {t(option.label)}
                    </option>
                  ))}
                </select>
              </div>
            </Field>
          </>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full px-3 py-1.5 text-xs text-ink-dim hover:bg-surface-2 hover:text-ink cursor-pointer"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onExport({
                format,
                size,
                ...(upscaling ? { upscaler, detail: detail === "none" ? false : detail } : {}),
                ...(!versions.length ? {} : version === "separate" || version === "tracks" ? { versions: version } : { language: version }),
                ...(size === "share" ? { share: preset === "custom" ? { target_mb: customMb } : { preset } } : {}),
              });
            }}
            className="rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-bg hover:bg-accent-hover cursor-pointer"
          >
            {t("export.title")}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
