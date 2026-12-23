"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "../ui/Dialog";
import { Icon, ICON_STROKE } from "../ui/icons";
import { useT, type MessageKey } from "@/src/i18n";
import { filterPlaces, type Place, type PlaceItem } from "./places";

const GROUP_KEYS: Record<PlaceItem["group"], MessageKey> = {
  tabs: "palette.groupTabs",
  scenes: "nav.scenes",
  shots: "palette.groupShots",
  references: "palette.groupReferences",
};
/** A long project lists thousands of shots; the palette shows the first matches. */
export const PALETTE_LIMIT = 60;

/**
 * Ctrl+K or Cmd+K: go anywhere in the project by typing. Every word of the
 * query must appear in a place's name or its second line; ↑/↓ choose, Enter
 * opens, Escape closes.
 */
export function CommandPalette({ places, onGo, onClose }: { places: PlaceItem[]; onGo: (place: Place) => void; onClose: () => void }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => filterPlaces(places, query).slice(0, PALETTE_LIMIT), [places, query]);
  useEffect(() => {
    setActive(0);
  }, [query]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const go = (item: PlaceItem | undefined) => {
    if (!item) return;
    onGo(item.place);
    onClose();
  };

  return (
    <Dialog
      label={t("palette.title")}
      onClose={onClose}
      closeOnScrim
      overlayClassName="fixed inset-0 bg-scrim/60 backdrop-blur-sm z-[70] flex items-start justify-center pt-[12vh] px-4 font-sans"
      className="w-full max-w-lg rounded-block bg-surface-1 border border-hairline shadow-2xl overflow-hidden"
    >
      <div className="flex items-center gap-2.5 px-4 border-b border-hairline">
        <Icon.search size={14} strokeWidth={ICON_STROKE} className="text-ink-faint flex-none" />
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setActive((index) => Math.min(matches.length - 1, index + 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActive((index) => Math.max(0, index - 1));
            } else if (event.key === "Enter") {
              event.preventDefault();
              go(matches[active]);
            }
          }}
          placeholder={t("palette.placeholder")}
          aria-label={t("palette.placeholder")}
          role="combobox"
          aria-expanded="true"
          aria-controls="command-palette-list"
          aria-activedescendant={matches[active] ? `command-palette-${active}` : undefined}
          className="flex-1 bg-transparent py-3 text-sm text-ink placeholder:text-ink-faint outline-none"
        />
        <kbd className="text-2xs text-ink-dim font-mono">Esc</kbd>
      </div>
      <div
        ref={listRef}
        id="command-palette-list"
        role="listbox"
        aria-label={t("palette.title")}
        className="max-h-[50vh] overflow-y-auto py-1.5"
      >
        {matches.length === 0 && <p className="px-4 py-6 text-center text-xs text-ink-dim">{t("palette.none")}</p>}
        {matches.map((item, index) => (
          <React.Fragment key={`${item.place.kind}-${"id" in item.place ? item.place.id : item.place.tab}`}>
            {(index === 0 || matches[index - 1].group !== item.group) && (
              <div className="px-4 pt-2 pb-1 text-2xs uppercase tracking-wider text-ink-dim">{t(GROUP_KEYS[item.group])}</div>
            )}
            <button
              type="button"
              role="option"
              id={`command-palette-${index}`}
              data-index={index}
              aria-selected={index === active}
              onMouseMove={() => setActive(index)}
              onClick={() => go(item)}
              className={`w-full text-left px-4 py-1.5 flex items-baseline gap-3 ${index === active ? "bg-surface-2 text-ink" : "text-ink-dim"}`}
            >
              <span className="text-xs text-ink truncate flex-none max-w-[60%]">{item.label}</span>
              {item.detail && <span className="text-2xs text-ink-dim truncate">{item.detail}</span>}
            </button>
          </React.Fragment>
        ))}
      </div>
    </Dialog>
  );
}
