"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Chips } from "../ui/Chips";
import { Dialog } from "../ui/Dialog";
import { Icon, ICON_STROKE } from "../ui/icons";
import { PlaceThumb } from "../ui/PlaceThumb";
import { callOp } from "../ui/ops";
import { subscribeQueueEvents } from "../ui/queue-state";
import { useLanguage, useT, type MessageKey, uiLocale } from "@/src/i18n";
import type { AgentCall, CallSubject } from "@/src/server/logs";
import {
  ACTIVITY_FILTERS,
  activityOp,
  matchesFilter,
  rowPlace,
  subjectPlace,
  type ActivityFilter,
  type ActivityOpName,
} from "./activity-ops";
import type { Place } from "./places";

export interface ActivityRow extends AgentCall {
  /** How many calls in a row this one stands for: the same op on the same subject with the same outcome, on one day. */
  count: number;
  /** The earliest of them. */
  first_at: string;
}

const day = (iso: string) => new Date(iso).toDateString();

/** Newest first, with a run of the same call collapsed into one row and counted. */
export function collapseCalls(calls: AgentCall[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  let lastSubject: string | undefined;
  for (const call of calls) {
    const last = rows[rows.length - 1];
    const subject = JSON.stringify(call.subject);
    if (
      last &&
      last.op === call.op &&
      lastSubject === subject &&
      last.ok === call.ok &&
      last.code === call.code &&
      !last.check === !call.check &&
      day(last.at) === day(call.at)
    ) {
      last.count += 1;
      last.first_at = call.at;
    } else {
      rows.push({ ...call, count: 1, first_at: call.at });
    }
    lastSubject = subject;
  }
  return rows;
}

export interface ActivityGroupRows {
  place: Place | null;
  rows: ActivityRow[];
}

/**
 * The calls of each day by what they were about, newest first: a shot worked
 * on all morning is one group, however the calls on it were interleaved.
 * Calls about no one place stay together too.
 */
export function groupsByDay(calls: AgentCall[], placeOf: (call: AgentCall) => Place | null): ActivityGroupRows[][] {
  const days: Array<{ name: string; groups: Map<string, { place: Place | null; calls: AgentCall[] }> }> = [];
  for (const call of calls) {
    let current = days[days.length - 1];
    if (!current || current.name !== day(call.at)) days.push((current = { name: day(call.at), groups: new Map() }));
    const place = placeOf(call);
    const key = JSON.stringify(place);
    const group = current.groups.get(key);
    if (group) group.calls.push(call);
    else current.groups.set(key, { place, calls: [call] });
  }
  return days.map((entry) => [...entry.groups.values()].map((group) => ({ place: group.place, rows: collapseCalls(group.calls) })));
}

function clock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
}

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

function dayName(iso: string, language: string, t: Translate): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return "—";
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (when.toDateString() === now.toDateString()) return t("activity.today");
  if (when.toDateString() === yesterday.toDateString()) return t("activity.yesterday");
  return when.toLocaleDateString(language === "zh" ? "zh-CN" : "en-US", {
    month: "long",
    day: "numeric",
    ...(when.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

const basename = (path: string) => path.split("/").pop() || path;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * A call's subject in words: the shot, scene or reference it names, its file's
 * name after whatever holds it, or how many of what. A bare id says nothing,
 * so it is left to the tooltip. `full` is what the pointer shows over it.
 */
export function subjectText(
  subject: CallSubject | undefined,
  nameOf: (place: Place) => string | null,
  t: Translate,
): { text: string; full?: string } | null {
  if (!subject) return null;
  const { kind, id, path, owner, count, name } = subject;
  const named = id && (kind === "shot" || kind === "scene" || kind === "asset") ? nameOf({ kind, id }) : null;
  if (named) return { text: named, full: path };
  if (path) {
    const held = owner ? nameOf(owner) : null;
    return { text: held ? `${held} · ${basename(path)}` : basename(path), full: path };
  }
  if (count && kind !== "unknown") return { text: t(`activity.count.${kind}_${count === 1 ? "one" : "other"}`, { count }) };
  return name && !UUID.test(name) ? { text: basename(name), full: name } : null;
}

/** How long changes are gathered before the feed is read again. */
const REFRESH_MS = 800;
/** Every call a project keeps, so a filter never shows only the newest part of what it matches. */
const READ_LIMIT = 500;

/**
 * What the film agent changed in this project, newest first, read from
 * `list_activity`: each day, then each shot, scene or reference worked on,
 * under its picture. A row names what the call does, says when it was refused,
 * and opens its place when it has one. Checks, which change nothing, wait
 * behind their own filter.
 */
export function ActivityPanel({
  projectId,
  nameOf,
  thumbOf,
  onGo,
  onClose,
}: {
  projectId: string;
  /** A shot, scene or reference by name, or null when it is no longer here. */
  nameOf: (place: Place) => string | null;
  thumbOf?: (place: Place) => string | null;
  onGo: (place: Place) => void;
  onClose: () => void;
}) {
  const t = useT();
  const language = useLanguage();
  const [calls, setCalls] = useState<AgentCall[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ActivityFilter>("changes");

  const load = useCallback(async () => {
    try {
      const result = await callOp<{ calls: AgentCall[] }>(projectId, "list_activity", { limit: READ_LIMIT });
      setCalls(result.calls);
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("activity.loadFailed"));
    }
  }, [projectId, t]);

  useEffect(() => {
    load();
    let pending: ReturnType<typeof setTimeout> | null = null;
    const stop = subscribeQueueEvents((event) => {
      if (event.projectId && event.projectId !== projectId) return;
      if (event.status !== "synced" && event.status !== "queued") return;
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        load();
      }, REFRESH_MS);
    });
    return () => {
      if (pending) clearTimeout(pending);
      stop();
    };
  }, [load, projectId]);

  const days = groupsByDay(
    (calls ?? []).filter((call) => matchesFilter(call, filter)),
    (call) => subjectPlace(call.subject, (place) => nameOf(place) !== null),
  );
  // A raw user agent (curl, PowerShell) names the tool, not the agent; only a caller that named itself heads the feed.
  const client = calls?.find((call) => call.named)?.client;

  return (
    <Dialog
      label={t("activity.title")}
      onClose={onClose}
      closeOnScrim
      overlayClassName="fixed inset-0 bg-scrim/40 z-50 flex justify-end"
      className="w-[440px] max-w-full h-full bg-surface-1 border-l border-hairline flex flex-col shadow-2xl"
    >
      <div className="px-5 py-3 border-b border-hairline flex items-center gap-2.5 flex-none">
        <Icon.activity size={14} strokeWidth={ICON_STROKE} className="text-ink flex-none" />
        <span className="text-xs text-ink whitespace-nowrap">{t("activity.title")}</span>
        {client && (
          <span className="text-2xs text-ink-dim truncate" title={client}>
            {client}
          </span>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label={t("activity.close")}
          className="ml-auto p-1 rounded-full text-ink-dim hover:text-ink"
        >
          <Icon.close size={14} strokeWidth={ICON_STROKE} />
        </button>
      </div>
      <div className="px-5 pt-3 pb-1 flex-none">
        <Chips
          label={t("activity.filter")}
          value={filter}
          onChange={setFilter}
          options={ACTIVITY_FILTERS.map((value) => ({ value, label: t(`activity.filter.${value}`) }))}
        />
      </div>
      {error && (
        <p role="alert" className="px-5 pt-2 text-2xs text-fail">
          {error}
        </p>
      )}
      <div className="flex-1 overflow-y-auto px-3 pb-4 select-text">
        {calls && days.length === 0 && (
          <p className="px-2 py-8 text-center text-2xs text-ink-dim">{t(calls.length ? "activity.noneFiltered" : "activity.none")}</p>
        )}
        {days.map((groups) => {
          const when = groups[0].rows[0].at;
          return (
            <section key={day(when)}>
              <h3 className="px-2 pt-4 pb-1.5 text-2xs text-ink-dim">{dayName(when, language, t)}</h3>
              <ol aria-label={dayName(when, language, t)} className="space-y-3">
                {groups.map(({ place, rows }) => (
                  <li key={place ? `${place.kind}:${"id" in place ? place.id : place.tab}` : "none"}>
                    {place && (
                      <button
                        type="button"
                        onClick={() => {
                          onGo(place);
                          onClose();
                        }}
                        className="flex w-full items-center gap-2.5 rounded px-2 py-1 text-left hover:bg-surface-2/50"
                      >
                        <PlaceThumb
                          src={thumbOf?.(place) ?? null}
                          icon={place.kind === "shot" ? "shots" : place.kind === "scene" ? "scenes" : "assets"}
                        />
                        <span className="min-w-0 truncate text-xs font-medium text-ink">{nameOf(place)}</span>
                      </button>
                    )}
                    <ol className={place ? "pl-[4.625rem]" : ""}>
                      {rows.map((row, index) => (
                        <ActivityItem
                          key={`${row.at}-${index}`}
                          row={row}
                          nameOf={nameOf}
                          grouped={place !== null}
                          showTime={index === 0 || clock(rows[index - 1].at) !== clock(row.at)}
                          onGo={(target) => {
                            onGo(target);
                            onClose();
                          }}
                        />
                      ))}
                    </ol>
                  </li>
                ))}
              </ol>
            </section>
          );
        })}
      </div>
    </Dialog>
  );
}

function ActivityItem({
  row,
  grouped,
  showTime,
  nameOf,
  onGo,
}: {
  row: ActivityRow;
  /** Under its place's own heading, so only a file is left to name. */
  grouped: boolean;
  /** A minute several rows share is written on the first of them only. */
  showTime: boolean;
  nameOf: (place: Place) => string | null;
  onGo: (place: Place) => void;
}) {
  const t = useT();
  const known = activityOp(row.op);
  const RowIcon = Icon[known?.icon ?? "activity"];
  const subject = !grouped
    ? subjectText(row.subject, nameOf, t)
    : row.subject?.kind === "file" && row.subject.path
      ? { text: basename(row.subject.path), full: row.subject.path }
      : null;
  const place = rowPlace(row, (candidate) => nameOf(candidate) !== null);
  const bareId = !subject && row.subject?.kind === "unknown" ? row.subject.name : undefined;
  const body = (
    <>
      <RowIcon size={14} strokeWidth={ICON_STROKE} className="mt-px flex-none text-ink-dim" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span
            className={`truncate text-xs text-ink ${known ? "" : "font-mono"}`}
            title={[row.op, bareId, row.client].filter(Boolean).join("\n")}
          >
            {known ? t(`activity.op.${row.op as ActivityOpName}`) : row.op}
          </span>
          {row.count > 1 && (
            <span
              className="flex-none rounded-full bg-surface-2 px-1.5 text-2xs tabular-nums text-ink-dim"
              title={t("activity.repeated", { count: row.count, from: clock(row.first_at), to: clock(row.at) })}
            >
              ×{row.count}
            </span>
          )}
          {row.check && (
            <span className="flex-none rounded-full border border-hairline px-1.5 text-2xs text-ink-dim">{t("activity.dryRun")}</span>
          )}
        </span>
        {subject && (
          <span className="block truncate text-2xs leading-4 text-ink-dim" title={subject.full}>
            {subject.text}
          </span>
        )}
        {!row.ok && (
          <span className="block text-2xs leading-4 text-warn">
            {!row.code || row.code === "refused" ? t("activity.refusedBare") : t("activity.refused", { code: row.code })}
          </span>
        )}
      </span>
      {place && (
        <Icon.arrowRight
          size={12}
          strokeWidth={ICON_STROKE}
          className="mt-0.5 flex-none text-ink-dim opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
          aria-hidden
        />
      )}
      <time
        dateTime={row.at}
        title={new Date(row.at).toLocaleString(uiLocale())}
        className="w-9 flex-none text-right text-2xs leading-4 tabular-nums text-ink-dim"
      >
        {showTime ? clock(row.at) : ""}
      </time>
    </>
  );
  const className = "group flex w-full items-start gap-2.5 rounded px-2 py-1.5 text-left hover:bg-surface-2/50";
  return (
    <li>
      {place ? (
        <button type="button" onClick={() => onGo(place)} className={`${className} cursor-pointer`}>
          {body}
        </button>
      ) : (
        <div className={className}>{body}</div>
      )}
    </li>
  );
}
