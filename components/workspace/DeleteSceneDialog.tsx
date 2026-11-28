"use client";

import React from "react";
import { Dialog } from "../ui/Dialog";
import { useT, useTx } from "@/src/i18n";

/** The confirmation for deleting a scene, the same from the scene list and from the scene itself. */
export function DeleteSceneDialog({ name, detail, deleting, onConfirm, onClose }: {
  name: string;
  detail: React.ReactNode;
  deleting: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const tx = useTx();
  return (
    <Dialog
      label={t("scenes.deleteTitle")}
      onClose={onClose}
      className="w-full max-w-sm bg-surface-1 border border-fail/30 rounded-block p-6 shadow-2xl space-y-4 font-sans"
    >
      <h3 className="text-base font-light text-fail">{t("scenes.deleteTitle")}</h3>
      <p className="text-xs text-ink font-light">
        {tx("scenes.deleteConfirm", { name: <strong>&ldquo;{name}&rdquo;</strong> })}
      </p>
      <p className="text-2xs text-ink-faint leading-relaxed">{detail}</p>
      <div className="flex items-center gap-2 pt-2">
        <button
          type="button"
          onClick={onConfirm}
          disabled={deleting}
          className="flex-1 py-2.5 rounded-full bg-fail text-bg text-xs font-medium hover:bg-fail/90 transition-all shadow disabled:opacity-40"
        >
          {deleting ? t("common.deleting") : t("common.confirmDelete")}
        </button>
        <button
          type="button"
          autoFocus
          onClick={onClose}
          className="px-5 py-2.5 rounded-full bg-surface-2 text-ink-dim hover:text-ink text-xs transition-colors"
        >
          {t("common.cancel")}
        </button>
      </div>
    </Dialog>
  );
}
