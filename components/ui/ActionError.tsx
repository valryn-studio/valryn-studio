import React from "react";
import { useT } from "@/src/i18n";
import { Icon } from "./icons";

/** What went wrong with the last action, above a library's grid until it is closed. */
export function ActionError({ message, onClose, className = "mb-4" }: { message: string | null; onClose: () => void; className?: string }) {
  const t = useT();
  if (!message) return null;
  return (
    <div
      className={`${className} p-3 rounded-block bg-fail-soft text-fail border border-fail/20 text-xs flex items-center justify-between`}
    >
      <span>{message}</span>
      <button type="button" onClick={onClose} aria-label={t("common.close")} className="p-1 hover:opacity-70">
        <Icon.close size={14} />
      </button>
    </div>
  );
}
