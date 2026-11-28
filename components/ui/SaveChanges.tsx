"use client";

import React, { useEffect } from "react";
import { useT } from "@/src/i18n";

/** Closing or reloading the window with edits not saved asks first, as the browser does. */
export function useUnsavedGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
}

/**
 * The Save changes button of a details panel. While the fields differ from
 * what was saved it says so above itself, and the window asks before closing;
 * with nothing to save it rests, so a saved panel reads as saved.
 */
export function SaveChangesButton({ dirty, saving, disabled = false }: { dirty: boolean; saving: boolean; disabled?: boolean }) {
  const t = useT();
  useUnsavedGuard(dirty);
  return (
    <div className="space-y-1.5">
      <p role="status" className={`text-2xs text-center ${dirty ? "text-ink-dim" : "text-ink-faint"}`}>
        {saving ? t("common.saving") : dirty ? t("details.unsaved") : t("details.saved")}
      </p>
      <button
        type="submit"
        disabled={saving || disabled || !dirty}
        className="w-full rounded-full bg-accent px-4 py-2 text-xs font-medium text-bg disabled:opacity-40"
      >
        {saving ? t("common.saving") : t("common.saveChanges")}
      </button>
    </div>
  );
}
