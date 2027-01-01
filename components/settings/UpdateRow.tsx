"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/src/i18n";
import { buildBugReportUrl, DISCORD_INVITE_URL } from "@/src/media/bug-report";
import { callStudioOp } from "../ui/ops";
import { BUTTON_CLASS, PRIMARY_CLASS } from "./shared";
import { formatSize } from "./units";

export interface UpdateStatus {
  version: string;
  install: "portable" | "source";
  latest: { version: string; url: string; size_bytes: number | null; newer: boolean } | null;
  checked_at?: string | null;
  state: "idle" | "downloading" | "preparing" | "ready" | "restarting";
  ready_version: string | null;
  bytes_done: number;
  bytes_total: number;
  error: string | null;
  auto_check?: boolean;
  just_updated?: boolean;
  whats_new_url?: string | null;
  system?: string | null;
  provider?: string | null;
  bundled_comfy?: boolean;
  server_pid: number;
}

const POLL_MS = 1000;
const WHATS_NEW_SEEN_KEY = "valryn-whats-new-seen";

function hasSeenWhatsNew(version: string): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(WHATS_NEW_SEEN_KEY) === version;
  } catch {
    return false;
  }
}

function markSeenWhatsNew(version: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(WHATS_NEW_SEEN_KEY, version);
  } catch {}
}

/**
 * Valryn's version and its update. Checks automatically at startup and at most
 * once a day when enabled; downloads and installs only on a click.
 * A restart ends the server, so the row waits for a new one and reloads.
 */
export function UpdateRow() {
  const t = useT();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [savingAuto, setSavingAuto] = useState(false);
  const [seenPostRestart, setSeenPostRestart] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Only the newest call's answer counts: a slow status read from before a click would undo what the click showed.
  const newest = useRef(0);

  const call = useCallback(async (op: string, input: Record<string, unknown> = {}) => {
    const turn = ++newest.current;
    setError(null);
    try {
      const next = await callStudioOp<UpdateStatus>(op, input);
      if (turn === newest.current) {
        setStatus(next);
        if (next.just_updated && hasSeenWhatsNew(next.version)) setSeenPostRestart(true);
      }
    } catch (err: any) {
      if (turn === newest.current) setError(err.message);
    }
  }, []);

  useEffect(() => {
    void call("get_update_status");
  }, [call]);

  // Mark post-restart "What's new" as shown once Settings closes after displaying it.
  const shownPostRestart = useRef<string | null>(null);
  useEffect(() => {
    if (status?.just_updated && status.whats_new_url && !seenPostRestart) {
      shownPostRestart.current = status.version;
    }
  }, [status, seenPostRestart]);
  useEffect(() => {
    return () => {
      if (shownPostRestart.current) markSeenWhatsNew(shownPostRestart.current);
    };
  }, []);

  const state = status?.state;
  const pid = status?.server_pid;
  const polling = state === "downloading" || state === "preparing" || state === "restarting";
  useEffect(() => {
    if (!polling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const turn = newest.current;
      try {
        const next = await callStudioOp<UpdateStatus>("get_update_status");
        if (stopped) return;
        if (state === "restarting" && next.server_pid !== pid) {
          window.location.reload();
          return;
        }
        if (turn === newest.current) setStatus(next);
      } catch {
        // While it restarts, no answer is expected; otherwise the next one says what happened.
      }
      if (!stopped) timer = setTimeout(tick, POLL_MS);
    };
    timer = setTimeout(tick, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [polling, state, pid]);

  if (!status && !error) return null;
  const latest = status?.latest;
  const percent = status?.bytes_total ? Math.floor((status.bytes_done / status.bytes_total) * 100) : 0;
  const message = error ?? status?.error;
  const autoCheck = status?.auto_check !== false;
  const activeUpdate = Boolean(latest?.newer || state === "downloading" || state === "preparing" || state === "ready");
  const whatsNewUrl = status?.whats_new_url && (activeUpdate || (status.just_updated && !seenPostRestart)) ? status.whats_new_url : null;

  const toggleAutoCheck = async (next: boolean) => {
    setSavingAuto(true);
    setError(null);
    setStatus((prev) => (prev ? { ...prev, auto_check: next } : prev));
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto_check_updates: String(next) }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err: any) {
      setStatus((prev) => (prev ? { ...prev, auto_check: !next } : prev));
      setError(err?.message ?? "Could not save setting.");
    } finally {
      setSavingAuto(false);
    }
  };

  return (
    <div className="pt-4 border-t border-hairline flex-none space-y-2 font-sans">
      <div className="flex items-center justify-between gap-3 min-h-[30px]">
        <div className="text-xs text-ink-dim min-w-0" aria-live="polite">
          <span>Valryn Studio {status?.version}</span>
          {status && (
            <>
              {state === "downloading" && <span> · {t("update.downloading", { version: latest?.version ?? "", percent })}</span>}
              {state === "preparing" && <span> · {t("update.preparing", { version: latest?.version ?? "" })}</span>}
              {state === "ready" && <span className="text-ink"> · {t("update.ready", { version: status.ready_version ?? "" })}</span>}
              {state === "restarting" && <span> · {t("update.restarting")}</span>}
              {state === "idle" && latest && !latest.newer && <span> · {t("update.current")}</span>}
              {state === "idle" && latest?.newer && (
                <>
                  {" · "}
                  <a href={latest.url} target="_blank" rel="noreferrer" className="text-ink underline underline-offset-2">
                    {t("update.available", { version: latest.version })}
                  </a>
                </>
              )}
              {whatsNewUrl && (
                <>
                  {" · "}
                  <a
                    href={whatsNewUrl}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => {
                      if (status.just_updated && !activeUpdate) {
                        markSeenWhatsNew(status.version);
                        setSeenPostRestart(true);
                      }
                    }}
                    className="text-ink underline underline-offset-2 whitespace-nowrap"
                  >
                    {t("update.whatsNew")}
                  </a>
                </>
              )}
            </>
          )}
        </div>
        <div className="flex items-center gap-2 flex-none">
          {(state === "downloading" || state === "preparing") && (
            <button type="button" className={BUTTON_CLASS} onClick={() => void call("download_update", { cancel: true })}>
              {t("common.cancel")}
            </button>
          )}
          {state === "ready" && (
            <>
              <button type="button" className={BUTTON_CLASS} onClick={() => void call("download_update", { cancel: true })}>
                {t("update.discard")}
              </button>
              <button type="button" className={PRIMARY_CLASS} onClick={() => void call("install_update")}>
                {t("update.restart")}
              </button>
            </>
          )}
          {state === "idle" && latest?.newer && status?.install === "portable" && latest.size_bytes !== null && (
            <button type="button" className={PRIMARY_CLASS} onClick={() => void call("download_update")}>
              {t("update.download", { size: formatSize(latest.size_bytes) })}
            </button>
          )}
          {state === "idle" && !latest?.newer && (
            <button
              type="button"
              className={BUTTON_CLASS}
              disabled={checking}
              onClick={async () => {
                setChecking(true);
                await call("get_update_status", { check: true });
                setChecking(false);
              }}
            >
              {checking ? t("update.checking") : t("update.check")}
            </button>
          )}
        </div>
      </div>
      {status && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="inline-flex items-center gap-2 text-2xs text-ink-dim cursor-pointer select-none">
            <input
              type="checkbox"
              checked={autoCheck}
              disabled={savingAuto}
              onChange={(event) => void toggleAutoCheck(event.target.checked)}
            />
            <span className="whitespace-nowrap">{t("update.autoCheck")}</span>
          </label>
          <div className="flex items-center gap-3 text-2xs text-ink-dim">
            <a
              href={buildBugReportUrl({
                version: status.version,
                install: status.install,
                provider: status.provider,
                bundledComfy: status.bundled_comfy,
                system: status.system,
              })}
              target="_blank"
              rel="noreferrer"
              className="hover:text-ink underline underline-offset-2 whitespace-nowrap"
            >
              {t("report.problem")}
            </a>
            <a
              href={DISCORD_INVITE_URL}
              target="_blank"
              rel="noreferrer"
              className="hover:text-ink underline underline-offset-2 whitespace-nowrap"
            >
              {t("report.discord")}
            </a>
          </div>
        </div>
      )}
      {message && (
        <p role="alert" className="text-2xs text-fail break-words">
          {message}
        </p>
      )}
    </div>
  );
}
