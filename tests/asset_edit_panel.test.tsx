// @vitest-environment happy-dom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("../components/ui/VoicePicker", () => ({
  useProjectVoices: () => ({ voices: [] }),
  VoicePicker: () => null,
  VoiceListenButton: () => null,
}));
const { AssetEditPanel } = await import("../components/assets/AssetEditPanel");

const openDetails = () => fireEvent.click(screen.getByRole("button", { name: "Details" }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const asset = (fields: object) => ({ id: "a1", kind: "location", name: "Rooftop", description: "Night", ...fields });

it("keeps a draft when a refresh brings the same or newer values, and loads another asset in full", () => {
  const view = render(<AssetEditPanel projectId="p" asset={asset({})} onSaved={vi.fn()} />);
  openDetails();
  const name = () => screen.getByDisplayValue(/Rooftop|Typed/) as HTMLInputElement;
  fireEvent.change(name(), { target: { value: "Typed" } });
  // A workspace refresh hands the panel a new object with the same values.
  view.rerender(<AssetEditPanel projectId="p" asset={asset({})} onSaved={vi.fn()} />);
  expect(name().value).toBe("Typed");
  // The agent changes the description while the name is being edited: the draft stays, and the untouched field follows.
  view.rerender(<AssetEditPanel projectId="p" asset={asset({ description: "Dawn" })} onSaved={vi.fn()} />);
  expect(name().value).toBe("Typed");
  expect(screen.getByDisplayValue("Dawn")).toBeTruthy();
  // Another asset always opens with its own values.
  view.rerender(<AssetEditPanel projectId="p" asset={asset({ id: "a2", name: "Alley", description: "Rain" })} onSaved={vi.fn()} />);
  openDetails();
  expect(screen.getByDisplayValue("Alley")).toBeTruthy();
  expect(screen.getByDisplayValue("Rain")).toBeTruthy();
});

it("shows a newer saved value when nothing was typed", () => {
  const view = render(<AssetEditPanel projectId="p" asset={asset({})} onSaved={vi.fn()} />);
  openDetails();
  view.rerender(<AssetEditPanel projectId="p" asset={asset({ description: "Dawn" })} onSaved={vi.fn()} />);
  expect(screen.getByDisplayValue("Dawn")).toBeTruthy();
});
