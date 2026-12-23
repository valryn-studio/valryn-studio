import React, { type ReactNode, type RefObject } from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { useT } from "@/src/i18n";
import type { ProviderEntry, ProviderKind } from "./gating";
import type { VideoWorkflowOption } from "./video-workflows";

/*
  The controls that set how the render is made, between the prompt and Send:
  the model chip (with its Turbo and Breeze entries), where it runs, and the
  settings pill. Every value is owned by the bar; these only render and report.
*/

/** The model chip: a plain label, or, where there is a workflow to pick, the menu that picks it. */
export function ModelChip({
  showMenu,
  kind,
  modelLabel,
  chipLabel,
  options,
  selectedKey,
  open,
  onToggle,
  onSelect,
  disabled,
  menuRef,
}: {
  showMenu: boolean;
  kind: "video" | "image" | "audio";
  modelLabel: string;
  chipLabel: string;
  options: VideoWorkflowOption[];
  selectedKey: string | undefined;
  open: boolean;
  onToggle: () => void;
  onSelect: (option: VideoWorkflowOption) => void;
  disabled: boolean;
  menuRef: RefObject<HTMLDivElement | null>;
}) {
  const t = useT();
  if (!showMenu) {
    return (
      <div
        className={`flex items-center px-2.5 py-1 rounded-full bg-surface-2 border border-hairline text-xs text-ink${disabled ? " opacity-40" : ""}`}
        title={modelLabel}
      >
        <span>{modelLabel}</span>
      </div>
    );
  }
  return (
    <div ref={menuRef} className="relative">
      <button
        type="button"
        onClick={onToggle}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t(
          kind === "video" ? "createBar.videoWorkflow" : kind === "audio" ? "createBar.speechModel" : "createBar.imageWorkflow",
          { name: chipLabel },
        )}
        className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-surface-2 border border-hairline text-xs text-ink hover:border-ink/30 transition-colors${disabled ? " opacity-40 pointer-events-none" : ""}`}
        title={chipLabel}
      >
        <span>{chipLabel}</span>
        <Icon.chevronDown size={11} strokeWidth={ICON_STROKE} className="text-ink-dim" />
      </button>
      {open && (
        <div
          className="absolute bottom-full right-0 mb-2 min-w-[11rem] w-max max-w-[min(20rem,calc(100vw-2rem))] p-1 rounded-xl bg-surface-1 border border-hairline shadow-2xl z-50"
          role="menu"
        >
          {options.map((option) => {
            const isSelected = option.key === selectedKey;
            return (
              <button
                key={option.key}
                type="button"
                role="menuitemradio"
                aria-checked={isSelected}
                onClick={() => onSelect(option)}
                className={`w-full px-3 py-1.5 rounded-lg flex items-center justify-between gap-3 text-xs text-left transition-colors ${isSelected ? "bg-surface-2 text-ink" : "text-ink-dim hover:bg-surface-2 hover:text-ink"}`}
              >
                <span className="truncate">{option.name}</span>
                <span className="text-2xs text-ink-faint flex-none">{option.note}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Where this render runs: the selected provider, or another ready one for this bar only. */
export function RunOnSelect({
  runnable,
  value,
  onChange,
}: {
  runnable: ProviderEntry[];
  value: ProviderKind;
  onChange: (provider: ProviderKind) => void;
}) {
  const t = useT();
  return (
    <select
      aria-label={t("createBar.runOn")}
      title={t("createBar.runOnTitle")}
      value={value}
      onChange={(event) => onChange(event.target.value as ProviderKind)}
      className="px-2.5 py-1 rounded-full bg-surface-2 border border-hairline text-xs text-ink"
    >
      {runnable.map((p) => (
        <option key={p.provider} value={p.provider}>
          {p.provider === "fal" ? "FAL" : p.provider === "modal" ? "Modal" : p.provider === "runninghub" ? "RunningHub" : "Local"}
        </option>
      ))}
    </select>
  );
}

/**
 * The settings pill, and the popover it opens upwards (`children`).
 *
 * The pill names the generator. Frames and References run different
 * checkpoints and read the shot's inputs differently, so which one is armed is
 * not a preference to be discovered by opening a menu — and the only other
 * clue is the shape of the row above, which for an empty References shot is
 * nothing at all.
 */
export function SettingsPill({
  containerRef,
  label,
  onToggle,
  disabled,
  children,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  label: string;
  onToggle: () => void;
  disabled: boolean;
  children: ReactNode;
}) {
  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={onToggle}
        disabled={disabled}
        className={`flex items-center gap-1 px-2.5 py-1 rounded-full bg-surface-2/80 hover:bg-surface-2 border border-hairline text-ink-dim hover:text-ink transition-colors text-xs${disabled ? " opacity-40 pointer-events-none" : ""}`}
      >
        <span>{label}</span>
        <Icon.chevron size={10} strokeWidth={ICON_STROKE} className="text-ink-faint" />
      </button>
      {children}
    </div>
  );
}
