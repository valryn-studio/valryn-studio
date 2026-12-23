"use client";

import React, { useCallback, useEffect, useState } from "react";
import { callOp } from "../ui/ops";
import { useT, uiLocale } from "@/src/i18n";

/** What get_budget answers for one project. */
interface Budget {
  budget_usd: number | null;
  known_spent_usd: number;
  known_committed_usd: number;
  unknown_jobs: number;
  started_at: string | null;
}

const money = (usd: number) => `$${usd.toFixed(2)}`;

/**
 * The open project's spending cap: what it allows, what its work spent since
 * the budget started and what its queued work is estimated at. Reset counts
 * from now; Remove lifts the cap. Other projects have budgets of their own.
 */
export function ProjectBudget({ projectId, onError }: { projectId: string; onError: (message: string | null) => void }) {
  const t = useT();
  const [budget, setBudget] = useState<Budget | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const show = useCallback((next: Budget) => {
    setBudget(next);
    setDraft(next.budget_usd === null ? "" : String(next.budget_usd));
  }, []);

  useEffect(() => {
    callOp<Budget>(projectId, "get_budget").then(show, (err) => onError(err.message));
  }, [projectId, show, onError]);

  const apply = async (input: { max_usd: number | null; restart?: boolean }) => {
    setBusy(true);
    onError(null);
    try {
      show(await callOp<Budget>(projectId, "set_budget", input));
    } catch (err: any) {
      onError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const cap = Number(draft);
  const valid = draft.trim() !== "" && Number.isFinite(cap) && cap >= 0;
  const changed = valid && cap !== budget?.budget_usd;

  return (
    <div className="space-y-3 p-4 rounded-block bg-surface-2/40 border border-hairline">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-ink">{t("budget.title")}</span>
        {budget && (
          <span className="text-2xs text-ink-faint">
            {budget.budget_usd === null
              ? t("budget.none")
              : t("budget.since", { date: new Date(budget.started_at!).toLocaleDateString(uiLocale()) })}
          </span>
        )}
      </div>

      {budget && budget.budget_usd !== null && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-2xs">
          <dt className="text-ink-faint">{t("budget.spent")}</dt>
          <dd className="text-ink font-mono text-right">
            {money(budget.known_spent_usd)} / {money(budget.budget_usd)}
          </dd>
          <dt className="text-ink-faint">{t("budget.queued")}</dt>
          <dd className="text-ink font-mono text-right">{money(budget.known_committed_usd)}</dd>
          {budget.unknown_jobs > 0 && (
            <>
              <dt className="text-ink-faint">{t("budget.unknown")}</dt>
              <dd className="text-ink font-mono text-right">{budget.unknown_jobs}</dd>
            </>
          )}
        </dl>
      )}

      <div className="flex items-center gap-2">
        <label className="flex-1 flex items-center gap-2 text-2xs text-ink-dim">
          {t("budget.cap")}
          {/* Plain text, not type="number": no spinner arrows, and the wheel cannot change a money value. */}
          <span className="flex-1 min-w-0 flex items-center gap-1 px-3 py-1.5 rounded-full bg-surface-2 border border-hairline focus-within:border-ink-faint">
            {draft !== "" && (
              <span aria-hidden className="text-xs text-ink-faint font-mono">
                $
              </span>
            )}
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={draft}
              placeholder={t("budget.noCap")}
              onChange={(event) => setDraft(event.target.value.replace(/[^0-9.]/g, ""))}
              onKeyDown={(event) => {
                if (event.key === "Enter" && changed && !busy) void apply({ max_usd: cap });
              }}
              className="flex-1 min-w-0 bg-transparent text-xs text-ink font-mono focus:outline-none"
            />
          </span>
        </label>
        <button
          type="button"
          disabled={busy || !changed}
          onClick={() => void apply({ max_usd: cap })}
          className="px-3 py-1.5 rounded-full bg-accent text-bg text-2xs font-medium disabled:opacity-40 transition-opacity"
        >
          {budget?.budget_usd === null ? t("budget.set") : t("budget.save")}
        </button>
      </div>

      {budget && budget.budget_usd !== null && (
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void apply({ max_usd: budget.budget_usd, restart: true })}
            className="px-3 py-1.5 rounded-full border border-hairline text-2xs text-ink-dim hover:text-ink disabled:opacity-40 transition-colors"
          >
            {t("budget.reset")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void apply({ max_usd: null })}
            className="px-3 py-1.5 rounded-full border border-hairline text-2xs text-ink-dim hover:text-ink disabled:opacity-40 transition-colors"
          >
            {t("budget.remove")}
          </button>
        </div>
      )}
    </div>
  );
}
