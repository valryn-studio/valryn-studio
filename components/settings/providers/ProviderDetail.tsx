"use client";

import React, { useEffect, useState } from "react";
import { useT, type MessageKey, uiLocale } from "@/src/i18n";
import { callStudioOp } from "../../ui/ops";
import type { ProviderItem } from "../../workspace/ProviderDropdown";
import { BundledComfy } from "../BundledComfy";
import { ModelPacks } from "../ModelPacks";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { IntegerInput } from "../../ui/IntegerInput";
import { CONCURRENCY_MAX } from "@/src/providers/concurrency-limits";
import { BUTTON_CLASS, ErrorDetails, NUMBER_INPUT_CLASS, PRIMARY_CLASS, TECHNICAL_INPUT_CLASS } from "../shared";

export type ProviderKind = ProviderItem["provider"];
/** The providers that run ComfyUI graphs; the rest are API providers with hosted models. */
export const COMFY_PROVIDERS: readonly ProviderKind[] = ["local", "modal", "runninghub"];
/**
  The ComfyUI providers whose weights Valryn installs and checks, each with a
  Models table in its own panel. RunningHub brings its own weights, so it has none.
  A rented GPU (RunPod, Vast.ai) would join them.
*/
export const WEIGHT_PROVIDERS: readonly ProviderKind[] = ["local", "modal"];

export type Concurrency = { fal: number; modal: number; runninghub: number };

/** Where a key provider's key is saved, and what it looks like. */
const KEY_PROVIDERS: Partial<Record<ProviderKind, { setting: string; placeholder: string | { key: MessageKey }; saveFailed: MessageKey }>> =
  {
    fal: { setting: "fal_api_key", placeholder: "key_id:key_secret", saveFailed: "settings.saveFalKeyFailed" },
    runninghub: { setting: "runninghub_api_key", placeholder: { key: "providers.apiKey" }, saveFailed: "settings.saveRunningHubKeyFailed" },
  };

/*
  One panel for every provider: its connection, Test and Make default, how many
  jobs it runs at once, the models it holds (Local, Modal), and Remove. What differs by kind is
  only how it connects (a key, a Modal sign-in, a ComfyUI address) and which of
  the rest applies. Every action is an op or the settings route the drawer
  already used, so each click is the consent it always was.
*/
export function ProviderDetail({
  item,
  isDefault,
  settings,
  localBackend,
  concurrency,
  onConcurrency,
  onChanged,
}: {
  item: ProviderItem;
  isDefault: boolean;
  settings: Record<string, string>;
  localBackend?: { id: string; url: string; models_dir?: string | null };
  concurrency: Concurrency | null;
  onConcurrency: (next: Concurrency) => void;
  /** Reload the list (and the header's dropdown) after a change. */
  onChanged: () => Promise<void> | void;
}) {
  const t = useT();
  const kind = item.provider;
  const isSetUp = item.status !== "not_setup";
  const keyProvider = KEY_PROVIDERS[kind];
  const [modelsOpen, setModelsOpen] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "save" | "test" | "default" | "remove" | "signin">(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [address, setAddress] = useState(localBackend?.url || "http://127.0.0.1:8188");
  const [credits, setCredits] = useState<number | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  useEffect(() => {
    if (localBackend?.url) setAddress(localBackend.url);
  }, [localBackend?.url]);

  const run = async (what: NonNullable<typeof busy>, action: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await action();
    } catch (err: any) {
      setError(err?.message || t("settings.testError"));
    } finally {
      setBusy(null);
    }
  };

  const saveKey = (event: React.FormEvent) => {
    event.preventDefault();
    if (!keyProvider || !keyDraft.trim()) return;
    void run("save", async () => {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [keyProvider.setting]: keyDraft.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t(keyProvider.saveFailed));
      setKeyDraft("");
      await onChanged();
    });
  };

  const saveAddress = (event: React.FormEvent) => {
    event.preventDefault();
    if (!address.trim()) return;
    void run("save", async () => {
      const res = await fetch("/api/backends", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: localBackend?.id || "local-default", name: "ComfyUI", url: address.trim(), kind: "local" }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || t("settings.saveAddressFailed"));
      }
      await onChanged();
    });
  };

  const signInToModal = () =>
    run("signin", async () => {
      const res = await fetch("/api/compute/modal/authenticate", { method: "POST" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || t("settings.modalSignInIncomplete"));
      }
      await onChanged();
    });

  const test = () =>
    run("test", async () => {
      const res = await fetch("/api/backends/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind }),
      });
      const result = await res.json().catch(() => ({}));
      if (kind === "runninghub") setCredits(typeof result.credits === "number" ? result.credits : null);
      await onChanged();
      if (!res.ok) throw new Error(result.error || t("settings.testFailed"));
    });

  const makeDefault = () =>
    run("default", async () => {
      await callStudioOp("set_provider", { provider: kind });
      await onChanged();
    });

  const remove = () =>
    run("remove", async () => {
      await callStudioOp("remove_connection", { provider: kind });
      setConfirmRemove(false);
      await onChanged();
    });

  // The test checks the saved address; an unsaved edit would otherwise pass or fail on behalf of another server.
  const addressUnsaved = kind === "local" && address.trim().replace(/\/+$/, "") !== (localBackend?.url ?? "");
  const hasKey = Boolean(keyProvider && settings[keyProvider.setting]);
  const modalWorkspace = settings.modal_workspace || "";
  const concurrencyLane = kind === "local" ? null : kind;

  return (
    <div className="space-y-4 pt-3">
      {/* How it connects */}
      {keyProvider && (
        <form onSubmit={saveKey} className="space-y-2">
          <label className="block space-y-1.5">
            <span className="text-2xs text-ink-dim">{t("providers.apiKey")}</span>
            <input
              type="password"
              autoComplete="off"
              placeholder={
                hasKey
                  ? t("settings.falKeyConfigured")
                  : typeof keyProvider.placeholder === "string"
                    ? keyProvider.placeholder
                    : t(keyProvider.placeholder.key)
              }
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              className={TECHNICAL_INPUT_CLASS}
            />
          </label>
          {keyDraft.trim() && (
            <button type="submit" disabled={busy !== null} className={PRIMARY_CLASS}>
              {busy === "save" ? t("common.saving") : t("settings.saveKey")}
            </button>
          )}
        </form>
      )}

      {kind === "local" && (
        <form onSubmit={saveAddress} className="space-y-2">
          <label className="block space-y-1.5">
            <span className="text-2xs text-ink-dim">{t("providers.address")}</span>
            <input
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="http://127.0.0.1:8188"
              className={TECHNICAL_INPUT_CLASS}
            />
          </label>
          {(addressUnsaved || !isSetUp) && (
            <button type="submit" disabled={busy !== null} className={PRIMARY_CLASS}>
              {busy === "save" ? t("common.saving") : t("settings.saveServer")}
            </button>
          )}
        </form>
      )}

      {kind === "modal" && (
        <div className="space-y-2">
          {isSetUp && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-2xs">
              <dt className="text-ink-dim">{t("settings.workspace")}</dt>
              <dd className="font-mono text-ink text-right">{modalWorkspace || t("settings.notConnected")}</dd>
              {settings.modal_token_id && (
                <>
                  <dt className="text-ink-dim">{t("settings.proxyToken")}</dt>
                  <dd className="font-mono text-ink-dim text-right">{settings.modal_token_id}</dd>
                </>
              )}
            </dl>
          )}
          <button type="button" onClick={signInToModal} disabled={busy !== null} className={isSetUp ? BUTTON_CLASS : PRIMARY_CLASS}>
            {busy === "signin" ? t("settings.signingIn") : isSetUp ? t("settings.reconnectModal") : t("settings.signInModal")}
          </button>
        </div>
      )}

      {kind === "local" && (
        <BundledComfy
          local={localBackend}
          onlyIfInstalled={isSetUp}
          onChanged={() => {
            void onChanged();
          }}
        />
      )}

      {/* Test and default: only once there is something saved to test */}
      {isSetUp && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={test}
            disabled={busy !== null || addressUnsaved}
            title={addressUnsaved ? t("settings.saveBeforeTest") : undefined}
            className={BUTTON_CLASS}
          >
            {busy === "test" ? t("settings.testing") : t("settings.testConnection")}
          </button>
          {!isDefault && (
            <button type="button" onClick={makeDefault} disabled={busy !== null || item.status === "unavailable"} className={BUTTON_CLASS}>
              {t("providers.makeDefault")}
            </button>
          )}
          {credits !== null && (
            <span className="text-2xs text-ink-dim font-mono">
              {t("settings.runningHubCredits", { credits: credits.toLocaleString(uiLocale()) })}
            </span>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="text-2xs text-fail leading-relaxed">
          {error}
        </p>
      )}
      {item.status === "unavailable" && item.last_error && <ErrorDetails error={item.last_error} />}

      {isSetUp && concurrencyLane && concurrency && (
        <div className="pt-3 border-t border-hairline">
          <label className="flex items-center justify-between gap-3 text-2xs text-ink-dim">
            {t("settings.concurrency")}
            <IntegerInput
              min={1}
              max={CONCURRENCY_MAX[concurrencyLane]}
              value={concurrency[concurrencyLane]}
              onChange={(count) => {
                if (count !== null) onConcurrency({ ...concurrency, [concurrencyLane]: count });
              }}
              className={NUMBER_INPUT_CLASS}
            />
          </label>
        </div>
      )}

      {/* Closed until asked: asking Modal what it holds is a call to Modal. */}
      {isSetUp && WEIGHT_PROVIDERS.includes(kind) && (
        // An inset box with its own icon and a worded toggle, so it reads as part of this provider, not as another provider row.
        <div className="rounded-xl border border-hairline bg-bg/40">
          <button
            type="button"
            onClick={() => setModelsOpen((value) => !value)}
            aria-expanded={modelsOpen}
            aria-label={t("models.title")}
            className="w-full px-3 py-2 flex items-center gap-2 text-left text-2xs text-ink-dim hover:text-ink transition-colors"
          >
            <Icon.layers size={12} strokeWidth={ICON_STROKE} className="flex-none" aria-hidden="true" />
            <span className="flex-1 font-medium">{t("models.title")}</span>
            <span className="px-2 py-0.5 rounded-full border border-hairline">{modelsOpen ? t("models.hide") : t("models.show")}</span>
          </button>
          {modelsOpen && (
            <div className="px-3 pb-3 pt-1 border-t border-hairline">
              <ModelPacks backends={[{ id: item.id, name: item.name, kind }]} showTitle={false} />
            </div>
          )}
        </div>
      )}

      {isSetUp && (
        <div className="pt-3 border-t border-hairline">
          {confirmRemove ? (
            <div className="space-y-2">
              <p className="text-2xs text-ink-dim leading-relaxed">{t("providers.removeConfirm", { name: item.name })}</p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={remove}
                  disabled={busy !== null}
                  className="px-4 py-1.5 rounded-full bg-fail text-bg text-xs font-medium hover:bg-fail/90 transition-all disabled:opacity-40"
                >
                  {busy === "remove" ? t("providers.removing") : t("common.remove")}
                </button>
                <button type="button" onClick={() => setConfirmRemove(false)} className={BUTTON_CLASS}>
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          ) : (
            <button type="button" onClick={() => setConfirmRemove(true)} className="text-2xs text-fail hover:underline">
              {t("providers.remove")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
