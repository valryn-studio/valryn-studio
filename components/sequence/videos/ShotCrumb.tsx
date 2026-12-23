import React from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { useT } from "@/src/i18n";

const STEP =
  "p-1 rounded-full text-ink-dim hover:text-ink hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer";

/** A shot page's way back, named by its scene and shot, with the steps to the shots before and after in the film. */
export function ShotCrumb({
  title,
  onBack,
  onPrev,
  onNext,
}: {
  /** "Scene · Shot", as the folder is titled. */
  title?: string;
  onBack: () => void;
  onPrev?: (() => void) | null;
  onNext?: (() => void) | null;
}) {
  const t = useT();
  const name = title || t("videos.title");
  const at = name.lastIndexOf(" · ");
  const scene = at < 0 ? name : name.slice(0, at);
  const shot = at < 0 ? "" : name.slice(at + 3);
  return (
    <>
      <button
        type="button"
        onClick={onBack}
        title={title}
        className="inline-flex min-w-0 items-center gap-1.5 text-xs text-ink-dim hover:text-ink transition-colors"
      >
        <Icon.chevron size={12} strokeWidth={ICON_STROKE} className="rotate-90 flex-none" />
        {/* The shot's name matters most here: a narrow window leaves the scene's out, a tight one shortens it first. */}
        <span className={`min-w-8 shrink-[20] truncate ${shot ? "hidden xl:inline" : ""}`}>{scene}</span>
        {shot && (
          <span className="min-w-0 truncate">
            <span className="hidden xl:inline">· </span>
            {shot}
          </span>
        )}
      </button>
      {(onPrev !== undefined || onNext !== undefined) && (
        <span className="flex items-center gap-0.5 flex-none">
          <button
            type="button"
            onClick={onPrev ?? undefined}
            disabled={!onPrev}
            className={STEP}
            title={t("videos.prevShot")}
            aria-label={t("videos.prevShot")}
          >
            <Icon.stepBack size={14} strokeWidth={ICON_STROKE} />
          </button>
          <button
            type="button"
            onClick={onNext ?? undefined}
            disabled={!onNext}
            className={STEP}
            title={t("videos.nextShot")}
            aria-label={t("videos.nextShot")}
          >
            <Icon.stepForward size={14} strokeWidth={ICON_STROKE} />
          </button>
        </span>
      )}
    </>
  );
}
