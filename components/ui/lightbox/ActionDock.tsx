import React from "react";
import { useT } from "@/src/i18n";
import { Icon, ICON_STROKE } from "../icons";
import type { MediaLightboxAction } from "./types";

/** What can be done with the open file: favorite, Reuse Prompt, and the rest behind the dots. */
export function ActionDock({
  isFavorite,
  onToggleFavorite,
  onReusePrompt,
  reusePromptTooltip,
  actions,
  menuOpen,
  setMenuOpen,
}: {
  isFavorite?: boolean;
  onToggleFavorite?: (favorite: boolean) => void;
  onReusePrompt?: () => void;
  reusePromptTooltip?: string;
  actions: MediaLightboxAction[];
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
}) {
  const t = useT();
  if (!onToggleFavorite && !onReusePrompt && actions.length === 0) return null;
  const divider = <div className="h-4 w-px bg-black/10 mx-0.5" />;
  return (
    <div className="flex-none flex justify-center">
      <div
        className="relative z-40 flex items-center gap-1.5 p-1.5 rounded-full bg-menu text-menu-ink shadow-2xl border border-menu-line"
        onClick={(e) => e.stopPropagation()}
      >
        {onToggleFavorite && (
          <button
            type="button"
            onClick={() => onToggleFavorite(!isFavorite)}
            className={`p-2 rounded-full transition-colors flex items-center justify-center cursor-pointer ${
              isFavorite ? "text-black" : "text-black/50 hover:text-black hover:bg-menu-hover"
            }`}
            title={`${isFavorite ? t("card.favorited") : t("card.markFavorite")} (F)`}
            aria-label={isFavorite ? t("lightbox.unfavorite") : t("lightbox.favorite")}
            aria-keyshortcuts="F"
          >
            <Icon.favorite size={15} strokeWidth={2} className={isFavorite ? "fill-black text-black" : "text-black/70"} />
          </button>
        )}

        {onToggleFavorite && (onReusePrompt || actions.length > 0) && divider}

        {onReusePrompt && (
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              onReusePrompt();
            }}
            className="px-3 py-1.5 rounded-full text-black/80 hover:text-black hover:bg-menu-hover text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
            title={reusePromptTooltip || t("card.reusePrompt")}
          >
            <Icon.reuse size={13} strokeWidth={2} />
            <span>{t("card.reusePrompt")}</span>
          </button>
        )}

        {actions.length > 0 && divider}

        {actions.length > 0 && (
          <div className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen(!menuOpen)}
              className={`p-2 rounded-full transition-colors flex items-center justify-center cursor-pointer ${
                menuOpen ? "bg-black text-white" : "text-black/70 hover:text-black hover:bg-menu-hover"
              }`}
              title={t("lightbox.moreOptions")}
              aria-label={t("lightbox.moreOptions")}
            >
              <Icon.dots size={15} strokeWidth={ICON_STROKE} />
            </button>
            {menuOpen && (
              <div className="absolute bottom-full mb-2.5 right-0 min-w-[150px] bg-menu border border-menu-line rounded-xl p-1 shadow-2xl z-50 text-menu-ink animate-in fade-in zoom-in-95 duration-100">
                {actions.map((action, idx) => {
                  const ActionIcon = action.icon;
                  const isDanger = action.tone === "danger";
                  if (action.href) {
                    return (
                      <a
                        key={idx}
                        href={action.href}
                        download={action.download}
                        onClick={() => setMenuOpen(false)}
                        className="w-full px-3 py-2 text-xs text-left rounded-lg text-black hover:bg-menu-hover transition-colors flex items-center gap-2.5 font-normal cursor-pointer"
                      >
                        {ActionIcon && <ActionIcon size={14} strokeWidth={ICON_STROKE} className="text-black/70 flex-none" />}
                        <span className="truncate">{action.label}</span>
                      </a>
                    );
                  }
                  return (
                    <button
                      key={idx}
                      type="button"
                      disabled={action.disabled}
                      title={action.title}
                      onClick={() => {
                        setMenuOpen(false);
                        action.onClick?.();
                      }}
                      className={`w-full px-3 py-2 text-xs text-left rounded-lg transition-colors flex items-center gap-2.5 font-normal cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                        isDanger ? "text-fail-ink hover:bg-fail/10" : "text-black hover:bg-menu-hover"
                      }`}
                    >
                      {ActionIcon && (
                        <ActionIcon
                          size={14}
                          strokeWidth={ICON_STROKE}
                          className={`${isDanger ? "text-fail-ink" : "text-black/70"} flex-none`}
                        />
                      )}
                      <span className="truncate">{action.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
