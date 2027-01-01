import React from "react";

export interface TabOption<T extends string> {
  value: T;
  label: React.ReactNode;
  /** For an icon alone: its name and tooltip. */
  name?: string;
}

/** Switches views, filters a library or picks one of a few settings: every choice shows, and the current one is raised. */
export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  fill = false,
}: {
  tabs: ReadonlyArray<TabOption<T>>;
  value: T;
  onChange: (value: T) => void;
  /** The group's name, for a screen reader. */
  label?: string;
  /** Share the width of a narrow panel evenly. */
  fill?: boolean;
}) {
  return (
    <div
      role={label ? "group" : undefined}
      aria-label={label}
      className={`flex flex-none items-center whitespace-nowrap rounded-full border border-hairline bg-surface-1 p-0.5 text-xs ${fill ? "w-full" : ""}`}
    >
      {tabs.map((tab) => (
        <button
          key={tab.value || "all"}
          type="button"
          aria-pressed={value === tab.value}
          aria-label={tab.name}
          title={tab.name}
          onClick={() => onChange(tab.value)}
          className={`cursor-pointer rounded-full py-1 transition-colors ${fill ? "flex-1 px-1" : "px-2.5"} ${
            value === tab.value ? "bg-surface-2 text-ink font-medium" : "text-ink-dim hover:text-ink"
          }`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}
