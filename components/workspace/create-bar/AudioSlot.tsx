import React, { useState } from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { UnifiedMediaPickerModal } from "../../ui/UnifiedMediaPickerModal";
import { useT } from "@/src/i18n";

/** A speech clip a take can be rendered against. */
export interface GuideAudio {
  id: string;
  name: string;
  file_path: string;
}

/**
 * The video generator's Audio slot, in both Frames and References.
 *
 * It opens the same media picker as the other slots, filtered to audio. Only
 * one of the open shot's speech clips that still matches its line and voice
 * can render a take; queueing refuses any other and says why.
 */
export function AudioSlot({
  projectId,
  shotId,
  value,
  onChange,
}: {
  projectId: string;
  shotId: string | null;
  value: GuideAudio | null;
  onChange: (value: GuideAudio | null) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="relative flex-none">
      <button
        type="button"
        onClick={() => setOpen(true)}
        // The clear mark sits inside this button, so from the keyboard Delete or Backspace clears the slot.
        onKeyDown={(event) => {
          if (!value || (event.key !== "Delete" && event.key !== "Backspace")) return;
          event.preventDefault();
          onChange(null);
        }}
        disabled={!shotId}
        className={`group relative h-8 max-w-44 rounded-lg border border-hairline bg-surface-2 flex items-center gap-1.5 transition-all hover:border-ink-dim shadow-sm disabled:opacity-40 ${
          value ? "pl-2 pr-6" : "px-3 min-w-[54px] justify-center"
        }`}
        title={value ? t("audioSlot.named", { name: value.name }) : t("audioSlot.pick")}
      >
        {value ? (
          <>
            <Icon.audio size={12} strokeWidth={ICON_STROKE} className="text-accent flex-none" />
            <span className="truncate text-2xs text-ink">{value.name}</span>
            <span
              role="button"
              tabIndex={-1}
              aria-label={t("audioSlot.clear")}
              onClick={(event) => {
                event.stopPropagation();
                onChange(null);
              }}
              className="absolute right-1 top-1/2 -translate-y-1/2 p-0.5 rounded-full text-ink-faint hover:text-ink"
            >
              <Icon.close size={10} strokeWidth={ICON_STROKE} />
            </span>
          </>
        ) : (
          <span className="text-xs font-medium text-ink-dim group-hover:text-ink transition-colors">{t("audioSlot.label")}</span>
        )}
      </button>
      {open && (
        <UnifiedMediaPickerModal
          isOpen
          onClose={() => setOpen(false)}
          projectId={projectId}
          title={t("audioSlot.choose")}
          allowedKinds={["audio"]}
          initialCategory="audio"
          actionLabel={t("audioSlot.use")}
          onAdd={(items) => {
            const item = items[0];
            if (item) onChange({ id: item.id, name: item.name, file_path: item.filePath });
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}
