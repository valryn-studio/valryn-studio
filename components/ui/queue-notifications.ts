"use client";

import { useCallback, useEffect, useState } from "react";
import { subscribeQueueEvents } from "./queue-state";
import { t } from "@/src/i18n";

const NOTIFY_PREF_KEY = "valryn-queue-notify";
const NOTIFY_LOCK_KEY = "valryn-queue-notify-lock";
const NOTIFY_LAST_KEY = "valryn-queue-notified-at";
const DEDUPE_WINDOW_MS = 5_000;
const ELECTION_DELAY_MS = 60;

/** Strip any leading `(N) ` count prefix from a tab title. */
export function stripTitleCount(title: string): string {
  return title.replace(/^\(\d+\)\s+/, "");
}

/** Format the tab title with an active job count when > 0. */
export function formatTitleWithCount(baseTitle: string, activeCount: number): string {
  const clean = stripTitleCount(baseTitle);
  return activeCount > 0 ? `(${activeCount}) ${clean}` : clean;
}

function readNotifyEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(NOTIFY_PREF_KEY) !== "false";
  } catch {
    return true;
  }
}

/**
 * Send at most one browser notification across all open tabs when the queue
 * empties, using a short localStorage election lock so tabs receiving the same
 * SSE event do not send duplicates.
 */
export function notifyQueueEmpty(finished: number, failed: number, tabId: string): void {
  if (finished + failed <= 0) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  if (!readNotifyEnabled()) return;

  const now = Date.now();
  try {
    const last = Number(localStorage.getItem(NOTIFY_LAST_KEY) || "0");
    if (now - last < DEDUPE_WINDOW_MS) return;
    const rawLock = localStorage.getItem(NOTIFY_LOCK_KEY);
    if (rawLock) {
      const parsed = JSON.parse(rawLock) as { tabId?: string; at?: number };
      if (parsed.at && now - parsed.at < DEDUPE_WINDOW_MS && parsed.tabId !== tabId) return;
    }
    localStorage.setItem(NOTIFY_LOCK_KEY, JSON.stringify({ tabId, at: now }));
  } catch {
    // If storage is unavailable, fall through and notify once.
  }

  setTimeout(() => {
    try {
      const last = Number(localStorage.getItem(NOTIFY_LAST_KEY) || "0");
      if (Date.now() - last < DEDUPE_WINDOW_MS) return;
      const rawLock = localStorage.getItem(NOTIFY_LOCK_KEY);
      if (rawLock) {
        const parsed = JSON.parse(rawLock) as { tabId?: string };
        if (parsed.tabId && parsed.tabId !== tabId) return;
      }
      localStorage.setItem(NOTIFY_LAST_KEY, String(Date.now()));
    } catch {}
    const body =
      failed > 0
        ? t("notify.queueDoneMixed", { finished, failed })
        : t(finished === 1 ? "notify.queueDoneOne" : "notify.queueDoneAll", { finished });
    try {
      new Notification(t("notify.queueDoneTitle"), { body });
    } catch {}
  }, ELECTION_DELAY_MS);
}

/**
 * Studio-wide queue monitor: shows the active job count in `document.title`
 * and sends a single browser notification (deduplicated across tabs) when the
 * queue drains to zero. Never asks for Notification permission automatically.
 */
export function useQueueMonitor(): void {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const tabId = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Math.random());
    const activeIds = new Set<string>();
    let finished = 0;
    let failed = 0;
    let baseTitle = stripTitleCount(document.title || "Valryn Studio");

    const syncTitle = () => {
      // Preserve route title changes made by Next.js while keeping the `(N)` prefix accurate.
      const currentClean = stripTitleCount(document.title || baseTitle);
      if (currentClean) baseTitle = currentClean;
      document.title = formatTitleWithCount(baseTitle, activeIds.size);
    };

    const refresh = async () => {
      try {
        const res = await fetch("/api/queue?limit=200");
        if (!res.ok) return;
        const data = await res.json();
        if (!Array.isArray(data.jobs)) return;
        activeIds.clear();
        for (const job of data.jobs) {
          if (job.status === "queued" || job.status === "running") activeIds.add(job.id);
        }
        syncTitle();
      } catch {}
    };

    void refresh();

    const unsubscribe = subscribeQueueEvents((event) => {
      if (event.status === "reconnected") {
        void refresh();
        return;
      }
      if (!event.jobId || !event.status) return;
      if (event.status === "queued" || event.status === "running") {
        activeIds.add(event.jobId);
        syncTitle();
        return;
      }
      if (event.status === "done" || event.status === "failed" || event.status === "canceled") {
        const wasActive = activeIds.size > 0;
        activeIds.delete(event.jobId);
        if (event.status === "done") finished++;
        else if (event.status === "failed") failed++;
        syncTitle();
        if (wasActive && activeIds.size === 0) {
          const doneCount = finished;
          const failCount = failed;
          finished = 0;
          failed = 0;
          notifyQueueEmpty(doneCount, failCount, tabId);
        }
      }
    });

    return () => {
      unsubscribe();
      document.title = stripTitleCount(document.title || baseTitle);
    };
  }, []);
}

/** User-initiated browser notification preference for queue completion. */
export function useNotifyPreference() {
  const supported = typeof window !== "undefined" && typeof Notification !== "undefined";
  const [permission, setPermission] = useState<NotificationPermission>(() => (supported ? Notification.permission : "denied"));
  const [enabled, setEnabled] = useState<boolean>(() => readNotifyEnabled());

  const toggle = useCallback(async () => {
    if (!supported) return;
    if (Notification.permission === "default") {
      const result = await Notification.requestPermission();
      setPermission(result);
      if (result === "granted") {
        try {
          localStorage.setItem(NOTIFY_PREF_KEY, "true");
        } catch {}
        setEnabled(true);
      }
      return;
    }
    if (Notification.permission !== "granted") return;
    const next = !enabled;
    try {
      localStorage.setItem(NOTIFY_PREF_KEY, String(next));
    } catch {}
    setEnabled(next);
  }, [supported, enabled]);

  return {
    supported,
    permission,
    active: supported && permission === "granted" && enabled,
    toggle,
  };
}
