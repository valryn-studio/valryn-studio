"use client";

import React from "react";
import { Icon, ICON_STROKE } from "@/components/ui/icons";
import { LanguageToggle } from "@/components/ui/LanguageToggle";
import { ProviderDropdown, type ProviderItem, type RememberedProvider } from "@/components/workspace/ProviderDropdown";
import { useT } from "@/src/i18n";

/**
 * The studio-wide header controls: provider, Settings and language. They act
 * on the whole studio, so the Projects page and every project show them the
 * same, in the same place at the right of the header.
 */
export function StudioControls({ onOpenSettings, onProviderChange, refreshTrigger }: {
  /** Open Settings; from the provider dropdown, at that provider. */
  onOpenSettings: (provider?: ProviderItem["provider"]) => void;
  onProviderChange?: (provider: RememberedProvider) => void;
  refreshTrigger?: number;
}) {
  const t = useT();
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
      <LanguageToggle className="px-2.5 py-1" />
    </>
  );
}
