"use client";

import React, { useState } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "./Dialog";
import { HeaderAction } from "./HeaderAction";
import { Icon, ICON_STROKE } from "./icons";
import { useT } from "@/src/i18n";

/**
 * A page's written details: an icon beside its title that opens them in a
 * drawer over the page, so its pictures never move. The fields save themselves
 * (`useAutosaveForm`), so the only word beside the title is one that needs
 * saying. The form outlives the drawer: a refused draft is still there when it
 * is opened again, and until then the icon is red.
 */
export function DetailsPanel({
  form,
  children,
  after,
}: {
  form: { saving: boolean; dirty: boolean; error: string | null; commit: () => Promise<void> };
  children: React.ReactNode;
  /** Read-only facts under the fields. */
  after?: React.ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  // Closing removes the field being typed in before it can be left, so it is saved here.
  const close = () => {
    void form.commit();
    setOpen(false);
  };
  return (
    <>
      <HeaderAction
        iconOnly
        icon={Icon.info}
        label={t("details.title")}
        title={form.error ?? undefined}
        failed={!!form.error}
        onClick={() => setOpen(true)}
      />
      {open &&
        createPortal(
          <Dialog
            label={t("details.title")}
            onClose={close}
            closeOnScrim
            overlayClassName="fixed inset-0 z-50 flex justify-end bg-scrim/40"
            className="flex h-full w-[420px] max-w-full flex-col gap-5 overflow-y-auto border-l border-hairline bg-surface-1 p-6 shadow-2xl outline-none"
          >
            <div className="flex flex-none items-center gap-3 border-b border-hairline pb-3">
              <h3 className="text-base font-light text-ink">{t("details.title")}</h3>
              <span role="status" className="flex-1 text-2xs text-ink-faint">
                {form.saving ? t("common.saving") : form.dirty && !form.error ? t("details.unsaved") : ""}
              </span>
              <button
                type="button"
                onClick={close}
                aria-label={t("common.close")}
                className="rounded-full p-1 text-ink-faint transition-colors hover:text-ink"
              >
                <Icon.close size={14} strokeWidth={ICON_STROKE} />
              </button>
            </div>
            {form.error && (
              <p role="alert" className="text-xs text-fail">
                {form.error}
              </p>
            )}
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void form.commit();
              }}
              onBlur={() => void form.commit()}
            >
              {children}
            </form>
            {after}
          </Dialog>,
          document.body,
        )}
    </>
  );
}

/** One labelled field of the details; `group` for a control made of several buttons. */
export function DetailsField({ label, group = false, children }: { label: string; group?: boolean; children: React.ReactNode }) {
  const Tag = group ? "div" : "label";
  return (
    <Tag className="block min-w-0">
      <span className="mb-1.5 block text-2xs uppercase tracking-wider text-ink-dim">{label}</span>
      {children}
    </Tag>
  );
}

export const DETAILS_INPUT =
  "w-full rounded-block border border-hairline bg-surface-2 px-3 py-2 text-xs leading-relaxed text-ink outline-none focus:border-ink-faint";
