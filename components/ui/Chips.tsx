"use client";

import React from "react";

/**
 * A labelled row of pill toggles; the chosen one is raised, never the white of a main action. `value` may be
 * null when nothing is chosen, and the caller decides what a click on the
 * chosen pill means (keep it, or clear it).
 */
export function Chips<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Array<{ value: T; label: string }>;
  value: T | null;
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1 text-xs">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={`px-2.5 py-1 rounded-full border ${value === option.value ? "bg-surface-2 text-ink border-ink-faint font-medium" : "text-ink-dim border-hairline hover:text-ink"}`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
