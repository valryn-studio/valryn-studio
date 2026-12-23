// @vitest-environment happy-dom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
vi.mock("../components/ui/ops", () => ({ callOp: vi.fn(async () => ({ targets: [], share: [] })) }));
const { ExportDialog } = await import("../components/workspace/editor/ExportDialog");
afterEach(cleanup);

it("drops the share size when the format switches to the tracks zip, which has no share copy", () => {
  const onExport = vi.fn();
  const view = render(<ExportDialog projectId="p" languages={[]} viewed={null} onExport={onExport} onClose={() => {}} />);
  fireEvent.click(view.getByText("Share (fit size)"));
  fireEvent.click(view.getByText("Tracks (zip)"));
  fireEvent.click(view.getAllByText("Export").at(-1)!);
  expect(onExport).toHaveBeenCalledWith({ format: "zip", size: "preview" });
});

it("exports one language, a file each, or one file with tracks; a zip is one language and a share copy never has tracks", () => {
  const onExport = vi.fn();
  const view = render(<ExportDialog projectId="p" languages={["en", "zh"]} viewed="zh" onExport={onExport} onClose={() => {}} />);
  const select = view.getByLabelText("Language") as HTMLSelectElement;
  const send = () => {
    fireEvent.click(view.getAllByText("Export").at(-1)!);
    return onExport.mock.calls.at(-1)![0];
  };
  const offered = () => [...select.options].map((option) => option.value);
  expect(send()).toEqual({ format: "film", size: "preview", language: "zh" });
  fireEvent.change(select, { target: { value: "separate" } });
  expect(send()).toEqual({ format: "film", size: "preview", versions: "separate" });
  fireEvent.change(select, { target: { value: "tracks" } });
  expect(send()).toEqual({ format: "film", size: "preview", versions: "tracks" });
  fireEvent.click(view.getByText("Share (fit size)"));
  expect(offered()).toEqual(["en", "zh", "separate"]);
  expect(send()).toMatchObject({ size: "share", language: "zh" });
  fireEvent.click(view.getByText("Tracks (zip)"));
  expect(offered()).toEqual(["en", "zh"]);
  expect(send()).toEqual({ format: "zip", size: "preview", language: "zh" });
});

it("says why the upscaled sizes are missing, and marks the chosen format and size", async () => {
  const { callOp } = await import("../components/ui/ops");
  vi.mocked(callOp).mockImplementation(async (_project, op) => {
    if (op === "upscale_film") throw new Error("cut.json has no items");
    return { share: [] };
  });
  const view = render(<ExportDialog projectId="p" languages={[]} viewed={null} onExport={() => {}} onClose={() => {}} />);
  expect((await view.findByRole("alert")).textContent).toContain("cut.json has no items");
  expect(view.getByRole("button", { name: "Full film" }).getAttribute("aria-pressed")).toBe("true");
  expect(view.getByRole("button", { name: "Tracks (zip)" }).getAttribute("aria-pressed")).toBe("false");
});

it("names Email in the interface language", async () => {
  const { setLanguage } = await import("../src/i18n");
  setLanguage("zh");
  try {
    const view = render(<ExportDialog projectId="p" languages={[]} viewed={null} onExport={() => {}} onClose={() => {}} />);
    fireEvent.click(view.getByText("分享版"));
    expect(view.getByRole("option", { name: "电子邮件 25 MB" })).toBeTruthy();
  } finally {
    setLanguage("en");
  }
});
