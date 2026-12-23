"use client";

import React, { type ReactNode } from "react";
import { useDialogFocus } from "./useDialogFocus";

/**
 * A modal over the page: the scrim, and what every dialog owes a keyboard user
 * — the dialog role and name, focus kept inside while it is open and returned
 * to its opener after, and Escape to close. The panel's look is the caller's.
 */
export function Dialog({
  label,
  onClose,
  className,
  overlayClassName = "fixed inset-0 bg-scrim backdrop-blur-sm z-[60] flex items-center justify-center p-4",
  closeOnScrim = false,
  children,
}: {
  label: string;
  onClose: () => void;
  className?: string;
  overlayClassName?: string;
  /** Clicking outside the panel closes it, where losing the panel's input costs nothing. */
  closeOnScrim?: boolean;
  children: ReactNode;
}) {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
  return (
    <div
      className={overlayClassName}
      // A click on this scrim belongs to this dialog alone, never to a drawer it opened over.
      onClick={(event) => {
        event.stopPropagation();
        if (closeOnScrim) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className={className}
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
