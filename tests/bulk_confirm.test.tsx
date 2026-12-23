// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BulkConfirmModal } from "../components/ui/bulkSelection";

afterEach(() => cleanup());

/*
  The bulk delete in Images, Videos and Audio is the most destructive click in
  the app. Like every modal it is a Dialog, and as a destructive confirmation it
  opens on Cancel, so a stray Enter cancels rather than deletes.
*/
it("is a named dialog that opens on Cancel and cancels on Escape", () => {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  render(
    <BulkConfirmModal
      title="Delete 3 videos?"
      body="They go to the Trash."
      confirmLabel="Delete"
      busyLabel="Deleting…"
      busy={false}
      count={3}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />,
  );

  const dialog = screen.getByRole("dialog", { name: "Delete 3 videos?" });
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  expect(document.activeElement?.textContent).toBe("Cancel");

  fireEvent.keyDown(document, { key: "Escape" });
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onConfirm).not.toHaveBeenCalled();
});
