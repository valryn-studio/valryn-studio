import React, { useEffect, useRef } from "react";
import { useT } from "@/src/i18n";
import { Icon, ICON_STROKE } from "../icons";
import { useMediaName } from "../media-names";
import { formatMediaTimestamp } from "../timestamps";
import type { MediaLightboxHistoryItem } from "./types";

/** History cards indent this much per lineage step, up to HISTORY_MAX_INDENT steps. */
const HISTORY_INDENT_PX = 16;
const HISTORY_MAX_INDENT = 3;

interface HistoryProps {
  history: MediaLightboxHistoryItem[];
  mediaId?: string | null;
  onSelect?: (id: string) => void;
}

/** A long history opens on the version being shown, not on its base. */
function useShownInView(mediaId: string | null | undefined, inline: ScrollLogicalPosition) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[aria-current='true']")?.scrollIntoView({ block: "nearest", inline });
  }, [mediaId, inline]);
  return ref;
}

/** A stack's versions as small thumbnails in the header. */
export function HistoryStrip({ history, mediaId, onSelect }: HistoryProps) {
  const t = useT();
  const mediaName = useMediaName();
  const stripRef = useShownInView(mediaId, "center");
  return (
    <div
      ref={stripRef}
      className="mx-auto flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-white/5 border border-white/10 overflow-x-auto scrollbar-none max-w-[45%]"
    >
      {history.map((entry) => {
        const active = entry.id === mediaId;
        const parent = entry.parentId ? history.find((other) => other.id === entry.parentId) : undefined;
        return (
          <button
            key={entry.id}
            type="button"
            onClick={() => onSelect?.(entry.id)}
            aria-current={active ? "true" : undefined}
            aria-label={`${entry.step} · ${entry.kindLabel}`}
            title={`${entry.step} · ${entry.kindLabel} — ${mediaName(entry.title)}${parent ? ` (${t("lightbox.madeFrom", { name: mediaName(parent.title) })})` : ""}`}
            className={`relative flex-none w-9 h-6 rounded overflow-hidden transition-all cursor-pointer ${
              active ? "ring-2 ring-accent opacity-100" : "opacity-60 hover:opacity-100"
            }`}
          >
            {entry.thumb ? (
              <img src={entry.thumb} alt="" className="w-full h-full object-cover" />
            ) : (
              <div className="w-full h-full bg-white/10 flex items-center justify-center text-2xs text-white/70 font-mono">
                {entry.step}
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** A stack's versions as a tree in the panel, each with its step, prompt and what it was made from. */
export function HistoryPanel({ history, mediaId, onSelect, onDeleteStack }: HistoryProps & { onDeleteStack?: () => void }) {
  const t = useT();
  const mediaName = useMediaName();
  const listRef = useShownInView(mediaId, "nearest");
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto px-4 pb-4 space-y-2.5">
        <div className="relative space-y-2.5">
          {history.map((entry) => {
            const active = entry.id === mediaId;
            const parent = entry.parentId ? history.find((other) => other.id === entry.parentId) : undefined;
            // Entries arrive parent-first, so indenting by depth draws the branches as a tree.
            const depth = Math.min(Math.max(entry.step - 1, 0), HISTORY_MAX_INDENT);
            return (
              <div
                key={entry.id}
                className="relative"
                style={depth ? { paddingLeft: depth * HISTORY_INDENT_PX } : undefined}
                data-history-depth={depth}
              >
                {depth > 0 && (
                  <div
                    className="absolute -top-2.5 h-10 w-2.5 border-l border-b border-white/20 rounded-bl-md"
                    style={{ left: depth * HISTORY_INDENT_PX - 12 }}
                    aria-hidden="true"
                  />
                )}
                <button
                  type="button"
                  onClick={() => onSelect?.(entry.id)}
                  aria-current={active ? "true" : undefined}
                  className={`w-full text-left rounded-xl border p-2.5 transition-colors cursor-pointer ${
                    active ? "border-accent bg-white/10" : "border-white/10 bg-white/[0.03] hover:bg-white/[0.07]"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <div className="relative flex-none w-20 aspect-video rounded-lg overflow-hidden bg-black/50 border border-white/10">
                      {entry.thumb && <img src={entry.thumb} alt="" loading="lazy" className="w-full h-full object-cover" />}
                      <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-black/75 text-2xs font-mono text-white leading-none">
                        {entry.step}
                      </span>
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-medium text-white">{entry.kindLabel}</span>
                        {entry.isCurrent && (
                          <span className="px-1.5 py-0.5 rounded-full bg-accent text-bg text-2xs font-medium leading-none">
                            {t("videos.current")}
                          </span>
                        )}
                        {entry.isFavorite && !entry.isCurrent && (
                          <Icon.favorite size={11} strokeWidth={2} className="fill-accent text-accent flex-none" />
                        )}
                      </div>
                      <div className="text-2xs text-white/60 truncate mt-0.5">{mediaName(entry.title)}</div>
                      {parent && (
                        <div className="text-2xs text-white/60 truncate mt-0.5">
                          {t("lightbox.madeFrom", { name: mediaName(parent.title) })}
                        </div>
                      )}
                      {entry.created_at && <div className="text-2xs text-ink-faint mt-0.5">{formatMediaTimestamp(entry.created_at)}</div>}
                    </div>
                  </div>
                  {entry.prompt && <p className="mt-2 text-2xs text-white/70 line-clamp-2 leading-relaxed">{entry.prompt}</p>}
                </button>
              </div>
            );
          })}
        </div>
      </div>
      {onDeleteStack && (
        <div className="flex-none px-4 py-3 border-t border-white/10">
          <button
            type="button"
            onClick={onDeleteStack}
            className="w-full py-2 px-3 rounded-xl border border-danger/40 text-danger hover:bg-danger/10 text-xs font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <Icon.delete size={13} strokeWidth={ICON_STROKE} />
            <span>{t("library.deleteStack", { count: history.length })}</span>
          </button>
        </div>
      )}
    </div>
  );
}
