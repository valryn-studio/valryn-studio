"use client";

import React, { useEffect, useState } from "react";
import { Icon, ICON_STROKE } from "@/components/ui/icons";
import { ProviderDropdown, type ProviderItem, type RememberedProvider } from "@/components/workspace/ProviderDropdown";
import { callStudioOp } from "@/components/ui/ops";
import { useQueueMonitor } from "@/components/ui/queue-notifications";
import type { UpdateStatus } from "@/components/settings/UpdateRow";
import { applyHtmlLang, useLanguage, useT } from "@/src/i18n";

const STARTUP_RETRY_MS = 5_000;
const MAX_STARTUP_RETRIES = 6;
const UPDATE_POLL_MS = 60 * 60 * 1000;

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
  useQueueMonitor();
  const [hasUpdate, setHasUpdate] = useState(false);
  // The server renders English before the chosen language can be read, so `<html lang>` is put right here, on every page.
  const language = useLanguage();
  useEffect(() => {
    applyHtmlLang(language);
  }, [language]);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let startupRetries = 0;

    const schedule = (delayMs: number) => {
      if (!live) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void poll();
      }, delayMs);
    };

    const poll = async () => {
      try {
        const status = await callStudioOp<UpdateStatus>("get_update_status");
        if (!live) return;
        const available = status.state === "ready" || Boolean(status.latest?.newer);
        setHasUpdate(available);
        if (!available && !status.checked_at && status.auto_check !== false && startupRetries < MAX_STARTUP_RETRIES) {
          startupRetries++;
          schedule(STARTUP_RETRY_MS);
        } else {
          schedule(UPDATE_POLL_MS);
        }
      } catch {
        schedule(UPDATE_POLL_MS);
      }
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") void poll();
    };
    const onFocus = () => {
      void poll();
    };

    void poll();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshTrigger]);
  return (
    <>
      <ProviderDropdown onOpenSettings={onOpenSettings} onProviderChange={onProviderChange} refreshTrigger={refreshTrigger} />
      <button
        type="button"
        onClick={() => onOpenSettings()}
        className="relative p-1.5 rounded-full text-ink-dim hover:text-ink hover:bg-surface-2 transition-colors border border-hairline"
        title={hasUpdate ? `${t("common.settings")} · ${t("update.dotTitle")}` : t("common.settings")}
        aria-label={hasUpdate ? `${t("common.settings")} (${t("update.dotTitle")})` : t("common.settings")}
      >
        <Icon.settings size={16} strokeWidth={ICON_STROKE} />
        {hasUpdate && (
          <span
            data-testid="update-dot"
            aria-hidden="true"
            className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-brass ring-2 ring-bg"
          />
        )}
      </button>
    </>
  );
}
