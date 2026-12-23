"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { subscribeQueueEvents } from "../ui/queue-state";
import { useT } from "@/src/i18n";
import { jobPlace, type Place } from "./places";

export interface FinishedJob {
  id: string;
  type: string;
  status: "done" | "failed" | string;
  params_json?: string | null;
}

export interface Notice {
  /** How many jobs finished and how many of them failed, since the notice was last shown. */
  done: number;
  failed: number;
  /** The newest finished job's kind and where its output went. */
  type: string;
  place: Place | null;
}

/** One notice for a burst of finished jobs: counts, and the newest one's place to open. */
export function noticeFor(jobs: FinishedJob[]): Notice | null {
  if (!jobs.length) return null;
  const newest = jobs[jobs.length - 1];
  return {
    done: jobs.filter((job) => job.status === "done").length,
    failed: jobs.filter((job) => job.status === "failed").length,
    type: newest.type,
    place: newest.status === "done" ? jobPlace(newest) : null,
  };
}

/** Finished jobs are gathered this long, so a batch landing at once makes one notice. */
const GATHER_MS = 700;
/** A notice leaves on its own after this long unless pointed at. */
export const NOTICE_MS = 9000;

/**
 * Watch this project's jobs finish and show one notice for each burst, with
 * Open for where the newest landed, or Jobs when one failed.
 */
export function useJobNotice(projectId: string) {
  const [notice, setNotice] = useState<Notice | null>(null);
  useEffect(() => {
    let ids: string[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let alive = true;
    const collect = async () => {
      timer = null;
      const wanted = ids;
      ids = [];
      try {
        const response = await fetch(`/api/queue?projectId=${encodeURIComponent(projectId)}`);
        if (!response.ok || !alive) return;
        const { jobs } = (await response.json()) as { jobs: FinishedJob[] };
        const finished = wanted
          .map((id) => jobs.find((job) => job.id === id))
          .filter((job): job is FinishedJob => !!job && (job.status === "done" || job.status === "failed"));
        const next = noticeFor(finished);
        if (next && alive) setNotice(next);
      } catch {
        /* A notice is never worth an error. */
      }
    };
    const stop = subscribeQueueEvents((event) => {
      if (!event.jobId || (event.projectId && event.projectId !== projectId)) return;
      if (event.status !== "done" && event.status !== "failed") return;
      if (!ids.includes(event.jobId)) ids.push(event.jobId);
      if (!timer) timer = setTimeout(collect, GATHER_MS);
    });
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      stop();
    };
  }, [projectId]);
  const dismiss = useCallback(() => setNotice(null), []);
  return { notice, dismiss };
}

export function JobNotice({
  notice,
  placeName,
  onOpen,
  onOpenJobs,
  onDismiss,
  kindLabel,
}: {
  notice: Notice;
  placeName: (place: Place) => string | null;
  onOpen: (place: Place) => void;
  onOpenJobs: () => void;
  onDismiss: () => void;
  kindLabel: (type: string) => string;
}) {
  const t = useT();
  const [held, setHeld] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (held) return;
    timer.current = setTimeout(onDismiss, NOTICE_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [notice, held, onDismiss]);

  const total = notice.done + notice.failed;
  const where = notice.place ? placeName(notice.place) : null;
  const text =
    total === 1
      ? notice.failed
        ? t("notice.oneFailed", { kind: kindLabel(notice.type) })
        : t("notice.oneDone", { kind: kindLabel(notice.type) })
      : notice.failed
        ? t("notice.manyFailed", { count: total, failed: notice.failed })
        : t("notice.manyDone", { count: total });

  return (
    <div
      role="status"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      className="fixed bottom-6 right-6 z-[55] flex items-center gap-3 pl-4 pr-2 py-2 rounded-full bg-surface-1 border border-hairline shadow-2xl text-xs"
    >
      <span className={notice.failed ? "text-warn" : "text-ink"}>{text}</span>
      {where && <span className="text-ink-dim truncate max-w-[220px]">{where}</span>}
      {notice.failed > 0 ? (
        <button
          type="button"
          onClick={() => {
            onOpenJobs();
            onDismiss();
          }}
          className="px-2.5 py-1 rounded-full bg-surface-2 text-ink hover:bg-surface-2/70"
        >
          {t("notice.openJobs")}
        </button>
      ) : (
        notice.place && (
          <button
            type="button"
            onClick={() => {
              onOpen(notice.place!);
              onDismiss();
            }}
            className="px-2.5 py-1 rounded-full bg-accent text-bg hover:bg-accent/90"
          >
            {t("notice.open")}
          </button>
        )
      )}
      <button type="button" onClick={onDismiss} aria-label={t("notice.dismiss")} className="p-1 rounded-full text-ink-dim hover:text-ink">
        <Icon.close size={12} strokeWidth={ICON_STROKE} />
      </button>
    </div>
  );
}
