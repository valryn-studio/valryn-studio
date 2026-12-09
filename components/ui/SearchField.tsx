"use client";

import React from "react";
import { Icon, ICON_STROKE } from "./icons";
import { useT } from "@/src/i18n";

/**
 * Filter a wall of thumbnails by name.
 *
 * One field, the same shape in every library, sitting in each view's own header
 * beside the title. A project reaches dozens of stills, takes, assets and shots
 * inside an afternoon, and past that point scanning a grid is not finding —
 * it is scrolling and hoping.
 *
 * Client-side and instant, over rows the view has already loaded. There is no
 * request behind it: these libraries are hundreds of rows, not millions, and a
 * round-trip per keystroke would make the fast case slow to solve a problem
 * this app does not have.
 */
export function SearchField({
  value,
  onChange,
  placeholder,
  label,
  className = "relative flex-1 min-w-40 max-w-xs",
  inputClassName = "w-full pl-8 pr-8 py-1.5 rounded-full bg-surface-1 border border-hairline text-xs text-ink placeholder:text-ink-faint focus:outline-none focus:border-ink/30 transition-colors",
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  /** The field's name for a screen reader; the placeholder is not one. */
  label?: string;
  className?: string;
  inputClassName?: string;
}) {
  const t = useT();
  return (
    <div className={className}>
      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none">
        <Icon.search size={13} strokeWidth={ICON_STROKE} />
      </span>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // Escape clears a query first; only an empty field lets it close the dialog or view around it.
          if (e.key !== "Escape" || !value) return;
          e.stopPropagation();
          e.nativeEvent.stopImmediatePropagation();
          onChange("");
        }}
        aria-label={label ?? placeholder ?? t("search.placeholder")}
        placeholder={placeholder ?? t("search.placeholder")}
        className={inputClassName}
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          title={t("search.clear")}
          aria-label={t("search.clear")}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink transition-colors"
        >
          <Icon.close size={12} strokeWidth={ICON_STROKE} />
        </button>
      )}
    </div>
  );
}

/**
 * Does any of these fields contain the query?
 *
 * Case-insensitive substring over whatever the caller considers this row's
 * name. Nulls are skipped rather than stringified — "null" matching a search
 * for "nu" is the kind of bug that only shows up in a demo.
 */
export function matchesQuery(query: string, ...fields: Array<string | null | undefined>): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => typeof f === "string" && f.toLowerCase().includes(q));
}

/** Shown in place of a grid when a search excluded everything. */
export function NoSearchResults({ query, noun }: { query: string; noun: string }) {
  const t = useT();
  return (
    <div className="py-16 text-center space-y-1">
      <p className="text-xs text-ink-dim">{t("search.noMatch", { noun, query })}</p>
      <p className="text-2xs text-ink-faint">{t("search.clearHint")}</p>
    </div>
  );
}
