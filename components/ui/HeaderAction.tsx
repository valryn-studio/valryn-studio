"use client";

import React from "react";
import { ICON_STROKE } from "./icons";

/** One action in a page's header: its icon and name. A narrower window shows the icon alone, named on hover, so the header stays one row. */
export function HeaderAction({
  icon: Glyph,
  label,
  title,
  busy = false,
  pressed,
  failed = false,
  iconOnly = false,
  onClick,
}: {
  icon: React.ElementType;
  label: string;
  /** What hovering says, where the name alone is not enough. */
  title?: string;
  busy?: boolean;
  /** For a mode that is on or off. */
  pressed?: boolean;
  failed?: boolean;
  /** Beside a title, where a name would crowd it. */
  iconOnly?: boolean;
  onClick: () => void;
}) {
  const tone = pressed
    ? "border-transparent bg-accent text-bg"
    : `border-hairline bg-surface-2 hover:bg-surface-2/70 ${failed ? "text-fail" : "text-ink-dim hover:text-ink"}`;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
      className={`flex h-8 min-w-8 flex-none cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full border text-xs transition-colors ${iconOnly ? "" : "min-[1400px]:px-3.5"} disabled:cursor-default disabled:opacity-50 ${tone}`}
    >
      <Glyph size={14} strokeWidth={ICON_STROKE} className={busy ? "animate-spin" : undefined} />
      {!iconOnly && <span className="hidden min-[1400px]:inline">{label}</span>}
    </button>
  );
}
