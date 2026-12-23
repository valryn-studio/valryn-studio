"use client";

import React, { useEffect } from "react";
import { Icon, ICON_STROKE } from "@/components/ui/icons";
import { ProviderDropdown, type ProviderItem, type RememberedProvider } from "@/components/workspace/ProviderDropdown";
import { applyHtmlLang, useLanguage, useT } from "@/src/i18n";

/**
 * The studio-wide header controls: provider and Settings (which holds the language). They act
 * on the whole studio, so the Projects page and every project show them the
 * same, in the same place at the right of the header.
 */
export function StudioControls({
  onOpenSettings,
  onProviderChange,
  refreshTrigger,
}: {
  /** Open Settings; from the provider dropdown, at that provider. */
  onOpenSettings: (provider?: ProviderItem["provider"]) => void;
  onProviderChange?: (provider: RememberedProvider) => void;
  refreshTrigger?: number;
}) {
  const t = useT();
  // The server renders English before the chosen language can be read, so `<html lang>` is put right here, on every page.
  const language = useLanguage();
  useEffect(() => {
    applyHtmlLang(language);
  }, [language]);
  return (
    <>
      <ProviderDropdown onOpenSettings={onOpenSettings} onProviderChange={onProviderChange} refreshTrigger={refreshTrigger} />
      <button
        type="button"
        onClick={() => onOpenSettings()}
        className="p-1.5 rounded-full text-ink-dim hover:text-ink hover:bg-surface-2 transition-colors border border-hairline"
        title={t("common.settings")}
        aria-label={t("common.settings")}
      >
        <Icon.settings size={16} strokeWidth={ICON_STROKE} />
      </button>
    </>
  );
}
