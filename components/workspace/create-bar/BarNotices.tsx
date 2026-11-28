import React from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { useT } from "@/src/i18n";

/** The bar's operational request failure, which the user can dismiss, and the note that a save is still landing. */
export function BarNotices({ error, onDismissError, saving }: { error: string | null; onDismissError: () => void; saving: boolean }) {
  const t = useT();
  return (
    <>
      {error && (
        <div className="p-2.5 rounded-xl bg-fail-soft border border-fail/20 flex items-center justify-between text-2xs text-fail">
          <span className="break-words">{error}</span>
          <button
            type="button"
            onClick={onDismissError}
            aria-label={t("common.close")}
            className="p-1 text-fail/70 hover:text-fail transition-colors"
          >
            <Icon.close size={12} strokeWidth={ICON_STROKE} />
          </button>
        </div>
      )}

      {saving && (
        <div role="status" className="px-1 text-2xs text-ink-dim">
          {t("createBar.savingWait")}
        </div>
      )}
    </>
  );
}
