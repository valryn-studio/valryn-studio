"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { callStudioOp } from "../ui/ops";
import { useT } from "@/src/i18n";
import { formatSize } from "./units";
import { BUTTON_CLASS, ErrorDetails, PANEL_CLASS, PRIMARY_CLASS } from "./shared";

/*
  The bundled ComfyUI: the portable ComfyUI Valryn installs for itself, for a
  computer with no ComfyUI of its own. Every control is an op the film agent
  also calls (`install_model_packs` with the `comfyui` pack, `start_comfyui`,
  `stop_comfyui`, `use_bundled_comfyui`), so each click is the consent the op
  asks for. Nothing here starts ComfyUI on its own.
*/

export interface BundledComfyStatus {
  available: boolean;
  installed: boolean;
  size_bytes: number;
  nodes: Array<{ id: string; repo: string; installed: boolean }>;
  state: "not_installed" | "stopped" | "starting" | "running" | "other";
  url: string;
  pid: number | null;
  models_dir: string | null;
  install: { installing: boolean; bytes_done: number; bytes_total: number; error: string | null };
}

/** Followed this often while it installs or starts. */
const POLL_MS = 2000;

const BUTTON = BUTTON_CLASS;
const PRIMARY = PRIMARY_CLASS;

export function BundledComfy({
  local,
  onChanged,
  onlyIfInstalled = false,
}: {
  /** Show nothing until it is installed or installing: Local already reaches a ComfyUI of its own. */
  onlyIfInstalled?: boolean;
  /** The Local connection as saved, to tell whether it already points here. */
  local: { url: string; models_dir?: string | null } | undefined;
  onChanged: () => void;
}) {
  const t = useT();
  const [status, setStatus] = useState<BundledComfyStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await callStudioOp<BundledComfyStatus>("get_comfyui_status"));
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const following = Boolean(status && (status.install.installing || status.state === "starting"));
  useEffect(() => {
    if (!following) return;
    const timer = setInterval(() => {
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [following, load]);

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      await load();
      setBusy(false);
    }
  };

  if (!status) return null;
  if (onlyIfInstalled && !status.installed && !status.install.installing) return null;
  const inUse = Boolean(local && local.url === status.url && status.models_dir && local.models_dir === status.models_dir);
  const nodesMissing = status.nodes.some((node) => !node.installed);
  const percent = status.install.bytes_total > 0 ? Math.floor((status.install.bytes_done / status.install.bytes_total) * 100) : 0;

  const badge = status.install.installing ? (
    <span className="text-2xs text-warn tabular-nums">{t("settings.bundledInstalling", { percent })}</span>
  ) : !status.installed ? (
    <span className="text-2xs text-ink-faint">{t("settings.bundledNotInstalled")}</span>
  ) : status.state === "running" ? (
    <span className="text-2xs text-health">{t("settings.bundledRunning")}</span>
  ) : status.state === "starting" ? (
    <span className="text-2xs text-warn animate-pulse">{t("settings.bundledStarting")}</span>
  ) : status.state === "other" ? (
    <span className="text-2xs text-warn">{t("settings.bundledOther")}</span>
  ) : status.state === "stopped" ? (
    <span className="text-2xs text-ink-dim">{t("settings.bundledStopped")}</span>
  ) : (
    <span className="text-2xs text-ink-faint">{t("settings.bundledNotInstalled")}</span>
  );

  return (
    <div className={PANEL_CLASS}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Icon.comfy size={14} strokeWidth={ICON_STROKE} className="text-ink" />
          <span className="text-xs font-medium text-ink">{t("settings.bundledTitle")}</span>
        </div>
        {status.available && badge}
      </div>

      {!status.available && <p className="text-2xs text-ink-faint leading-relaxed">{t("settings.bundledUnavailable")}</p>}

      {status.available && status.installed && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-2xs">
          <dt className="text-ink-faint">{t("settings.bundledAddress")}</dt>
          <dd className="font-mono text-ink">{status.url}</dd>
          <dt className="text-ink-faint">{t("settings.bundledNodes")}</dt>
          <dd className={nodesMissing ? "text-fail" : "text-ink"}>
            {status.nodes.map((node) => node.repo.split("/").pop()).join(", ")}
            {nodesMissing ? ` · ${t("settings.bundledNodesMissing")}` : ""}
          </dd>
          <dt className="text-ink-faint">{t("settings.bundledLocal")}</dt>
          <dd className="text-ink">{inUse ? t("settings.bundledInUse") : t("settings.bundledNotInUse")}</dd>
        </dl>
      )}

      {status.available && (
        <div className="flex flex-wrap items-center gap-2">
          {(!status.installed || nodesMissing) && (
            <button
              type="button"
              disabled={busy || status.install.installing}
              onClick={() => act(() => callStudioOp("install_model_packs", { packs: ["comfyui"] }))}
              className={PRIMARY}
            >
              {status.install.installing
                ? t("settings.bundledInstalling", { percent })
                : t("settings.bundledInstall", { size: formatSize(status.size_bytes) })}
            </button>
          )}
          {status.installed && (status.state === "stopped" || status.state === "starting") && (
            <button
              type="button"
              disabled={busy || status.state === "starting"}
              onClick={() => act(() => callStudioOp("start_comfyui"))}
              className={PRIMARY}
            >
              {t("settings.bundledStart")}
            </button>
          )}
          {(status.state === "running" || status.state === "starting") && (
            <button type="button" disabled={busy} onClick={() => act(() => callStudioOp("stop_comfyui"))} className={BUTTON}>
              {t("settings.bundledStop")}
            </button>
          )}
          {status.installed && !inUse && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await callStudioOp("use_bundled_comfyui");
                  onChanged();
                })
              }
              className={BUTTON}
            >
              {t("settings.bundledUse")}
            </button>
          )}
        </div>
      )}

      {(error || status.install.error) && <ErrorDetails error={(error ?? status.install.error)!} />}
    </div>
  );
}
