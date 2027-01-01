"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { PlaceThumb } from "../ui/PlaceThumb";
import { useDialogFocus } from "../ui/useDialogFocus";
import { useNotifyPreference } from "../ui/queue-notifications";
import { BLANK_BUG_REPORT_URL, DISCORD_INVITE_URL } from "@/src/media/bug-report";
import { callStudioOp } from "../ui/ops";
import { Dialog } from "../ui/Dialog";
import type { CostEvent } from "@/src/server/logs";
import { callOp } from "../ui/ops";
import { subscribeQueueEvents } from "../ui/queue-state";
import { t, useT, type MessageKey } from "@/src/i18n";
import { jobPlace, type Place } from "../workspace/places";

interface LogEntry {
  id: string | number;
  level: "info" | "warn" | "error";
  source: string;
  message: string;
  detail?: string | null;
  cost?: CostEvent;
  at?: string;
  created_at?: string;
  count?: number;
  last_at?: string;
}

interface JobEntry {
  id: string;
  project_id: string;
  type: string;
  status: "queued" | "running" | "done" | "failed" | "canceled";
  progress: number | null;
  params_json: string;
  remote_id: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  exec_ms?: number | null;
  error: string | null;
}

interface JobRow {
  id: string;
  job?: JobEntry;
  cost?: CostEvent;
  costEntry?: LogEntry;
  timestamp: number;
  /** Upkeep rows (warm-up, idle) in a run, folded into this one; it is the newest. */
  folded?: JobRow[];
}

interface LogsDrawerProps {
  projectId?: string;
  /** Without a projectId the drawer lists every project's jobs and adds a Project column named from this map. */
  projectNames?: Record<string, string>;
  onClose: () => void;
  /** Inside a project: a job's shot, scene or reference by name, and opening it (the drawer then closes). */
  placeName?: (place: Place) => string | null;
  /** A place's picture, and a project's cover where every project is listed. */
  placeThumb?: (place: Place) => string | null;
  projectThumb?: (projectId: string) => string | null;
  onOpenPlace?: (place: Place) => void;
}

// Picture, what it is, status, time, cost, cancel.
const GRID = "grid grid-cols-[64px_minmax(0,1fr)_64px_72px_84px_48px] gap-3 items-center px-2";

function getEntryTimestamp(entry: LogEntry): number {
  const raw = entry.last_at || entry.at || entry.created_at;
  if (!raw) return 0;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

const SYSTEM_LABEL: Record<CostEvent["system"], string> = { local: "Local", modal: "Modal", fal: "FAL.AI", runninghub: "RunningHub" };
const PAGE_SIZE = 25;
/** How long job events are gathered before the table is read again. */
const JOB_EVENT_REFRESH_MS = 250;
/** Past this many changed jobs the listing is read again instead (the queue route answers up to 200 by id). */
const MAX_CHANGED = 200;

const inProject = (projectId?: string) => (projectId ? `&projectId=${encodeURIComponent(projectId)}` : "");

/** Costs from the first job listed or the start of today, whichever is earlier: today's totals need every cost of today. */
function costsFrom(since: string | null): string {
  if (!since) return "";
  const today = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
  return `&since=${encodeURIComponent(since < today ? since : today)}`;
}

const newestId = (entries: LogEntry[], known: number) => entries.reduce((newest, entry) => Math.max(newest, Number(entry.id) || 0), known);

async function getJson(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}
const STATUS_KEYS: Record<string, MessageKey> = {
  queued: "jobs.status.queued",
  done: "jobs.status.done",
  failed: "jobs.status.failed",
  canceled: "jobs.status.canceled",
};

function clock(ms: number): string {
  const d = new Date(ms);
  const time = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${time}`;
}

function jobLabel(cost: CostEvent): string {
  return cost.kind === "video"
    ? t("jobs.kind.video")
    : cost.kind === "image"
      ? t("jobs.kind.image")
      : cost.kind === "audio"
        ? t("jobs.kind.speech")
        : cost.kind === "boot"
          ? t("jobs.kind.warmup")
          : cost.kind === "idle"
            ? t("jobs.kind.idle")
            : t("jobs.kind.other");
}

function jobSystem(job: JobEntry): CostEvent["system"] | null {
  try {
    const provider = JSON.parse(job.params_json || "{}").routing?.provider;
    return provider === "local" || provider === "modal" || provider === "fal" || provider === "runninghub" ? provider : null;
  } catch {
    return null;
  }
}

export function queueJobLabel(type: string): string {
  const labels: Record<string, MessageKey> = {
    video_generate: "jobs.kind.video",
    image_generate: "jobs.kind.image",
    audio_tts: "jobs.kind.speech",
    audio_generate: "jobs.kind.musicSfx",
    video_matte: "job.removeBackground",
    audio_enhance: "job.cleanVoice",
    audio_transcribe: "job.transcript",
    video_upscale: "job.upscale",
    motion_render: "job.motionGraphic",
    face_check: "job.faceCheck",
    face_fix: "job.faceFix",
    assemble: "jobs.kind.assemble",
    modal_warmup: "jobs.kind.warmup",
    modal_idle: "jobs.kind.idle",
  };
  return labels[type] ? t(labels[type]) : type.replace(/_/g, " ");
}

function mergeJobRows(jobs: JobEntry[], entries: LogEntry[]): JobRow[] {
  const rows = new Map<string, JobRow>();
  for (const entry of entries) {
    if (!entry.cost) continue;
    // Warm-up and idle belong to no job, so each is its own row.
    if (!entry.cost.job_id) {
      if (entry.cost.kind === "boot" || entry.cost.kind === "idle") {
        rows.set(`event-${entry.id}`, { id: `event-${entry.id}`, cost: entry.cost, costEntry: entry, timestamp: getEntryTimestamp(entry) });
      }
      continue;
    }
    const id = entry.cost.job_id;
    const previous = rows.get(id);
    if (!previous || getEntryTimestamp(entry) > (previous.costEntry ? getEntryTimestamp(previous.costEntry) : 0)) {
      rows.set(id, { ...previous, id, cost: entry.cost, costEntry: entry, timestamp: getEntryTimestamp(entry) });
    }
  }
  for (const job of jobs) {
    const previous = rows.get(job.id);
    rows.set(job.id, { ...previous, id: job.id, job, timestamp: Date.parse(job.created_at) || previous?.timestamp || 0 });
  }
  return [...rows.values()].sort((a, b) => {
    const priority = (row: JobRow) => (row.job?.status === "running" ? 0 : row.job?.status === "queued" ? 1 : 2);
    return priority(a) - priority(b) || b.timestamp - a.timestamp;
  });
}

/** A row's cost, always to a tenth of a cent so the column lines up. The column is headed Est. Cost, so values carry no `~`. */
export function rowUsd(usd: number): string {
  return `$${usd.toFixed(3)}`;
}

function costLabel(cost: CostEvent): string {
  if (cost.usd != null) return rowUsd(cost.usd);
  return cost.system === "local" ? rowUsd(0) : t("jobs.unavailable");
}

const isUpkeep = (row: JobRow) => !row.job && !row.cost?.job_id && (row.cost?.kind === "boot" || row.cost?.kind === "idle");

/**
 * Fold each run of upkeep rows of one kind on one system (Modal warming up
 * between jobs, then idling) into its newest row. Its cost is their sum,
 * unavailable when any is; its compute time is theirs together.
 */
export function foldUpkeep(rows: JobRow[]): JobRow[] {
  const out: JobRow[] = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    if (last && isUpkeep(row) && isUpkeep(last) && last.cost!.kind === row.cost!.kind && last.cost!.system === row.cost!.system) {
      const members = [...(last.folded ?? [last]), row];
      const usd = members.some((member) => member.cost!.usd == null)
        ? null
        : members.reduce((sum, member) => sum + (member.cost!.usd ?? 0), 0);
      const seconds = members.every((member) => member.cost!.render_s != null)
        ? members.reduce((sum, member) => sum + member.cost!.render_s!, 0)
        : undefined;
      out[out.length - 1] = {
        ...members[0],
        folded: members,
        cost: { ...members[0].cost!, usd, render_s: seconds, request_id: undefined, formula: undefined },
      };
    } else {
      out.push(row);
    }
  }
  return out;
}

function jobMedia(job: JobEntry | undefined, cost: CostEvent | undefined): { resolution: string; length: string } {
  let params: Record<string, any> = {};
  if (job) {
    try {
      params = JSON.parse(job.params_json || "{}");
    } catch {
      /* Older malformed job metadata has no dimensions. */
    }
  }
  const isImage = job?.type === "image_generate" || (!job && cost?.kind === "image");
  const isVideo = job?.type === "video_generate" || (!job && cost?.kind === "video");
  const width = Number(params.width ?? params.snapshot?.output?.width ?? cost?.width);
  const height = Number(params.height ?? params.snapshot?.output?.height ?? cost?.height);
  const duration = Number(params.duration_s ?? params.snapshot?.output?.duration_s ?? cost?.clip_s);
  return {
    resolution:
      (isImage || isVideo) && Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 ? `${width}×${height}` : "—",
    length: isVideo && Number.isFinite(duration) && duration > 0 ? t("jobs.durationSeconds", { s: Number(duration.toFixed(1)) }) : "—",
  };
}

function jobDuration(job: JobEntry | undefined, cost: CostEvent | undefined): string {
  const ms =
    job?.exec_ms ??
    (job?.started_at && job.finished_at
      ? Date.parse(job.finished_at) - Date.parse(job.started_at)
      : job?.status === "running" && job.started_at
        ? Date.now() - Date.parse(job.started_at)
        : null);
  const seconds = ms != null && Number.isFinite(ms) ? ms / 1000 : cost?.render_s;
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "—";
  return seconds >= 60
    ? t("jobs.durationMinutes", { m: Math.floor(seconds / 60), s: Math.round(seconds % 60) })
    : t("jobs.durationSeconds", { s: Math.round(seconds) });
}

/** Start is the end time minus measured compute; unknown compute has no start. */
function costTimes(entry: LogEntry, cost: CostEvent): { start: string; end: string } {
  const end = getEntryTimestamp(entry);
  if (!end) return { start: "—", end: "—" };
  return { start: cost.render_s == null ? "—" : clock(end - cost.render_s * 1000), end: clock(end) };
}

function CopyId({ label, value }: { label: string; value?: string }) {
  const t = useT();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  if (!value) return <span className="text-ink-faint">—</span>;
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopyState("copied");
        } catch {
          setCopyState("failed");
        }
        window.setTimeout(() => setCopyState("idle"), 2000);
      }}
      title={t("jobs.copyTitle", { label, value })}
      aria-label={t("jobs.copyAria", { label })}
      className="font-mono text-ink-dim hover:text-ink rounded px-1 -mx-1 hover:bg-surface-2 focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink"
    >
      {copyState === "copied" ? t("common.copied") : copyState === "failed" ? t("jobs.copyFailed") : value.slice(0, 8)}
    </button>
  );
}

/** The issue form for a failed job, blank until the server has filled it in. */
function ReportLink({ jobId }: { jobId: string }) {
  const t = useT();
  const [url, setUrl] = useState(BLANK_BUG_REPORT_URL);
  useEffect(() => {
    let live = true;
    void callStudioOp<{ url: string }>("get_problem_report", { job_id: jobId })
      .then((report) => {
        if (live) setUrl(report.url);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [jobId]);
  return (
    <a href={url} target="_blank" rel="noreferrer" className="hover:text-ink underline underline-offset-2 whitespace-nowrap">
      {t("report.problem")}
    </a>
  );
}

export function LogsDrawer({ projectId, projectNames, onClose, placeName, placeThumb, projectThumb, onOpenPlace }: LogsDrawerProps) {
  const t = useT();
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  const notify = useNotifyPreference();
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [jobs, setJobs] = useState<JobEntry[]>([]);
  const [system, setSystem] = useState<"all" | CostEvent["system"]>("all");
  const [page, setPage] = useState(1);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [canceling, setCanceling] = useState<string | null>(null);
  const [confirmCancelAll, setConfirmCancelAll] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  // The one row whose facts are open.
  const [opened, setOpened] = useState<string | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  // The time the newest jobs listed are complete from; null once the whole history is loaded.
  const [since, setSince] = useState<string | null>(null);
  const wantsAll = useRef(false);
  const lastCostId = useRef(0);
  // One read at a time, so an older answer never lands over a newer one.
  const reading = useRef<Promise<void>>(Promise.resolve());

  const read = useCallback(
    (work: () => Promise<void>) => {
      reading.current = reading.current.then(async () => {
        try {
          setIsRefreshing(true);
          await work();
          setDrawerError(null);
        } catch (err) {
          console.error("Failed to load logs:", err);
          setDrawerError(t("jobs.loadFailed"));
        } finally {
          setIsRefreshing(false);
        }
      });
      return reading.current;
    },
    [t],
  );

  /** Every active job and the newest finished ones, or the whole history once it was asked for. */
  const fetchLogs = useCallback(
    () =>
      read(async () => {
        const queue = await getJson(`/api/queue?history=${wantsAll.current ? "all" : "recent"}${inProject(projectId)}`);
        const from: string | null = queue.since ?? null;
        const logs = await getJson(`/api/logs?costs=only${costsFrom(from)}`);
        const costs: LogEntry[] = Array.isArray(logs.entries) ? logs.entries : [];
        lastCostId.current = newestId(costs, 0);
        setEntries(costs);
        setJobs(Array.isArray(queue.jobs) ? queue.jobs : []);
        setSince(from);
      }),
    [projectId, read],
  );

  /** Only the jobs that changed and the costs recorded since the last read. */
  const fetchChanged = useCallback(
    (ids: string[]) =>
      read(async () => {
        const [queue, logs] = await Promise.all([
          getJson(`/api/queue?history=ids&ids=${ids.map(encodeURIComponent).join(",")}${inProject(projectId)}`),
          getJson(`/api/logs?costs=only&after=${lastCostId.current}`),
        ]);
        const costs: LogEntry[] = Array.isArray(logs.entries) ? logs.entries : [];
        lastCostId.current = newestId(costs, lastCostId.current);
        const changed = new Set(ids);
        setEntries((previous) => [...costs, ...previous]);
        setJobs((previous) => [...(Array.isArray(queue.jobs) ? queue.jobs : []), ...previous.filter((job) => !changed.has(job.id))]);
      }),
    [projectId, read],
  );

  const loadAll = () => {
    if (since === null || wantsAll.current) return;
    wantsAll.current = true;
    void fetchLogs();
  };

  useEffect(() => {
    fetchLogs();
    // A batch queues or lands many jobs at once; they are read again once, together.
    let pending: ReturnType<typeof setTimeout> | null = null;
    const changed = new Set<string>();
    const stop = subscribeQueueEvents((data) => {
      if (!data.jobId) return;
      if (data.status === "running") {
        setJobs((previous) =>
          previous.map((job) => (job.id === data.jobId ? { ...job, status: "running", progress: data.progress ?? job.progress } : job)),
        );
      } else if (["queued", "done", "failed", "canceled"].includes(data.status ?? "")) {
        changed.add(data.jobId);
        if (pending) return;
        pending = setTimeout(() => {
          pending = null;
          const ids = [...changed];
          changed.clear();
          if (ids.length > MAX_CHANGED) fetchLogs();
          else fetchChanged(ids);
        }, JOB_EVENT_REFRESH_MS);
      }
    });
    return () => {
      if (pending) clearTimeout(pending);
      stop();
    };
  }, [fetchLogs, fetchChanged]);

  const projectEntries = useMemo(
    () => entries.filter((entry) => !projectId || !entry.cost?.project_id || entry.cost.project_id === projectId),
    [entries, projectId],
  );
  // Today's costs can reach back past the jobs listed; they count in the totals, not as rows without their job.
  const rowEntries = useMemo(
    () => (since ? projectEntries.filter((entry) => (entry.at ?? "") >= since) : projectEntries),
    [projectEntries, since],
  );
  const rows = useMemo(
    () =>
      foldUpkeep(
        mergeJobRows(jobs, rowEntries).filter(
          (row) => system === "all" || (row.cost?.system || (row.job && jobSystem(row.job))) === system,
        ),
      ),
    [jobs, rowEntries, system],
  );
  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const visibleRows = rows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  const today = new Date().toDateString();
  const todayCosts = projectEntries.filter((entry) => entry.cost && entry.at && new Date(entry.at).toDateString() === today);
  const hasUnknown = todayCosts.some((entry) => entry.cost?.system !== "local" && entry.cost?.usd === null);
  const total = hasUnknown ? null : todayCosts.reduce((sum, entry) => sum + (entry.cost?.usd ?? 0), 0);
  const totalsBySystem = Object.fromEntries(
    (["modal", "fal", "runninghub", "local"] as const).map((name) => [
      name,
      name !== "local" && todayCosts.some((entry) => entry.cost?.system === name && entry.cost.usd === null)
        ? null
        : todayCosts.reduce((sum, entry) => sum + (entry.cost?.system === name ? (entry.cost.usd ?? 0) : 0), 0),
    ]),
  ) as Record<CostEvent["system"], number | null>;
  const formatTotal = (usd: number | null, name?: CostEvent["system"]) => (usd === null ? t("jobs.unavailable") : `$${usd.toFixed(2)}`);

  const showProject = !projectId;

  const activeCount = jobs.filter((job) => job.status === "queued" || job.status === "running").length;
  const runningCount = jobs.filter((job) => job.status === "running").length;

  const cancelAll = async () => {
    setConfirmCancelAll(false);
    setCanceling("all");
    try {
      // A project's jobs are canceled by its cancel_jobs op; the queue route cancels across every project.
      if (projectId) await callOp(projectId, "cancel_jobs", { all: true });
      else {
        const response = await fetch("/api/queue?all=1", { method: "DELETE" });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || t("jobs.cancelAllFailed"));
        }
      }
      await fetchLogs();
    } catch (error) {
      setDrawerError(error instanceof Error ? error.message : t("jobs.cancelAllFailed"));
    } finally {
      setCanceling(null);
    }
  };

  const clearHistory = async () => {
    setConfirmClear(false);
    try {
      const response = await fetch(`/api/queue?history=1${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ""}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || t("jobs.clearFailed"));
      }
      setPage(1);
      await fetchLogs();
    } catch (error) {
      setDrawerError(error instanceof Error ? error.message : t("jobs.clearFailed"));
    }
  };

  const cancelJob = async (job: JobEntry) => {
    setCanceling(job.id);
    try {
      const { results } = await callOp<{ results: Array<{ canceled: boolean; reason?: string }> }>(job.project_id, "cancel_jobs", {
        job_ids: [job.id],
      });
      if (!results[0]?.canceled) throw new Error(results[0]?.reason || t("jobs.alreadyFinished"));
      await fetchLogs();
    } catch (error) {
      setDrawerError(error instanceof Error ? error.message : t("jobs.cancelFailed"));
    } finally {
      setCanceling(null);
    }
  };

  return (
    <div className="fixed inset-0 bg-scrim/40 z-50 flex justify-end" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t("jobs.title")}
        className={`w-[720px] max-w-full h-full bg-surface-1 border-l border-hairline flex flex-col shadow-2xl overflow-hidden`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-3 border-b border-hairline flex flex-wrap items-center gap-x-5 gap-y-2 bg-surface-1/90 backdrop-blur-md flex-none">
          <div className="flex items-center gap-2.5">
            <div className="w-6 h-6 rounded-md bg-surface-2 border border-hairline flex items-center justify-center text-ink">
              <Icon.queue size={13} strokeWidth={ICON_STROKE} />
            </div>
            <span className="text-2xs text-ink">{t("jobs.title")}</span>
          </div>

          <div className="flex flex-wrap gap-1.5 text-2xs text-ink-dim" aria-label={t("jobs.systemFilter")}>
            {(["all", "local", "modal", "fal", "runninghub"] as const).map((value) => (
              <button
                key={value}
                onClick={() => {
                  setSystem(value);
                  setPage(1);
                  // One system's jobs may all be older than the newest loaded.
                  if (value !== "all") loadAll();
                }}
                aria-pressed={system === value}
                title={t("jobs.todaysCost")}
                className={`px-2 py-1 rounded-full ${system === value ? "bg-surface-2 text-ink" : "hover:text-ink"}`}
              >
                {value === "all" ? t("jobs.all") : SYSTEM_LABEL[value]} ·{" "}
                {value === "all" ? formatTotal(total) : formatTotal(totalsBySystem[value], value)}
              </button>
            ))}
          </div>

          <div className="ml-auto flex items-center gap-2">
            {notify.supported && (
              <button
                type="button"
                onClick={() => void notify.toggle()}
                disabled={notify.permission === "denied"}
                aria-pressed={notify.active}
                title={
                  notify.permission === "denied" ? t("notify.blocked") : notify.active ? t("notify.enabledTitle") : t("notify.enableTitle")
                }
                aria-label={t("notify.buttonAria")}
                className={`p-1.5 rounded-full border border-hairline transition-colors disabled:opacity-40 cursor-pointer ${
                  notify.active ? "bg-surface-2 text-ink" : "text-ink-dim hover:text-ink hover:bg-surface-2"
                }`}
              >
                {notify.active ? <Icon.bell size={13} strokeWidth={ICON_STROKE} /> : <Icon.bellOff size={13} strokeWidth={ICON_STROKE} />}
              </button>
            )}
            {activeCount > 0 && (
              <button
                onClick={() => setConfirmCancelAll(true)}
                disabled={canceling === "all"}
                className="px-2.5 py-1 rounded-full bg-surface-2 hover:bg-surface-2/70 text-2xs text-ink-dim hover:text-fail border border-hairline transition-colors disabled:opacity-40"
              >
                {canceling === "all" ? t("jobs.canceling") : t("jobs.cancelAllCount", { count: activeCount })}
              </button>
            )}
            {rows.some((row) => row.job?.status !== "queued" && row.job?.status !== "running") && (
              <button
                onClick={() => setConfirmClear(true)}
                className="px-2.5 py-1 rounded-full bg-surface-2 hover:bg-surface-2/70 text-2xs text-ink-dim hover:text-fail border border-hairline transition-colors"
                title={t("jobs.clearTitle")}
              >
                {t("jobs.clearHistory")}
              </button>
            )}
            <button
              onClick={fetchLogs}
              disabled={isRefreshing}
              className="px-2.5 py-1 rounded-full bg-surface-2 hover:bg-surface-2/70 text-2xs text-ink-dim hover:text-ink border border-hairline transition-colors flex items-center gap-1.5 disabled:opacity-40"
              title={t("jobs.refreshTitle")}
            >
              <Icon.refresh size={11} strokeWidth={ICON_STROKE} className={isRefreshing ? "animate-spin" : ""} />
              <span>{t("jobs.refresh")}</span>
            </button>

            <button
              onClick={onClose}
              aria-label={t("jobs.closeAria")}
              className="p-1 rounded-full text-ink-faint hover:text-ink transition-colors"
            >
              <Icon.close size={14} strokeWidth={ICON_STROKE} />
            </button>
          </div>
        </div>

        {drawerError && (
          <div role="alert" className="px-5 py-2 text-2xs text-fail">
            {drawerError}
          </div>
        )}

        <div className="flex-1 overflow-auto p-4 bg-bg text-xs leading-relaxed select-text">
          {rows.length === 0 ? (
            <div className="h-full flex items-center justify-center text-ink-faint text-2xs">{t("jobs.noneMatch")}</div>
          ) : (
            <div role="table" aria-label={t("jobs.title")} className="min-w-[480px] text-2xs tabular-nums">
              {/* The columns read themselves on screen; a screen reader is told their names. */}
              <div role="row" className="sr-only">
                {["", t("jobs.col.job"), t("jobs.col.status"), t("jobs.col.duration"), t("jobs.col.cost"), ""].map((name, index) => (
                  <span key={index} role="columnheader">
                    {name}
                  </span>
                ))}
              </div>
              {visibleRows.map((row) => {
                const { job, cost, costEntry } = row;
                const media = jobMedia(job, cost);
                const state = job?.status || cost?.status || "done";
                // A folded run starts with its oldest member, which is last.
                const oldest = row.folded ? row.folded[row.folded.length - 1] : row;
                const start = job?.started_at
                  ? clock(Date.parse(job.started_at))
                  : oldest.costEntry && oldest.cost
                    ? costTimes(oldest.costEntry, oldest.cost).start
                    : "—";
                const end = job?.finished_at
                  ? clock(Date.parse(job.finished_at))
                  : costEntry && cost
                    ? costTimes(costEntry, cost).end
                    : "—";
                const provider = cost?.system || (job && jobSystem(job));
                const canCancel = job?.status === "queued" || job?.status === "running";
                const rowProjectId = job?.project_id || cost?.project_id;
                const projectName = showProject && rowProjectId ? projectNames?.[rowProjectId] : undefined;
                const place = job && (onOpenPlace || placeThumb) ? jobPlace(job) : null;
                const where = place && place.kind !== "tab" && placeName ? placeName(place) : null;
                const kind = cost ? jobLabel(cost) : queueJobLabel(job?.type || "");
                const open = opened === row.id;
                const toggle = () => setOpened(open ? null : row.id);
                const facts: Array<[string, React.ReactNode]> = [
                  [t("jobs.col.start"), start],
                  [t("jobs.col.end"), end],
                  [t("jobs.col.system"), provider ? SYSTEM_LABEL[provider] : "—"],
                  [t("jobs.col.resolution"), media.resolution],
                  [t("jobs.col.length"), media.length],
                  [
                    t("jobs.col.request"),
                    cost?.request_id || job?.remote_id ? (
                      <CopyId label={t("jobs.requestId")} value={cost?.request_id || job?.remote_id || undefined} />
                    ) : (
                      "—"
                    ),
                  ],
                ];
                const note = row.folded
                  ? t("jobs.foldedTitle", { count: row.folded.length })
                  : row.costEntry && !row.cost?.job_id
                    ? row.cost?.for_job_id
                      ? t("jobs.forJob", { id: row.cost.for_job_id })
                      : null
                    : t("jobs.jobId", { id: row.id });
                return (
                  <div key={row.id} className="border-b border-hairline/60">
                    <div role="row" onClick={toggle} className={`${GRID} cursor-pointer rounded py-2 text-ink-dim hover:bg-surface-1/60`}>
                      <span role="cell">
                        <PlaceThumb
                          src={
                            showProject
                              ? rowProjectId
                                ? (projectThumb?.(rowProjectId) ?? null)
                                : null
                              : place
                                ? (placeThumb?.(place) ?? null)
                                : null
                          }
                          icon={
                            /image/.test(job?.type ?? cost?.kind ?? "")
                              ? "image"
                              : /audio/.test(job?.type ?? cost?.kind ?? "")
                                ? "audio"
                                : /boot|idle|modal/.test(job?.type ?? cost?.kind ?? "")
                                  ? "queue"
                                  : "video"
                          }
                        />
                      </span>
                      <span role="cell" className="min-w-0">
                        <span className="block truncate text-xs text-ink">
                          {projectName && rowProjectId ? (
                            <a
                              href={`/workspace/${encodeURIComponent(rowProjectId)}`}
                              title={projectName}
                              onClick={(event) => event.stopPropagation()}
                              className="hover:underline"
                            >
                              {projectName}
                            </a>
                          ) : where && place && onOpenPlace ? (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                onOpenPlace(place);
                                onClose();
                              }}
                              title={t("jobs.openPlace", { name: where })}
                              className="hover:underline underline-offset-2"
                            >
                              {where}
                            </button>
                          ) : (
                            kind
                          )}
                        </span>
                        {/* The row's own control, so its facts open from the keyboard too. */}
                        <button
                          type="button"
                          aria-expanded={open}
                          aria-label={t("jobs.details", { name: [projectName ?? where, kind].filter(Boolean).join(" · ") })}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggle();
                          }}
                          className="flex max-w-full items-center gap-1 text-ink-dim hover:text-ink"
                        >
                          <span className="truncate">
                            {projectName || where ? kind : provider ? SYSTEM_LABEL[provider] : ""}
                            {row.folded && ` ×${row.folded.length}`}
                          </span>
                          <Icon.chevronDown
                            size={11}
                            strokeWidth={ICON_STROKE}
                            className={`flex-none transition-transform ${open ? "rotate-180" : ""}`}
                          />
                        </button>
                      </span>
                      <span role="cell" className={state === "failed" ? "text-fail" : state === "running" ? "text-warn" : "text-ink-dim"}>
                        {state === "running"
                          ? `${Math.round(Math.max(0, Math.min(1, job?.progress ?? 0)) * 100)}%`
                          : t(STATUS_KEYS[state] ?? "jobs.status.done")}
                      </span>
                      <span role="cell">{jobDuration(job, cost).replace("—", "")}</span>
                      {/* This computer's work costs nothing, so it says nothing. */}
                      <span
                        role="cell"
                        className="text-ink"
                        title={
                          cost?.formula ||
                          (job && !cost && provider !== "local" && (state === "done" || state === "failed")
                            ? t("jobs.noCostRecorded")
                            : undefined)
                        }
                      >
                        {provider === "local" ? "" : cost ? costLabel(cost) : state === "done" || state === "failed" ? "—" : ""}
                      </span>
                      <span role="cell">
                        {canCancel && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              if (job) void cancelJob(job);
                            }}
                            disabled={canceling === row.id}
                            className="text-ink-dim hover:text-fail disabled:opacity-40"
                          >
                            {canceling === row.id ? "…" : t("jobs.cancel")}
                          </button>
                        )}
                      </span>
                    </div>
                    {open && (
                      <div className="space-y-2 pb-3 pl-[84px] pr-2">
                        {job?.error && (
                          <div className="space-y-1.5">
                            <p className="whitespace-pre-wrap break-words text-fail">{job.error}</p>
                            <div className="flex items-center gap-3 text-2xs text-ink-dim">
                              <ReportLink jobId={job.id} />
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
                        <dl className="grid grid-cols-3 gap-x-4 gap-y-2">
                          {facts.map(([label, value]) => (
                            <div key={label}>
                              <dt className="text-ink-faint">{label}</dt>
                              <dd className="text-ink-dim">{value}</dd>
                            </div>
                          ))}
                        </dl>
                        {note && <p className="select-text break-all font-mono text-ink-faint">{note}</p>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {rows.length > PAGE_SIZE && (
          <div className="px-5 py-2 border-t border-hairline flex items-center justify-between text-2xs text-ink-dim flex-none">
            <span>
              {t("jobs.range", {
                from: (currentPage - 1) * PAGE_SIZE + 1,
                to: Math.min(currentPage * PAGE_SIZE, rows.length),
                total: since ? `${rows.length}+` : rows.length,
              })}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPage(currentPage - 1)}
                disabled={currentPage === 1}
                className="px-2 py-1 rounded border border-hairline hover:text-ink disabled:opacity-40"
              >
                {t("jobs.previous")}
              </button>
              <span>{t("jobs.pageOf", { page: currentPage, pages: since ? `${pageCount}+` : pageCount })}</span>
              <button
                type="button"
                onClick={() => {
                  setPage(currentPage + 1);
                  if (currentPage + 1 >= pageCount) loadAll();
                }}
                disabled={currentPage === pageCount}
                className="px-2 py-1 rounded border border-hairline hover:text-ink disabled:opacity-40"
              >
                {t("jobs.next")}
              </button>
            </div>
          </div>
        )}
      </div>
      {confirmClear && (
        <Dialog
          label={t("jobs.clearConfirmTitle")}
          onClose={() => setConfirmClear(false)}
          closeOnScrim
          overlayClassName="fixed inset-0 bg-scrim backdrop-blur-md z-[60] flex items-center justify-center p-6 font-sans"
          className="bg-surface-1 border border-hairline rounded-block max-w-sm w-full p-6 shadow-2xl space-y-4"
        >
          <h3 className="text-base font-light text-ink">{t("jobs.clearConfirmTitle")}</h3>
          <p className="text-xs text-ink-dim font-sans leading-relaxed">
            {projectId ? t("jobs.clearConfirmBodyProject") : t("jobs.clearConfirmBody")}
          </p>
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-hairline text-xs">
            <button
              type="button"
              onClick={clearHistory}
              className="px-3.5 py-1.5 rounded-full bg-fail text-bg font-medium hover:bg-fail/90"
            >
              {t("jobs.clearHistory")}
            </button>
            <button
              type="button"
              autoFocus
              onClick={() => setConfirmClear(false)}
              className="px-3.5 py-1.5 rounded-full border border-hairline text-ink-dim hover:text-ink"
            >
              {t("jobs.keepHistory")}
            </button>
          </div>
        </Dialog>
      )}
      {confirmCancelAll && (
        <Dialog
          label={t(activeCount === 1 ? "jobs.cancelConfirmTitle_one" : "jobs.cancelConfirmTitle_other", { count: activeCount })}
          onClose={() => setConfirmCancelAll(false)}
          closeOnScrim
          overlayClassName="fixed inset-0 bg-scrim backdrop-blur-md z-[60] flex items-center justify-center p-6 font-sans"
          className="bg-surface-1 border border-hairline rounded-block max-w-sm w-full p-6 shadow-2xl space-y-4"
        >
          <h3 className="text-base font-light text-ink">
            {t(activeCount === 1 ? "jobs.cancelConfirmTitle_one" : "jobs.cancelConfirmTitle_other", { count: activeCount })}
          </h3>
          <p className="text-xs text-ink-dim font-sans leading-relaxed">
            {t("jobs.cancelConfirmBody")}
            {runningCount > 0 && (
              <span className="block mt-2 text-warn">
                {t(runningCount === 1 ? "jobs.runningStops_one" : "jobs.runningStops_other", { count: runningCount })}
              </span>
            )}
          </p>
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-hairline text-xs">
            <button type="button" onClick={cancelAll} className="px-3.5 py-1.5 rounded-full bg-fail text-bg font-medium hover:bg-fail/90">
              {t("jobs.cancelAll")}
            </button>
            <button
              type="button"
              autoFocus
              onClick={() => setConfirmCancelAll(false)}
              className="px-3.5 py-1.5 rounded-full border border-hairline text-ink-dim hover:text-ink"
            >
              {t("jobs.keepJobs")}
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
