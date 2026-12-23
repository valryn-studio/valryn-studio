import React from "react";

/** A library's filter: one pressed tab of a few, in the page's header. */
export function FilterTabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  /** The group's name, for a screen reader. */
  label?: string;
}) {
  return (
    <div
      role={label ? "group" : undefined}
      aria-label={label}
      className="flex flex-none items-center gap-1 whitespace-nowrap bg-surface-2/60 p-0.5 rounded-block border border-hairline text-2xs"
    >
      {tabs.map((tab) => (
        <button
          key={tab.value || "all"}
          type="button"
          aria-pressed={value === tab.value}
          onClick={() => onChange(tab.value)}
          className={`px-2.5 py-1 rounded transition-colors ${
            value === tab.value ? "bg-surface-1 text-ink shadow-sm font-medium" : "text-ink-dim hover:text-ink"
          }`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}
