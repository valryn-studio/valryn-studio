"use client";

import React, { useCallback, useMemo, useState } from "react";
import { Dialog } from "./Dialog";
import { Icon, ICON_STROKE } from "./icons";
import { useT } from "@/src/i18n";

/**
 * Bulk mode, in one place, for every library that has one.
 *
 * Images and Videos each grew their own copy: the same four pieces of state,
 * the same select-all arithmetic, the same toggle pill, the same footer bar and
 * the same confirmation dialog, differing only in the noun and in whether the
 * button trashed or deleted. Two copies of one interaction is how the two
 * libraries came to describe the same gesture with different retention words —
 * and the copy is the part a reader has to compare by hand to notice.
 *
 * What stays per-library is what genuinely differs: what the destructive action
 * *does*, and what it is honestly called.
 */

export interface BulkSelection {
  active: boolean;
  selectedIds: Set<string>;
  isSelected: (id: string) => boolean;
  toggle: (id: string) => void;
  clear: () => void;
  /** Leave bulk mode and drop the selection with it. */
  exit: () => void;
  toggleActive: () => void;
  selectAll: (ids: string[]) => void;
  /** Drop ids that are no longer on screen, after a delete or a reload. */
  forget: (ids: string[]) => void;
}

export function useBulkSelection(): BulkSelection {
  const [active, setActive] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const clear = useCallback(() => setSelectedIds(new Set()), []);

  const exit = useCallback(() => {
    setActive(false);
    setSelectedIds(new Set());
  }, []);

  const toggleActive = useCallback(() => {
    setActive((prev) => {
      if (prev) setSelectedIds(new Set());
      return !prev;
    });
  }, []);

  const toggle = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectAll = useCallback((ids: string[]) => {
    setSelectedIds((prev) => (ids.every((id) => prev.has(id)) ? new Set() : new Set(ids)));
  }, []);

  const forget = useCallback((ids: string[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      return next;
    });
  }, []);

  const isSelected = useCallback((id: string) => selectedIds.has(id), [selectedIds]);

  return useMemo(
    () => ({ active, selectedIds, isSelected, toggle, clear, exit, toggleActive, selectAll, forget }),
    [active, selectedIds, isSelected, toggle, clear, exit, toggleActive, selectAll, forget]
  );
}

/** The Bulk Mode pill and its Select All companion, for the filter tab row. */
export function BulkModeToggle({
  selection,
  visibleIds,
}: {
  selection: BulkSelection;
  visibleIds: string[];
}) {
  const t = useT();
  const allVisibleSelected =
    visibleIds.length > 0 && visibleIds.every((id) => selection.selectedIds.has(id));

  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={selection.toggleActive}
        aria-pressed={selection.active}
        className={`whitespace-nowrap px-3.5 py-1.5 rounded-full text-xs transition-all flex items-center gap-1.5 cursor-pointer ${
          selection.active
            ? "bg-accent text-bg font-medium shadow-sm"
            : "bg-surface-2 hover:bg-surface-2/70 text-ink-dim hover:text-ink border border-hairline"
        }`}
      >
        <Icon.check size={13} strokeWidth={ICON_STROKE} />
        <span>{t("bulk.mode")}</span>
      </button>

      {selection.active && (
        <button
          type="button"
          onClick={() => selection.selectAll(visibleIds)}
          className="px-3.5 py-1.5 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink-dim hover:text-ink border border-hairline transition-all cursor-pointer"
        >
          {allVisibleSelected ? t("bulk.deselectAll") : t("bulk.selectAll")}
        </button>
      )}
    </div>
  );
}

/** The footer that counts the selection and offers the destructive action. */
export function BulkActionBar({
  selection,
  visibleCount,
  noun,
  pluralNoun,
  actionLabel,
  busy,
  onAct,
  secondaryAction,
}: {
  selection: BulkSelection;
  visibleCount: number;
  noun: string;
  pluralNoun: string;
  actionLabel: string;
  busy: boolean;
  onAct: () => void;
  secondaryAction?: {
    label: string;
    icon?: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
    busy?: boolean;
    tone?: "default" | "danger";
    onClick: () => void;
  };
}) {
  const t = useT();
  const count = selection.selectedIds.size;

  return (
    <div className="mt-12 pt-6 border-t border-hairline flex items-center justify-between gap-4 flex-wrap">
      <div className="text-xs text-ink-dim">
        {t("bulk.selectedCount", { count, total: visibleCount, noun: visibleCount === 1 ? noun : pluralNoun })}
      </div>
      <div className="flex items-center gap-3">
        {count > 0 && (
          <button
            type="button"
            onClick={selection.clear}
            className="px-4 py-2 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink-dim hover:text-ink border border-hairline transition-all cursor-pointer"
          >
            {t("bulk.clearSelection")}
          </button>
        )}
        {secondaryAction && (
          <button
            type="button"
            onClick={secondaryAction.onClick}
            disabled={count === 0 || secondaryAction.busy || busy}
            className={`px-5 py-2 rounded-full text-xs font-medium transition-all shadow-md flex items-center gap-2 ${
              count > 0
                ? secondaryAction.tone === "danger"
                  ? "bg-fail hover:bg-fail/90 text-bg cursor-pointer"
                  : "bg-surface-2 hover:bg-surface-2/70 text-ink border border-hairline cursor-pointer"
                : "bg-surface-2 text-ink-faint border border-hairline cursor-not-allowed opacity-50"
            }`}
          >
            {secondaryAction.icon && React.createElement(secondaryAction.icon, { size: 14, strokeWidth: ICON_STROKE })}
            <span>
              {secondaryAction.label} ({count})
            </span>
          </button>
        )}
        <button
          type="button"
          onClick={onAct}
          disabled={count === 0 || busy || secondaryAction?.busy}
          className={`px-5 py-2 rounded-full text-xs font-medium transition-all shadow-md flex items-center gap-2 ${
            count > 0
              ? "bg-fail hover:bg-fail/90 text-bg cursor-pointer"
              : "bg-surface-2 text-ink-faint border border-hairline cursor-not-allowed opacity-50"
          }`}
        >
          <Icon.delete size={14} strokeWidth={ICON_STROKE} />
          <span>
            {actionLabel} ({count})
          </span>
        </button>
      </div>
    </div>
  );
}

/** The confirmation, which is where the two libraries say what they really do. */
export function BulkConfirmModal({
  title,
  body,
  confirmLabel,
  busyLabel,
  busy,
  count,
  onCancel,
  onConfirm,
}: {
  title: string;
  body: React.ReactNode;
  confirmLabel: string;
  busyLabel: string;
  busy: boolean;
  count: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  // A destructive confirmation: a Dialog (named, focus kept inside, Escape cancels), opening on Cancel.
  return (
    <Dialog label={title} onClose={onCancel} className="w-full max-w-sm bg-surface-1 border border-fail/30 rounded-block p-6 shadow-2xl space-y-4 font-sans">
      <h3 className="text-base font-light text-fail">{title}</h3>
      <p className="text-xs text-ink font-light leading-relaxed">{body}</p>
      <div className="flex items-center gap-2 pt-2">
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className="flex-1 py-2 rounded-full bg-fail hover:bg-fail/90 text-bg text-xs font-medium transition-colors shadow"
        >
          {busy ? busyLabel : t("bulk.confirmCount", { label: confirmLabel, count })}
        </button>
        <button
          type="button"
          autoFocus
          onClick={onCancel}
          className="flex-1 py-2 rounded-full bg-surface-2 hover:bg-surface-2/70 text-xs text-ink-dim hover:text-ink transition-colors"
        >
          {t("common.cancel")}
        </button>
      </div>
    </Dialog>
  );
}

/**
 * One item's Delete, confirmed first like the bulk one (DESIGN.md: delete
 * stays a click with its confirmation). `ask(action)` opens the dialog;
 * render `modal` once in the view.
 */
export function useConfirmDelete() {
  const t = useT();
  const [pending, setPending] = useState<null | (() => unknown)>(null);
  const [busy, setBusy] = useState(false);
  const ask = useCallback((action: () => unknown) => setPending(() => action), []);
  const modal = pending ? (
    <BulkConfirmModal
      title={t("library.confirmDeleteTitle")}
      body={t("library.confirmDeleteBody")}
      confirmLabel={t("library.delete")}
      busyLabel={t("common.deleting")}
      busy={busy}
      count={1}
      onCancel={() => setPending(null)}
      onConfirm={async () => {
        setBusy(true);
        try { await pending(); } finally { setBusy(false); setPending(null); }
      }}
    />
  ) : null;
  return { ask, modal };
}
