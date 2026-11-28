import React from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import type { AttachedReference } from "./model";
import { useT } from "@/src/i18n";

/**
 * One Frames anchor slot (Start or End).
 *
 * Empty is a legitimate state — no anchors is text-to-video — so the slot is
 * drawn hollow rather than hidden. It takes the project's frame shape but sizes
 * itself, because a toolbar slot has to stay small in both orientations.
 */
export function FrameSlot({
  slot,
  value,
  label,
  aspectRatio,
  onPick,
  onClear,
}: {
  slot: "start" | "end";
  value: AttachedReference | null;
  label: string;
  aspectRatio: string;
  onPick: (slot: "start" | "end") => void;
  onClear: (slot: "start" | "end") => void;
}) {
  const t = useT();
  return (
    <button
      type="button"
      onClick={() => onPick(slot)}
      // The clear mark sits inside this button, so from the keyboard Delete or Backspace clears the slot.
      onKeyDown={(e) => {
        if (!value || (e.key !== "Delete" && e.key !== "Backspace")) return;
        e.preventDefault();
        onClear(slot);
      }}
      className={`relative group h-8 ${
        value
          ? aspectRatio === "9:16"
            ? "w-7"
            : "w-12"
          : "px-3 min-w-[54px]"
      } rounded-lg overflow-hidden border border-hairline bg-surface-2 flex-none flex items-center justify-center transition-all hover:border-ink-dim cursor-pointer shadow-sm`}
      title={value ? t("frames.named", { label, name: value.name }) : t("frames.pick", { label: label.toLowerCase() })}
    >
      {value ? (
        <img
          src={value.thumbUrl || value.url || undefined}
          alt={value.name}
          className="w-full h-full object-cover"
        />
      ) : (
        <span className="text-xs font-medium text-ink-dim group-hover:text-ink transition-colors">
          {label}
        </span>
      )}
      {value && (
        <>
          <span className="absolute bottom-0 inset-x-0 bg-black/75 text-white text-2xs text-center py-px truncate opacity-0 group-hover:opacity-100 transition-opacity">
            {label}
          </span>
          <span
            role="button"
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              onClear(slot);
            }}
            className="absolute top-0.5 right-0.5 p-0.5 rounded-full bg-black/75 text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity hover:bg-black"
            title={t("frames.clear", { label: label.toLowerCase() })}
          >
            <Icon.close size={9} strokeWidth={ICON_STROKE} />
          </span>
        </>
      )}
    </button>
  );
}

/**
 * Start and End, and the swap between them.
 *
 * Empty is a legitimate state and the commonest one — no anchors is
 * text-to-video, which is how a project's first shot gets made — so
 * the slots are drawn hollow rather than hidden behind an "add" step.
 * They take the project's frame shape for the reason `frameClass`
 * exists — a 9:16 film picking a 16:9 anchor tile is a lie about what
 * it will render — but they size it themselves rather than calling it,
 * because a toolbar slot has to stay small in BOTH orientations and
 * `frameClass` only fixes the ratio. See FrameSlot.
 */
export function FramePair({
  start,
  end,
  aspectRatio,
  onPick,
  onClear,
  onSwap,
}: {
  start: AttachedReference | null;
  end: AttachedReference | null;
  aspectRatio: string;
  onPick: (slot: "start" | "end") => void;
  onClear: (slot: "start" | "end") => void;
  onSwap: () => void;
}) {
  const t = useT();
  return (
    <div className="flex items-center gap-1.5 pb-1">
      <FrameSlot slot="start" value={start} label={t("createBar.frameStart")} aspectRatio={aspectRatio} onPick={onPick} onClear={onClear} />
      <button
        type="button"
        onClick={onSwap}
        disabled={!start && !end}
        className="p-1 rounded-full text-ink-faint hover:text-ink hover:bg-surface-2 disabled:opacity-20 transition-colors"
        title={t("createBar.swapFrames")}
      >
        <Icon.swap size={12} strokeWidth={ICON_STROKE} />
      </button>
      <FrameSlot slot="end" value={end} label={t("createBar.frameEnd")} aspectRatio={aspectRatio} onPick={onPick} onClear={onClear} />
    </div>
  );
}
