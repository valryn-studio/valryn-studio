// @vitest-environment happy-dom
import React, { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useDialogFocus } from "../components/ui/useDialogFocus";
import { useDismiss } from "../components/ui/useDismiss";

afterEach(cleanup);

const Select = () => (
  <select aria-label="Size">
    <option>Small</option>
  </select>
);
function Dialog({ close }: { close: () => void }) {
  const ref = useDialogFocus(close);
  return (
    <div ref={ref as any}>
      <Select />
    </div>
  );
}
function Menu({ close }: { close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(true, ref, close, { escape: true });
  return (
    <div ref={ref}>
      <Select />
    </div>
  );
}

it.each([
  ["dialog", Dialog],
  ["menu", Menu],
])("Escape in a dropdown's open list leaves the %s around it open", (_, Around) => {
  const close = vi.fn();
  render(<Around close={close} />);
  fireEvent.keyDown(screen.getByRole("option"), { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});
