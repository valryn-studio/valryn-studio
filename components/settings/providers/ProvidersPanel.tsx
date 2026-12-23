"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useDismiss } from "../../ui/useDismiss";
import { useT } from "@/src/i18n";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { callStudioOp } from "../../ui/ops";
import type { ProviderItem, RememberedProvider } from "../../workspace/ProviderDropdown";
import { COMFY_PROVIDERS, ProviderDetail, type Concurrency, type ProviderKind } from "./ProviderDetail";
import { checkedAt, formatAge, isStaleCheck, PRIMARY_CLASS, redactError } from "../shared";

/*
  Every provider Valryn can render on, as one list: the ones set up, each
  opening to the same panel, and Add provider for the rest. There is one
  connection per kind (`listProviders`), so adding offers only the kinds not
  set up yet, and a row is set up or it is not listed.

  Two groups: ComfyUI providers, which run ComfyUI graphs (Local, Modal,
  RunningHub), and API providers, which serve hosted models (FAL). Local and
  Modal each hold their own Models table in their panel (`ProviderDetail`).
*/

const DOT: Record<ProviderItem["status"], string> = {
  available: "bg-health",
  unavailable: "bg-fail",
  not_tested: "bg-warn",
  not_setup: "bg-ink-faint/60",
};

function hostOf(url?: string): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }
}

const isLoopback = (host: string) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);

export function ProvidersPanel({
  initialProvider,
  onRefresh,
}: {
  /** Open on this provider: the dropdown's Configure, or Settings opened for one. */
  initialProvider?: ProviderKind;
  onRefresh: () => void;
}) {
  const t = useT();
  const [providers, setProviders] = useState<ProviderItem[] | null>(null);
  const [selection, setSelection] = useState<RememberedProvider | null>(null);
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [localBackend, setLocalBackend] = useState<{ id: string; url: string; models_dir?: string | null } | undefined>();
  const [concurrency, setConcurrency] = useState<Concurrency | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ProviderKind | null>(initialProvider ?? null);
  /** A kind picked from Add provider and not yet saved: listed so its panel has somewhere to open. */
  const [adding, setAdding] = useState<ProviderKind | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const chosenInitial = useRef(Boolean(initialProvider));

  const load = useCallback(async () => {
    try {
      const [sRes, bRes, status] = await Promise.all([
        fetch("/api/settings").then((r) => r.json()),
        fetch("/api/backends").then((r) => r.json()),
        callStudioOp<{ queue_concurrency?: Concurrency }>("get_studio_status"),
      ]);
      const list: ProviderItem[] = Array.isArray(sRes.providers) ? sRes.providers : [];
      setProviders(list);
      setSelection(sRes.generationProvider ?? null);
      setSettings(sRes.settings ?? {});
      setLocalBackend((bRes.backends ?? []).find((b: any) => b.kind === "local"));
      if (status.queue_concurrency) setConcurrency(status.queue_concurrency);
      // Settings opened without a provider in mind opens the default one.
      if (!chosenInitial.current) {
        chosenInitial.current = true;
        const preferred = list.find((p) => p.provider === sRes.generationProvider?.provider && p.status !== "not_setup");
        setOpen(preferred?.provider ?? null);
      }
      // A kind that was being added and is now saved is an ordinary row.
      setAdding((current) => (current && list.find((p) => p.provider === current)?.status !== "not_setup" ? null : current));
    } catch (err: any) {
      setError(err?.message || t("provider.statusUnavailable"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  // The dropdown's Configure on a provider that is not set up opens it ready to add.
  useEffect(() => {
    if (!initialProvider || !providers) return;
    if (providers.find((p) => p.provider === initialProvider)?.status === "not_setup") setAdding(initialProvider);
  }, [initialProvider, providers]);

  useDismiss(menuOpen, menuRef, () => setMenuOpen(false));

  const changed = async () => {
    await load();
    onRefresh();
  };

  const saveConcurrency = async (next: Concurrency) => {
    setError(null);
    try {
      setConcurrency(await callStudioOp("set_queue_concurrency", next));
    } catch (err: any) {
      setError(err.message);
    }
  };

  if (!providers) {
    return <p className="text-2xs text-ink-dim">{error ?? t("provider.checking")}</p>;
  }

  const listed = providers.filter((p) => p.status !== "not_setup" || p.provider === adding);
  const addable = providers.filter((p) => p.status === "not_setup" && p.provider !== adding);
  const where = (item: ProviderItem): string => {
    if (item.provider === "local") {
      const host = hostOf(item.url);
      return isLoopback(host) ? t("providers.where.local", { host }) : t("providers.where.localRemote", { host });
    }
    if (item.provider === "modal" && settings.modal_workspace)
      return t("providers.where.modalWorkspace", { workspace: settings.modal_workspace });
    return t(`providers.where.${item.provider}`);
  };

  const statusLine = (item: ProviderItem) => {
    const age = item.last_seen_at ? formatAge(checkedAt(item.last_seen_at)) : "";
    switch (item.status) {
      case "available":
        return isStaleCheck(item.last_seen_at) ? (
          <span className="text-ink-dim">{age ? t("provider.lastChecked", { age }) : t("provider.available")}</span>
        ) : (
          <span className="text-health">
            {t("settings.connected")}
            {age ? ` · ${t("settings.checked", { age })}` : ""}
          </span>
        );
      case "unavailable":
        return (
          <span className="text-fail" title={item.last_error ?? undefined}>
            {t("settings.failed")} · {redactError(item.last_error || item.statusDetail || t("provider.error"))}
          </span>
        );
      case "not_tested":
        return <span className="text-warn">{t("settings.notTested")}</span>;
      default:
        return <span className="text-ink-dim">{t("settings.notConfigured")}</span>;
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-medium text-ink">{t("providers.title")}</h4>
        {addable.length > 0 && (
          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen((value) => !value)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              className={`${PRIMARY_CLASS} flex items-center gap-1.5`}
            >
              <Icon.plus size={12} strokeWidth={ICON_STROKE} />
              {t("providers.add")}
            </button>
            {menuOpen && (
              <div role="menu" className="absolute right-0 mt-1.5 w-64 rounded-xl bg-surface-1 border border-hairline shadow-2xl p-1 z-10">
                {addable.map((item) => (
                  <button
                    key={item.provider}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAdding(item.provider);
                      setOpen(item.provider);
                      setMenuOpen(false);
                    }}
                    className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-surface-2/60 transition-colors"
                  >
                    <span className="block text-xs font-medium text-ink">{item.name}</span>
                    <span className="block text-2xs text-ink-dim">{t(`providers.where.${item.provider}`)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="text-2xs text-fail">
          {error}
        </p>
      )}

      {listed.length === 0 && <p className="text-2xs text-ink-dim leading-relaxed">{t("providers.empty")}</p>}

      {(
        [
          ["comfy", t("providers.groupComfy"), listed.filter((item) => COMFY_PROVIDERS.includes(item.provider))],
          ["api", t("providers.groupApi"), listed.filter((item) => !COMFY_PROVIDERS.includes(item.provider))],
        ] as const
      ).map(
        ([group, heading, members]) =>
          members.length > 0 && (
            <section key={group} className="space-y-1.5" aria-label={heading}>
              <h5 className="text-2xs text-ink-dim">{heading}</h5>
              <ul className="rounded-block border border-hairline divide-y divide-hairline">
                {members.map((item) => {
                  const isOpen = open === item.provider;
                  const isDefault = selection?.provider === item.provider && item.status !== "not_setup";
                  return (
                    <li key={item.provider} className={isOpen ? "bg-surface-2/40" : ""}>
                      <button
                        type="button"
                        onClick={() => setOpen(isOpen ? null : item.provider)}
                        aria-expanded={isOpen}
                        className="w-full px-4 py-3 flex items-center gap-3 text-left hover:bg-surface-2/40 transition-colors"
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full flex-none ${item.status === "available" && isStaleCheck(item.last_seen_at) ? DOT.not_setup : DOT[item.status]}`}
                          aria-hidden="true"
                        />
                        <span className="flex-1 min-w-0">
                          <span className="flex items-center gap-2">
                            <span className="text-xs font-medium text-ink">{item.name}</span>
                            {isDefault && (
                              <span className="text-2xs px-1.5 py-0.5 rounded bg-accent/20 text-accent">{t("providers.default")}</span>
                            )}
                          </span>
                          <span className="block text-2xs text-ink-dim truncate">{where(item)}</span>
                          <span className="block text-2xs truncate">{statusLine(item)}</span>
                        </span>
                        <Icon.chevronDown
                          size={12}
                          strokeWidth={ICON_STROKE}
                          className={`text-ink-dim flex-none transition-transform ${isOpen ? "rotate-180" : ""}`}
                        />
                      </button>
                      {isOpen && (
                        <div className="px-4 pb-4">
                          <ProviderDetail
                            item={item}
                            isDefault={isDefault}
                            settings={settings}
                            localBackend={localBackend}
                            concurrency={concurrency}
                            onConcurrency={saveConcurrency}
                            onChanged={changed}
                          />
                          {item.provider === adding && (
                            <button
                              type="button"
                              onClick={() => {
                                setAdding(null);
                                setOpen(null);
                              }}
                              className="mt-3 text-2xs text-ink-dim hover:text-ink"
                            >
                              {t("common.cancel")}
                            </button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ),
      )}
    </div>
  );
}
