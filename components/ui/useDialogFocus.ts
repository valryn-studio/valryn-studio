"use client";

import { useEffect, useRef } from "react";
import { fromOpenList } from "./fromOpenList";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** Open dialogs, newest last: only the topmost answers Escape and Tab, so a nested dialog closes alone. */
const openDialogs: object[] = [];

/** Trap keyboard focus inside a mounted dialog and restore its opener on exit. */
export function useDialogFocus<T extends HTMLElement>(onClose: () => void, active = true) {
  const dialogRef = useRef<T | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  /*
    The opener, read while rendering the first active render: by the time the
    effect runs, an `autoFocus` field inside has already taken focus. A dialog
    that stays mounted and is opened again reads it again then.
  */
  const openerRef = useRef<HTMLElement | null>(null);
  const wasActive = useRef(false);
  if (active && !wasActive.current) {
    openerRef.current = typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasActive.current = active;

  useEffect(() => {
    if (!active) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = openerRef.current && !dialog.contains(openerRef.current) ? openerRef.current : null;
    const focusable = () => Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => element.offsetParent !== null);
    // A field that asked for focus keeps it; otherwise the first control takes it.
    if (!dialog.contains(document.activeElement)) (focusable()[0] || dialog).focus();

    const token = {};
    openDialogs.push(token);
    const onKeyDown = (event: KeyboardEvent) => {
      if (openDialogs[openDialogs.length - 1] !== token || fromOpenList(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusable();
      if (!items.length) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const at = document.activeElement;
      // Focus on the dialog itself, or somehow outside it, re-enters at the end Tab is heading for.
      if (!at || at === dialog || !dialog.contains(at)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && at === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && at === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      openDialogs.splice(openDialogs.indexOf(token), 1);
      opener?.focus();
    };
  }, [active]);

  return dialogRef;
}
