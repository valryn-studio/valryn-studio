import React from "react";
import Link from "next/link";
import { useT } from "@/src/i18n";
import { stylePresetKey } from "@/src/i18n/style-presets";
import { Icon, ICON_STROKE } from "../ui/icons";
import { StudioControls } from "../ui/StudioControls";
import { Wordmark } from "../ui/Wordmark";

/** The top bar: the project's name, then Go to, Activity, Jobs and the studio's own controls. */
export function WorkspaceHeader({
  name,
  stylePreset,
  pendingJobs,
  onOpenPalette,
  onOpenActivity,
  onOpenJobs,
  ...studio
}: {
  name: string;
  stylePreset?: string;
  pendingJobs: number;
  onOpenPalette: () => void;
  onOpenActivity: () => void;
  onOpenJobs: () => void;
} & React.ComponentProps<typeof StudioControls>) {
  const t = useT();
  const styleKey = stylePresetKey(stylePreset);
  return (
    <header className="h-12 border-b border-hairline bg-surface-1/40 flex items-center justify-between px-4 z-20 flex-none select-none">
      {/* Left: project name & breadcrumb */}
      <div className="flex items-center gap-3 min-w-0">
        <Link
          href="/"
          className="flex items-center gap-2 text-ink hover:opacity-80 transition-opacity group flex-none"
          title={t("workspace.backToProjects")}
        >
          <Wordmark className="h-4 w-auto" />
        </Link>

        <span className="text-ink-faint">/</span>

        <span className="text-xs font-light text-ink truncate max-w-xs">{name}</span>

        {styleKey && (
          <span className="hidden sm:inline-block text-2xs px-2 py-0.5 rounded-full bg-surface-2 text-ink-dim border border-hairline">
            {t(styleKey)}
          </span>
        )}
      </div>

      {/* Right: Actions & Drawers */}
      <div className="flex items-center gap-2 flex-none">
        <button
          type="button"
          onClick={onOpenPalette}
          className="px-2.5 py-1 rounded-full text-xs text-ink-dim hover:text-ink hover:bg-surface-2 transition-colors flex items-center gap-1.5 border border-hairline"
          title={t("palette.open")}
          aria-label={t("palette.title")}
        >
          <Icon.search size={13} strokeWidth={ICON_STROKE} />
          <kbd className="hidden md:inline font-mono text-2xs text-ink-dim">Ctrl K</kbd>
        </button>
        <button
          type="button"
          onClick={onOpenActivity}
          className="px-2.5 py-1 rounded-full text-xs text-ink-dim hover:text-ink hover:bg-surface-2 transition-colors flex items-center gap-1.5 border border-hairline"
          title={t("activity.open")}
        >
          <Icon.activity size={13} strokeWidth={ICON_STROKE} />
          <span className="hidden sm:inline">{t("activity.title")}</span>
        </button>
        <button
          type="button"
          onClick={onOpenJobs}
          className="px-2.5 py-1 rounded-full text-xs text-ink-dim hover:text-ink hover:bg-surface-2 transition-colors flex items-center gap-1.5 border border-hairline"
          title={t("workspace.openJobs")}
        >
          <Icon.queue size={13} strokeWidth={ICON_STROKE} className={pendingJobs > 0 ? "text-accent" : ""} />
          <span className="hidden sm:inline">{t("workspace.jobs")}</span>
          {pendingJobs > 0 && (
            <span className="px-1.5 py-px rounded-full bg-accent text-bg font-mono text-2xs font-medium">{pendingJobs}</span>
          )}
        </button>

        <StudioControls {...studio} />
      </div>
    </header>
  );
}
