import React from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { REFERENCE_SLOTS } from "@/src/prompt/shot-mode";
import { useT } from "@/src/i18n";

/*
  The ends of the bar's bottom row: what goes in and where it lands on the
  left, and on the right what Send costs and Send itself.
*/

/** `+`: references for what is being made, or for a sound the take it follows. */
export function AddReferenceButton({
  forTake,
  hasTake,
  full,
  onClick,
}: {
  /** A sound's take rather than references. */
  forTake: boolean;
  hasTake: boolean;
  /** The request is about as much as it can be (`REFERENCE_SLOTS`). */
  full: boolean;
  onClick: () => void;
}) {
  const t = useT();
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!forTake && full}
      className="p-1.5 rounded-full hover:bg-surface-2 text-ink-dim hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent transition-colors flex items-center justify-center"
      title={
        forTake
          ? hasTake
            ? t("createBar.replaceTake")
            : t("createBar.addTake")
          : full
            ? t("createBar.referenceLimit", { count: REFERENCE_SLOTS })
            : t("createBar.addReferences")
      }
    >
      <Icon.add size={17} strokeWidth={ICON_STROKE} />
    </button>
  );
}

/** Where Send files what it makes. */
export function DestinationPill({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-1 bg-surface-2/80 px-2.5 py-1 rounded-full border border-hairline text-xs text-ink">
      <span>{label}</span>
    </div>
  );
}

/** What Send costs, always in sight of it. */
export function SendPrice({ text }: { text: string }) {
  const t = useT();
  return (
    <span className="flex-none text-2xs font-mono tabular-nums text-ink-dim" title={t("createBar.priceTitle")}>
      {text}
    </span>
  );
}

/** Send: queues what the bar is set to. Its title is why it cannot, while it cannot. */
export function SendButton({ disabled, generating, title }: { disabled: boolean; generating: boolean; title: string }) {
  return (
    <button
      type="submit"
      disabled={disabled}
      className="w-7 h-7 rounded-full bg-accent text-bg hover:bg-accent/90 disabled:opacity-25 flex items-center justify-center transition-all shadow-md active:scale-95"
      title={title}
    >
      {generating ? (
        <Icon.spinner size={13} strokeWidth={ICON_STROKE} className="animate-spin" />
      ) : (
        <Icon.arrow size={14} strokeWidth={ICON_STROKE} />
      )}
    </button>
  );
}
