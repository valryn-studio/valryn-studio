"use client";

import React, { useState, useEffect } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { useDialogFocus } from "../ui/useDialogFocus";
import { ProjectBudget } from "./ProjectBudget";
import { ProjectModels } from "./ProjectModels";
import { ProvidersPanel } from "./providers/ProvidersPanel";
import type { ProviderKind } from "./providers/ProviderDetail";
import { LanguageChoice } from "./LanguageChoice";
import { LocalTools } from "./LocalTools";
import { useT, uiLocale } from "@/src/i18n";

export type SettingsTab = "budget" | "providers" | "agents";

interface SettingsDrawerProps {
  /** The project open, if any; Settings are studio-wide and open from the Projects page too. */
  projectId?: string;
  onClose: () => void;
  onRefresh: () => void;
  initialTab?: SettingsTab;
  /** Open Providers on this provider (the dropdown's Configure). */
  initialProvider?: ProviderKind;
}

export function SettingsDrawer({ projectId, onClose, onRefresh, initialTab = "providers", initialProvider }: SettingsDrawerProps) {
  const t = useT();
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [settingsError, setSettingsError] = useState<string | null>(null);

  const [agentApi, setAgentApi] = useState<{
    endpoint: string;
    last_client: string | null;
    last_seen_at: string | null;
  } | null>(null);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);

  const agentPrompt = t("settings.agentPrompt", { endpoint: agentApi?.endpoint || "http://127.0.0.1:3000" });

  useEffect(() => {
    fetch("/api/settings")
      .then((res) => res.json())
      .then((data) => {
        if (data.agent_api) setAgentApi(data.agent_api);
      })
      .catch((err) => console.error("Failed to load settings data:", err));
  }, []);

  return (
    <div className="fixed inset-0 bg-scrim/40 z-50 flex justify-end" role="presentation" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        className="w-[500px] max-w-full h-full bg-surface-1 border-l border-hairline flex flex-col p-6 space-y-5 shadow-2xl overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-hairline flex-none">
          <h3 id="settings-title" className="text-base font-light text-ink">
            {t("common.settings")}
          </h3>
          <div className="flex items-center gap-3">
            <LanguageChoice />
            <button
              onClick={onClose}
              aria-label={t("settings.closeAria")}
              className="p-1 rounded-full text-ink-faint hover:text-ink transition-colors"
            >
              <Icon.close size={14} strokeWidth={ICON_STROKE} />
            </button>
          </div>
        </div>

        <div className="flex rounded-block bg-surface-2 p-1 border border-hairline text-xs flex-none">
          {[
            // A project's own budget, only with a project open.
            ...(projectId ? [{ id: "budget" as const, label: t("budget.tab") }] : []),
            { id: "providers" as const, label: t("settings.tabProviders") },
            { id: "agents" as const, label: t("settings.tabAgents") },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`flex-1 py-1.5 rounded-full transition-all ${
                activeTab === tab.id ? "bg-accent text-bg font-medium shadow-sm" : "text-ink-faint hover:text-ink"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {settingsError && (
          <p className="text-xs text-fail bg-fail-soft p-2.5 rounded-block border border-fail/20 flex-none">{settingsError}</p>
        )}

        {activeTab === "budget" && projectId && (
          <div className="space-y-6 flex-1 font-sans">
            <ProjectModels projectId={projectId} onError={setSettingsError} onChange={onRefresh} />
            <ProjectBudget projectId={projectId} onError={setSettingsError} />
          </div>
        )}

        {activeTab === "providers" && (
          <div className="space-y-8 flex-1 font-sans">
            <ProvidersPanel initialProvider={initialProvider} onRefresh={onRefresh} />
            <LocalTools />
          </div>
        )}

        {activeTab === "agents" && (
          <div className="space-y-4 flex-1 font-sans">
            <p className="text-xs text-ink-dim leading-relaxed">{t("settings.agentsIntro")}</p>
            <div className="rounded-block bg-surface-2 p-4 border border-hairline space-y-4">
              <p className="text-xs text-ink leading-relaxed whitespace-pre-wrap select-text">{agentPrompt}</p>
              <button
                type="button"
                onClick={async () => {
                  // A refused write (no permission, no focus) leaves the button as it was; the prompt stays selectable above.
                  try {
                    await navigator.clipboard.writeText(agentPrompt);
                  } catch {
                    return;
                  }
                  setCopiedEndpoint(true);
                  setTimeout(() => setCopiedEndpoint(false), 2000);
                }}
                className="px-4 py-2 rounded-full bg-accent text-bg text-xs font-medium"
              >
                {copiedEndpoint ? t("common.copied") : t("settings.copyPrompt")}
              </button>
            </div>
            {/* The last caller outside this browser, so the user can see an agent reached Valryn. */}
            <p className="text-xs text-ink-dim leading-relaxed">
              {agentApi?.last_client && agentApi.last_seen_at
                ? t("settings.lastAgentCall", {
                    client: agentApi.last_client,
                    when: new Date(agentApi.last_seen_at).toLocaleString(uiLocale()),
                  })
                : t("settings.noAgentYet")}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
