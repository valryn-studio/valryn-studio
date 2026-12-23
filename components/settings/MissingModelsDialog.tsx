"use client";

import React, { useEffect, useState } from "react";
import { Dialog } from "../ui/Dialog";
import { Icon, ICON_STROKE } from "../ui/icons";
import { MISSING_MODELS_EVENT, type MissingModels } from "../ui/ops";
import { packName } from "./pack-names";
import { useT } from "@/src/i18n";
import { formatSize } from "./units";

/*
  Shown when an op refuses because the connection it routes to lacks weights
  (`src/server/models/required.ts`): nothing was queued, and this says which
  packages and files to install, and where. Listens for the refusal rather than
  being wired into each control, so every way of generating gets it.
*/

export function MissingModelsDialog({ onOpenModels }: { onOpenModels: () => void }) {
  const t = useT();
  const [missing, setMissing] = useState<MissingModels[] | null>(null);

  useEffect(() => {
    const show = (event: Event) => setMissing((event as CustomEvent<MissingModels[]>).detail);
    window.addEventListener(MISSING_MODELS_EVENT, show);
    return () => window.removeEventListener(MISSING_MODELS_EVENT, show);
  }, []);

  if (!missing) return null;
  const close = () => setMissing(null);

  return (
    <Dialog
      label={t("missingModels.title")}
      onClose={close}
      closeOnScrim
      className="bg-surface-1 border border-hairline rounded-block max-w-md w-full p-6 shadow-2xl space-y-4 font-sans"
    >
      <div className="flex items-center justify-between pb-2 border-b border-hairline">
        <h3 className="text-base font-light text-ink">{t("missingModels.title")}</h3>
        <button
          type="button"
          aria-label={t("common.close")}
          onClick={close}
          className="text-ink-faint hover:text-ink p-1 rounded-full hover:bg-surface-2"
        >
          <Icon.close size={16} strokeWidth={ICON_STROKE} />
        </button>
      </div>
      <p className="text-xs text-ink-dim leading-relaxed">{t("missingModels.nothingQueued")}</p>
      {missing.map((connection) => {
        const packs = [...new Set(connection.models.map((model) => packName(model.pack, model.pack_name)))];
        return (
          <div key={connection.backend_id} className="space-y-1.5">
            <p className="text-xs text-ink">
              {t("missingModels.connectionMissing", { connection: connection.backend_name, packs: packs.join(", ") })}
            </p>
            <ul className="space-y-1">
              {connection.models.map((model) => (
                <li key={model.id} className="flex items-baseline gap-2 text-2xs">
                  <span className="min-w-0 flex-1 truncate font-mono text-ink-dim" title={`${model.directory}/${model.filename}`}>
                    {model.directory}/{model.filename}
                  </span>
                  <span className="shrink-0 tabular-nums text-ink-faint">{formatSize(model.size_bytes)}</span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      <div className="flex justify-end gap-2 pt-2">
        <button type="button" onClick={close} className="px-4 py-2 rounded-full text-xs text-ink-dim hover:text-ink">
          {t("common.close")}
        </button>
        <button
          type="button"
          onClick={() => {
            close();
            onOpenModels();
          }}
          className="px-4 py-2 rounded-full bg-accent text-bg text-xs font-medium"
        >
          {t("missingModels.openModels")}
        </button>
      </div>
    </Dialog>
  );
}
