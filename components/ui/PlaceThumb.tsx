"use client";

import React, { useEffect, useState } from "react";
import { Icon, ICON_STROKE } from "./icons";

/** The small widescreen picture that heads a row: what the row is about, else its icon. */
export function PlaceThumb({ src, icon }: { src: string | null; icon: keyof typeof Icon }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  const Fallback = Icon[icon];
  return (
    <span
      className="flex h-9 w-16 flex-none items-center justify-center overflow-hidden rounded-md bg-surface-2 text-ink-faint"
      aria-hidden
    >
      {src && !broken ? (
        <img src={src} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} className="h-full w-full object-cover" />
      ) : (
        <Fallback size={14} strokeWidth={ICON_STROKE} />
      )}
    </span>
  );
}
