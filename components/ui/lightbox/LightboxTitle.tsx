import React from "react";
import { useT } from "@/src/i18n";
import { Icon, ICON_STROKE } from "../icons";
import { useMediaName } from "../media-names";

/** The open file's name. Clicking it, or its pencil, renames the file; Escape is the lightbox's own. */
export function LightboxTitle({
  title,
  editing,
  setEditing,
  draft,
  setDraft,
  onRename,
}: {
  title?: string | null;
  editing: boolean;
  setEditing: (editing: boolean) => void;
  draft: string;
  setDraft: (draft: string) => void;
  onRename?: (name: string) => Promise<void> | void;
}) {
  const t = useT();
  const mediaName = useMediaName();
  const cancel = () => {
    setDraft(title || "");
    setEditing(false);
  };
  const save = async () => {
    if (draft.trim() && draft.trim() !== title) await onRename?.(draft.trim());
    setEditing(false);
  };

  return editing ? (
    <div className="flex items-center gap-1.5 min-w-0">
      <input
        type="text"
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
        }}
        className="bg-white/10 border border-white/25 rounded-md px-2.5 py-1 text-xs text-white font-mono focus:outline-none focus:border-white/60 min-w-[200px] max-w-md"
      />
      <button
        type="button"
        onClick={save}
        className="p-1 rounded hover:bg-white/10 text-accent hover:text-accent/90 transition-colors cursor-pointer"
        title={t("lightbox.saveName")}
      >
        <Icon.check size={14} strokeWidth={2} />
      </button>
      <button
        type="button"
        onClick={cancel}
        className="p-1 rounded hover:bg-white/10 text-white/50 hover:text-white transition-colors cursor-pointer"
        title={t("lightbox.cancelEsc")}
      >
        <Icon.close size={14} strokeWidth={2} />
      </button>
    </div>
  ) : (
    <div className="flex items-center gap-1.5 min-w-0">
      <span
        onClick={() => onRename && setEditing(true)}
        className={`font-medium text-white truncate tracking-wide text-xs ${onRename ? "hover:text-white/80 cursor-pointer" : ""}`}
        title={onRename ? t("lightbox.clickToRename") : undefined}
      >
        {mediaName(draft || title) || t("lightbox.mediaPreviewTitle")}
      </span>
      {onRename && (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="p-1 rounded text-white/40 hover:text-white hover:bg-white/10 transition-colors flex-none cursor-pointer"
          title={t("lightbox.rename")}
        >
          <Icon.edit size={12} strokeWidth={ICON_STROKE} />
        </button>
      )}
    </div>
  );
}
