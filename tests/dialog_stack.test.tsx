// @vitest-environment happy-dom
import React, { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Dialog } from "../components/ui/Dialog";
import { useDialogFocus } from "../components/ui/useDialogFocus";
afterEach(cleanup);

/** A drawer like the Logs drawer: its own focus trap and a backdrop that closes it, with a confirm dialog opened inside. */
function Drawer({ onClose, onConfirmClose }: { onClose: () => void; onConfirmClose: () => void }) {
  const ref = useDialogFocus<HTMLDivElement>(onClose);
  const [confirming, setConfirming] = useState(false);
  return (
    <div data-testid="backdrop" onClick={onClose}>
      <div ref={ref} role="dialog" onClick={(event) => event.stopPropagation()}>
        <button onClick={() => setConfirming(true)}>Ask</button>
      </div>
      {confirming && (
        <Dialog
          label="Confirm"
          closeOnScrim
          onClose={() => {
            onConfirmClose();
            setConfirming(false);
          }}
          overlayClassName="scrim"
        >
          <button>Yes</button>
        </Dialog>
      )}
    </div>
  );
}

it("closes only the topmost dialog on Escape, and a nested scrim click never reaches the drawer behind it", () => {
  const drawerClose = vi.fn();
  const confirmClose = vi.fn();
  const view = render(<Drawer onClose={drawerClose} onConfirmClose={confirmClose} />);
  fireEvent.click(view.getByText("Ask"));
  act(() => {
    fireEvent.keyDown(document, { key: "Escape" });
  });
  expect(confirmClose).toHaveBeenCalledOnce();
  expect(drawerClose).not.toHaveBeenCalled();
  // With the confirm gone, Escape belongs to the drawer again.
  act(() => {
    fireEvent.keyDown(document, { key: "Escape" });
  });
  expect(drawerClose).toHaveBeenCalledOnce();

  drawerClose.mockClear();
  confirmClose.mockClear();
  fireEvent.click(view.getByText("Ask"));
  fireEvent.click(view.container.querySelector(".scrim")!);
  expect(confirmClose).toHaveBeenCalledOnce();
  expect(drawerClose).not.toHaveBeenCalled();
});

/** A panel that stays mounted and opens by `active`, as the drawers do. */
function Panel() {
  const [open, setOpen] = useState(false);
  const ref = useDialogFocus<HTMLDivElement>(() => setOpen(false), open);
  return (
    <div>
      <button onClick={() => setOpen(true)}>Open A</button>
      <button onClick={() => setOpen(true)}>Open B</button>
      <div ref={ref} role="dialog" tabIndex={-1} hidden={!open}>
        <button>First</button>
        <button>Last</button>
      </div>
    </div>
  );
}

it("a dialog that stays mounted returns focus to whichever control opened it this time", () => {
  const view = render(<Panel />);
  for (const name of ["Open A", "Open B"]) {
    const opener = view.getByText(name);
    opener.focus();
    fireEvent.click(opener);
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(document.activeElement).toBe(opener);
  }
});

it("Shift+Tab from the dialog itself wraps to its last control", () => {
  const view = render(<Panel />);
  const opener = view.getByText("Open A");
  opener.focus();
  fireEvent.click(opener);
  const dialog = view.getByRole("dialog");
  // happy-dom lays nothing out; the trap counts a control as shown by its offsetParent.
  for (const button of Array.from(dialog.querySelectorAll("button"))) Object.defineProperty(button, "offsetParent", { get: () => dialog });
  dialog.focus();
  act(() => {
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
  });
  expect(document.activeElement).toBe(view.getByText("Last"));
});
