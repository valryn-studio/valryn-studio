"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import { useDismiss } from "../ui/useDismiss";
import { Icon, ICON_STROKE } from "@/components/ui/icons";
import { useT } from "@/src/i18n";

export interface ProviderItem {
  provider: "fal" | "local" | "modal" | "runninghub";
  id: string;
  name: string;
  status: "available" | "not_setup" | "unavailable" | "not_tested";
  statusDetail?: string;
  last_seen_at?: string | null;
  last_error?: string | null;
  url?: string;
}

export interface RememberedProvider {
  provider: "fal" | "local" | "modal" | "runninghub";
  connection_id: string;
}

interface ProviderDropdownProps {
  /** Open Settings on Providers, at this provider. */
  onOpenSettings?: (provider?: ProviderItem["provider"]) => void;
  onProviderChange?: (provider: RememberedProvider) => void;
  className?: string;
  refreshTrigger?: number;
}

function formatHostAddress(urlStr?: string | null): string {
  if (!urlStr) return "127.0.0.1:8188";
  try {
    const parsed = new URL(urlStr);
    return parsed.host || "127.0.0.1:8188";
  } catch {
    return urlStr.replace(/^https?:\/\//, "").replace(/\/.*$/, "") || "127.0.0.1:8188";
  }
}

export function ProviderDropdown({
  onOpenSettings,
  onProviderChange,
  className = "",
  refreshTrigger,
}: ProviderDropdownProps) {
  const t = useT();
  const [isOpen, setIsOpen] = useState(false);
  // Empty until the server answers: availability is only ever a stored check,
  // never a placeholder that reads "Available" before (or instead of) one.
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [currentProvider, setCurrentProvider] = useState<RememberedProvider | null>(null);
  const [selectError, setSelectError] = useState<string | null>(null);
  const [falBalance, setFalBalance] = useState<number | null>(null);
  const [falCurrency, setFalCurrency] = useState<string>("USD");
  const [modalSpend, setModalSpend] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);

  useDismiss(isOpen, containerRef, () => setIsOpen(false));

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/settings");
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.providers)) {
        setProviders(data.providers);
      }
      if (data.generationProvider) {
        setCurrentProvider(data.generationProvider);
      }

      // Fetch balances for spend display (free edge reads, never wakes Modal GPU)
      const falItem = (data.providers || []).find((p: any) => p.provider === "fal");
      if (falItem && falItem.id && falItem.status !== "not_setup") {
        fetch(`/api/compute/balance?backendId=${falItem.id}`)
          .then((r) => r.json())
          .then((bData) => {
            if (bData.ok && bData.billing) {
              setFalBalance(bData.billing.current_balance ?? null);
              if (bData.billing.currency) setFalCurrency(bData.billing.currency);
            }
          })
          .catch(() => {});
      }

      const modalItem = (data.providers || []).find((p: any) => p.provider === "modal");
      if (modalItem && modalItem.id && modalItem.status !== "not_setup") {
        fetch(`/api/compute/balance?backendId=${modalItem.id}`)
          .then((r) => r.json())
          .then((bData) => {
            if (bData.ok && bData.billing) {
              setModalSpend(bData.billing.metered_cost ?? null);
            }
          })
          .catch(() => {});
      }
    } catch {
      // Non-critical background read
    } finally {
      setLoading(false);
    }
  }, []);

  // Refresh on mount
  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  // Refresh after Settings test or refresh trigger
  useEffect(() => {
    if (refreshTrigger !== undefined && refreshTrigger > 0) {
      fetchStatus();
    }
  }, [refreshTrigger, fetchStatus]);

  const handleToggle = () => {
    if (!isOpen) {
      // Refresh on dropdown open
      fetchStatus();
    }
    setIsOpen((prev) => !prev);
  };

  const handleSelectProvider = async (provider: ProviderItem) => {
    if (provider.status === "not_setup") {
      // Not selectable; link to settings
      setIsOpen(false);
      onOpenSettings?.(provider.provider);
      return;
    }

    // set_provider decides what may be picked: untested yes, failing no.
    const next: RememberedProvider = {
      provider: provider.provider,
      connection_id: provider.id,
    };
    const previous = currentProvider;
    setCurrentProvider(next);
    setSelectError(null);

    try {
      const res = await fetch("/api/ops/set_provider", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: provider.provider }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error?.message || t("provider.switchFailed"));
      }
      setIsOpen(false);
      onProviderChange?.(next);
    } catch (err: any) {
      // The server kept the previous provider; so does the menu.
      setCurrentProvider(previous);
      setSelectError(err?.message || t("provider.switchFailed"));
    }
  };

  const activeItem = currentProvider
    ? providers.find((p) => p.provider === currentProvider.provider)
    : undefined;

  const getStatusDotColor = (status: ProviderItem["status"]) => {
    switch (status) {
      case "available":
        return "bg-health shadow-[0_0_6px_var(--health)]";
      case "unavailable":
        return "bg-fail shadow-[0_0_6px_rgb(var(--fail-rgb)/0.5)]";
      case "not_tested":
        return "bg-warn shadow-[0_0_6px_rgb(var(--warn-rgb)/0.5)]";
      case "not_setup":
      default:
        return "bg-ink-faint/60";
    }
  };

  const renderSpendDetail = (item: ProviderItem) => {
    if (item.provider === "fal") {
      if (item.status === "not_setup") return null;
      if (falBalance !== null && falBalance !== undefined) {
        return (
          <span className="text-2xs font-mono text-ink-dim tabular-nums">
            {t("provider.balance", { amount: falBalance.toFixed(2), currency: falCurrency })}
          </span>
        );
      }
      return null;
    }

    if (item.provider === "modal") {
      if (item.status === "not_setup") return null;
      if (modalSpend !== null && modalSpend !== undefined) {
        return (
          <span className="text-2xs font-mono text-ink-dim tabular-nums">
            {t("provider.spend", { amount: modalSpend.toFixed(2) })}
          </span>
        );
      }
      return <span className="text-2xs text-ink-faint">{t("provider.spendUnknown")}</span>;
    }

    // RunningHub's credits are read by Settings' free Test; the list shows none.
    if (item.provider === "runninghub") return null;

    // Local
    if (item.status === "not_setup") return null;
    return (
      <span className="text-2xs font-mono text-ink-dim tabular-nums whitespace-nowrap">
        {formatHostAddress(item.url)}
      </span>
    );
  };

  return (
    <div ref={containerRef} className={`relative inline-block text-left select-none ${className}`}>
      {/* Trigger Button */}
      <button
        type="button"
        onClick={handleToggle}
        className="h-7 px-2.5 rounded-full bg-surface-2 hover:bg-surface-2/80 border border-hairline text-xs text-ink flex items-center gap-2 transition-colors cursor-pointer focus:outline-none focus:border-accent"
        title={activeItem ? t("provider.triggerTitle", { name: activeItem.name, status: activeItem.statusDetail || activeItem.status }) : t("provider.label")}
        aria-haspopup="true"
        aria-expanded={isOpen}
      >
        <span className={`w-1.5 h-1.5 rounded-full flex-none ${activeItem ? getStatusDotColor(activeItem.status) : "bg-ink-faint/60"}`} />
        <span className="font-medium text-xs text-ink">{activeItem?.name ?? t("provider.label")}</span>
        <Icon.chevronDown size={12} strokeWidth={ICON_STROKE} className="text-ink-dim flex-none" />
      </button>

      {/* Dropdown Menu */}
      {isOpen && (
        <div
          className="absolute right-0 mt-1.5 w-[22rem] max-w-[calc(100vw-1rem)] rounded-xl bg-surface-1 border border-hairline shadow-2xl p-1 z-50 overflow-hidden font-sans"
          role="menu"
          aria-orientation="vertical"
        >
          {selectError && (
            <div role="alert" className="px-2.5 py-1.5 text-2xs text-fail border-b border-hairline/60">
              {selectError}
            </div>
          )}
          <div className="py-1 flex flex-col gap-0.5">
            {providers.length === 0 && (
              <div className="px-2.5 py-2 text-2xs text-ink-faint">
                {loading ? t("provider.checking") : t("provider.statusUnavailable")}
              </div>
            )}
            {providers.map((item) => {
              const isSelected = item.provider === currentProvider?.provider;
              const isNotSetup = item.status === "not_setup";
              const isUnavailable = item.status === "unavailable";

              return (
                <div
                  key={item.provider}
                  onClick={() => handleSelectProvider(item)}
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                    e.preventDefault();
                    handleSelectProvider(item);
                  }}
                  className={`px-2.5 py-2 rounded-lg focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-faint flex items-start justify-between gap-2 transition-colors cursor-pointer ${
                    isSelected
                      ? "bg-surface-2 text-ink font-medium"
                      : isNotSetup
                      ? "hover:bg-surface-2/60 text-ink-dim opacity-75"
                      : "hover:bg-surface-2/60 text-ink"
                  }`}
                  role="menuitem"
                >
                  <div className="flex flex-col min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className={`w-1.5 h-1.5 rounded-full flex-none ${getStatusDotColor(item.status)}`} />
                      <span className="text-xs font-medium text-ink truncate">{item.name}</span>
                      {isSelected && (
                        <span className="text-2xs px-1.5 py-0.5 rounded bg-accent/20 text-accent flex-none">
                          {t("provider.active")}
                        </span>
                      )}
                    </div>

                    <div className="mt-0.5 pl-3.5 flex items-center gap-1.5 text-2xs text-ink-dim">
                      {isNotSetup ? (
                        <span
                          role="button"
                          tabIndex={0}
                          className="text-accent underline cursor-pointer hover:opacity-80"
                          onClick={(e) => {
                            e.stopPropagation();
                            setIsOpen(false);
                            onOpenSettings?.(item.provider);
                          }}
                          onKeyDown={(e) => {
                            if (e.key !== "Enter" && e.key !== " ") return;
                            e.preventDefault();
                            e.stopPropagation();
                            setIsOpen(false);
                            onOpenSettings?.(item.provider);
                          }}
                        >
                          {t("provider.notSetUpConfigure")}
                        </span>
                      ) : isUnavailable ? (
                        <span className="text-fail truncate">
                          {t("provider.unavailableDetail", { detail: item.statusDetail || item.last_error || t("provider.error") })}
                        </span>
                      ) : item.status === "not_tested" ? (
                        <span className="text-warn truncate">
                          {t("provider.notTested")}
                        </span>
                      ) : (
                        <span className="text-ink-faint truncate">
                          {item.statusDetail ? t("provider.availableDetail", { detail: item.statusDetail }) : t("provider.available")}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-col items-end justify-center self-center flex-none">
                    {renderSpendDetail(item)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
