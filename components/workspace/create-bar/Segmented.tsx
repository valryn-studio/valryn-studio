import React from "react";

export function Segmented({
  options,
  value,
  onChange,
}: {
  options: Array<{ value: string; label: React.ReactNode }>;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex rounded-full bg-surface-1 p-0.5 border border-hairline">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={`flex-1 py-1 rounded-full text-xs transition-all ${
            value === option.value ? "bg-accent text-bg font-medium" : "text-ink-dim hover:text-ink"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
