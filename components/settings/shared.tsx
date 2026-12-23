"use client";

import React from "react";
import { t } from "@/src/i18n";

/*
  Shared primitives for the Settings panels. They are a label, a field and one
  action; repeating the class strings invites them to drift apart, and drifted
  spacing is what makes a minimal UI stop looking deliberate.
*/
export const INPUT_CLASS =
  "w-full px-4 py-2.5 rounded-full bg-surface-2 border border-hairline text-xs text-ink focus:outline-none focus:border-ink-faint transition-colors";
export const TECHNICAL_INPUT_CLASS = `${INPUT_CLASS} font-mono`;
export const BUTTON_CLASS =
  "px-4 py-1.5 rounded-full bg-surface-2 border border-hairline hover:border-ink-faint text-xs text-ink-dim hover:text-ink transition-all disabled:opacity-40";
export const PRIMARY_CLASS =
  "px-4 py-1.5 rounded-full bg-accent text-bg text-xs font-medium hover:bg-accent/90 transition-all disabled:opacity-40";
export const PANEL_CLASS = "space-y-3 p-4 rounded-block bg-surface-2/40 border border-hairline";
export const NUMBER_INPUT_CLASS =
  "w-20 px-3 py-1 rounded-full bg-surface-2 border border-hairline text-xs text-ink font-mono text-right focus:outline-none focus:border-ink-faint";

export function formatAge(date: Date): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 10) return t("age.justNow");
  if (seconds < 60) return t("age.seconds", { n: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("age.minutes", { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("age.hours", { n: hours });
  return t("age.days", { n: Math.floor(hours / 24) });
}

/** When a connection was last checked. SQLite's own times are UTC without saying so. */
export function checkedAt(value: string): Date {
  return new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(" ", "T")}Z` : value);
}

/** A passed check this old says nothing about now: its status is shown grey, never green. */
const STALE_CHECK_MS = 24 * 60 * 60 * 1000;

export function isStaleCheck(value: string | null | undefined): boolean {
  return !value || Date.now() - checkedAt(value).getTime() > STALE_CHECK_MS;
}

export function redactError(err: string): string {
  return err.replace(/[a-zA-Z0-9_-]{20,}/g, (m) => m.slice(0, 4) + "…" + m.slice(-4));
}

/** A failure's full text, folded under one line. */
export function ErrorDetails({ error }: { error: string }) {
  return (
    <details className="text-2xs text-fail/90 mt-1 cursor-pointer">
      <summary className="hover:text-fail">{t("settings.errorDetails")}</summary>
      <div className="mt-1 p-2 rounded bg-fail-soft border border-fail/20 whitespace-pre-wrap break-all">{error}</div>
    </details>
  );
}
