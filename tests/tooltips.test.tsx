// @vitest-environment happy-dom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Tooltips } from "../components/ui/Tooltips";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const tip = () => document.querySelector("[role=tooltip]")!;
const show = () =>
  render(
    <div title="Card">
      <button title="Undo">
        <svg data-testid="glyph" />
      </button>
      <span data-testid="plain">Name</span>
      <Tooltips />
    </div>,
  );

it("draws a title after a short wait, keeps an icon's name meanwhile, and gives the title back", () => {
  show();
  const button = screen.getByRole("button", { name: "Undo" });
  fireEvent.pointerOver(screen.getByTestId("glyph"));
  expect(button.getAttribute("title")).toBe("");
  expect(screen.getByRole("button", { name: "Undo" })).toBe(button);
  expect(tip().textContent).toBe("");
  act(() => void vi.advanceTimersByTime(400));
  expect(tip().textContent).toBe("Undo");
  // From the control to the card around it.
  fireEvent.pointerOver(screen.getByTestId("plain"));
  expect(button.getAttribute("title")).toBe("Undo");
  expect(button.hasAttribute("aria-label")).toBe(false);
  act(() => void vi.advanceTimersByTime(400));
  expect(tip().textContent).toBe("Card");
});

it("a press cancels it, a touch never opens it, and a newer title is not overwritten", () => {
  show();
  const button = screen.getByRole("button", { name: "Undo" });
  fireEvent.pointerOver(button, { pointerType: "touch" });
  expect(button.getAttribute("title")).toBe("Undo");
  fireEvent.pointerOver(button);
  fireEvent.pointerDown(button);
  act(() => void vi.advanceTimersByTime(1000));
  expect(tip().textContent).toBe("");
  button.setAttribute("title", "Redo");
  fireEvent.pointerOver(document.body);
  expect(button.getAttribute("title")).toBe("Redo");
});

it("does not bring back a title that was removed while the pointer was on it", () => {
  show();
  const button = screen.getByRole("button", { name: "Undo" });
  fireEvent.pointerOver(button);
  button.removeAttribute("title");
  fireEvent.pointerOver(document.body);
  expect(button.hasAttribute("title")).toBe(false);
});

it("does not cover a dropdown's open list with the dropdown's own tooltip", () => {
  render(
    <>
      <select title="Version">
        <option>English</option>
      </select>
      <Tooltips />
    </>,
  );
  fireEvent.pointerOver(screen.getByRole("combobox"));
  fireEvent.pointerOver(screen.getByRole("option"));
  act(() => void vi.advanceTimersByTime(1000));
  expect(tip().textContent).toBe("");
  expect(screen.getByRole("combobox").getAttribute("title")).toBe("Version");
});
