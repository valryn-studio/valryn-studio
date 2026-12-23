"use client";

import React, { useEffect, useRef, useState } from "react";
import { Icon, ICON_STROKE } from "./icons";
import { frameClass } from "./frame";
import type { ActiveJob } from "./queue-state";
import { useT } from "@/src/i18n";

/** Providers by the names the studio controls use; these are product names and stay as they are. */
const PROVIDER_NAMES: Record<string, string> = { fal: "FAL.AI", local: "Local", modal: "Modal", runninghub: "RunningHub" };
export function providerName(provider: string | null | undefined) {
  return provider ? (PROVIDER_NAMES[provider] ?? provider) : null;
}

/** "0:42", "12:05" or "1:02:05". */
export function formatElapsed(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** How long it has been running, ticking each second; from when it started, else from when it was first seen running. */
function useElapsed(startedAt: string | null | undefined, running: boolean) {
  const seen = useRef<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) {
      seen.current = null;
      return;
    }
    if (seen.current === null) seen.current = Date.now();
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (!running) return null;
  // SQLite's datetime('now') is UTC without a zone mark.
  const parsed = startedAt ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(startedAt) ? startedAt : `${startedAt.replace(" ", "T")}Z`) : NaN;
  const from = Number.isFinite(parsed) ? parsed : (seen.current ?? now);
  return formatElapsed(now - from);
}

export interface GeneratingCardProps {
  job: ActiveJob;
  aspectRatio?: "16:9" | "9:16" | string;
  onCancel?: (jobId: string) => void;
  className?: string;
}

export function GeneratingCard({ job, aspectRatio = "16:9", onCancel, className = "" }: GeneratingCardProps) {
  const t = useT();
  const isImage = job.type === "image_generate";
  const isRunning = job.status === "running";
  const percent = Math.max(0, Math.min(100, Math.round((job.progress || 0) * 100)));
  const elapsed = useElapsed(isRunning ? job.startedAt : null, isRunning);
  // What it is being made with, as the job was queued; the prompt itself is in the title.
  const made = [providerName(job.provider), job.model].filter(Boolean).join(" · ");
  const fallback = isImage ? t("generating.image") : t("generating.video");

  return (
    <div
      className={`group relative flex flex-col justify-between rounded-2xl overflow-hidden bg-surface-2/90 border border-hairline select-none transition-all ${frameClass(
        aspectRatio,
      )} ${className}`}
    >
      {/* Background ambient shimmer & pulse */}
      <div className="absolute inset-0 bg-gradient-to-br from-surface-2/30 via-transparent to-surface-1/40 pointer-events-none animate-pulse" />

      {/* Top Bar: Media Type Icon & Status / Percentage */}
      <div className="relative z-10 flex items-center justify-between p-3 sm:p-4">
        <div className="flex items-center gap-1.5 text-ink-faint">
          {isImage ? (
            <Icon.image size={18} strokeWidth={ICON_STROKE} className="opacity-70" />
          ) : (
            <Icon.video size={18} strokeWidth={ICON_STROKE} className="opacity-70" />
          )}
        </div>

        <div className="flex items-center gap-2">
          {isRunning ? (
            <span className="text-xs font-mono text-ink tracking-tight font-medium bg-surface-1/80 backdrop-blur-sm px-2.5 py-0.5 rounded-full border border-hairline tabular-nums shadow-sm">
              {percent}%
            </span>
          ) : (
            <span className="text-xs text-ink-dim tracking-tight font-medium bg-surface-1/80 backdrop-blur-sm px-2.5 py-0.5 rounded-full border border-hairline shadow-sm">
              {t("generating.queued")}
            </span>
          )}
        </div>
      </div>

      {/* Center: Standard In-Progress Spinner */}
      <div className="relative z-10 flex-1 flex items-center justify-center pointer-events-none">
        <Icon.spinner size={28} strokeWidth={ICON_STROKE} className={`animate-spin ${isRunning ? "text-ink" : "text-ink-dim/70"}`} />
      </div>

      {/* Bottom Bar: Prompt Excerpt & Cancel Action */}
      <div className="relative z-10 flex items-center justify-between p-3 sm:p-4 gap-2 bg-gradient-to-t from-surface-1/90 via-surface-1/50 to-transparent">
        <p className="flex-1 min-w-0 flex items-center gap-2 text-xs text-ink-dim" title={job.prompt || fallback}>
          <span className={`truncate ${made ? "font-mono text-2xs" : "font-sans font-light"}`}>{made || fallback}</span>
          {elapsed && (
            <span
              className="flex-none font-mono text-2xs tabular-nums text-ink-faint"
              aria-label={t("generating.elapsed", { time: elapsed })}
            >
              {elapsed}
            </span>
          )}
        </p>

        {onCancel && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onCancel(job.id);
            }}
            className="opacity-0 group-hover:opacity-100 p-1 rounded-full text-ink-faint hover:text-fail hover:bg-surface-2 transition-all flex-none"
            title={t("generating.cancel")}
            aria-label={t("generating.cancel")}
          >
            <Icon.close size={14} strokeWidth={ICON_STROKE} />
          </button>
        )}
      </div>

      {/* Sleek bottom progress bar */}
      <div className="absolute bottom-0 inset-x-0 h-1 bg-surface-1/60 overflow-hidden">
        <div
          className={`h-full bg-accent/80 transition-all duration-300 ${isRunning ? "animate-pulse" : "opacity-40"}`}
          style={{ width: `${isRunning ? Math.max(5, percent) : 0}%` }}
        />
      </div>
    </div>
  );
}
