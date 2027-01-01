// @vitest-environment happy-dom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ScriptView, shotNumberOf, shotsByNumber } from "../components/workspace/ScriptView";
import type { WorkspaceProject } from "../components/workspace/useWorkspaceData";
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const tab = (name: "Read" | "Edit", of = "Script") => within(screen.getByRole("group", { name: of })).getByRole("button", { name });
const edit = (of = "Script") => fireEvent.click(tab("Edit", of));
const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;

it("preserves edits during refresh and saves the exact script, including clearing it", async () => {
  const project = { id: "p", script_text: "Original" } as WorkspaceProject;
  const onSaved = vi.fn();
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify({ project }), { status: 200 }));
  const view = render(<ScriptView project={project} active={false} onSaved={onSaved} />);
  edit();
  fireEvent.change(box(), { target: { value: "Edited\nscript" } });
  view.rerender(<ScriptView project={{ ...project, script_text: "External change" }} active={false} onSaved={onSaved} />);
  expect(box().value).toBe("Edited\nscript");
  fireEvent.blur(box());
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ script_text: "Edited\nscript", expected_script: "Original" });
  edit();
  fireEvent.change(box(), { target: { value: "" } });
  fireEvent.blur(box());
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ script_text: "", expected_script: "Edited\nscript" });
});

it("shows look.md beside the script, keeps a draft over an agent edit, and saves only against the text it loaded", async () => {
  const project = { id: "p", script_text: "Script" } as WorkspaceProject;
  const onSaved = vi.fn();
  let onDisk = "Warm lamp light.";
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/look") && init?.method === "PUT")
      return new Response(JSON.stringify({ look: JSON.parse(String(init.body)).look }), { status: 200 });
    if (String(url).endsWith("/look")) return new Response(JSON.stringify({ look: onDisk }), { status: 200 });
    return new Response(JSON.stringify({ project }), { status: 200 });
  });
  render(<ScriptView project={project} active onSaved={onSaved} />);
  await screen.findByText("Warm lamp light.");
  edit("Look");
  const look = screen.getByRole("textbox", { name: "Project look" }) as HTMLTextAreaElement;
  expect(look.value).toBe("Warm lamp light.");
  fireEvent.change(look, { target: { value: "Oil lamp only." } });
  onDisk = "Agent rewrote it.";
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/look")).length).toBe(2));
  expect(look.value).toBe("Oil lamp only.");
  fireEvent.blur(look);
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
  expect(JSON.parse(String(put[1]?.body))).toEqual({ look: "Oil lamp only.", expected: "Warm lamp light." });
  // Only the look changed, so the script was not written.
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
});

it("hides the look for a project without a folder, and opens an empty script in the editor", async () => {
  const project = { id: "p", script_text: "" } as WorkspaceProject;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: "folder only" }), { status: 404 }));
  render(<ScriptView project={project} active onSaved={vi.fn()} />);
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
  expect(screen.queryByText("Look")).toBeNull();
  expect(screen.getByRole("textbox", { name: "Project script" })).toBeTruthy();
});

it("reads as a page until clicked, returns to it on Read with the draft kept, and leaves selected text alone", () => {
  const project = { id: "p", script_text: "# Title\n\n**Bold** words" } as WorkspaceProject;
  render(<ScriptView project={project} active={false} onSaved={vi.fn()} />);
  expect(screen.queryByRole("textbox")).toBeNull();
  const page = screen.getByTestId("script-page");
  expect(page.textContent).toBe("TitleBold words");
  const selection = vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
  fireEvent.click(page);
  expect(screen.queryByRole("textbox")).toBeNull();
  selection.mockRestore();
  fireEvent.click(page);
  expect(box().value).toBe("# Title\n\n**Bold** words");
  fireEvent.change(box(), { target: { value: "# New title" } });
  expect(tab("Edit").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(tab("Read"));
  expect(tab("Read").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByTestId("script-page").textContent).toBe("New title");
  expect(screen.getByRole("status").textContent).toBe("Unsaved changes");
});

it("shows a shot where the script first names it, by folder number, and opens it", () => {
  const shot = (id: string, folder: string, extra: object = {}) => ({
    id,
    folder,
    duration_s: 4,
    take_count: 1,
    opening_storyboard: { file_path: "/project-media/p/a.png" },
    ...extra,
  });
  const shots = [
    shot("s1", "scenes/01-bridge/shots/01-bridge"),
    shot("s12", "scenes/01-bridge/shots/12-end-card", { take_count: 3, opening_storyboard: null }),
  ];
  const script =
    "## Scene 1\n\n- **1.1 The bridge.** Wide.\n- **1.2 Not made.** Close.\n- **1.10 Cut.** Gone.\n- **1.12 Card.** End.\n\n## Narration\n\n- 1.1 Said over it.";
  const onOpenShot = vi.fn();
  render(
    <React.StrictMode>
      <ScriptView
        project={{ id: "p", script_text: script } as WorkspaceProject}
        active={false}
        onSaved={vi.fn()}
        shots={shots}
        onOpenShot={onOpenShot}
        shotHref={(id) => `?shot=${id}`}
      />
    </React.StrictMode>,
  );
  const rows = screen.getAllByRole("link");
  expect(rows.map((row) => row.textContent)).toEqual(["1.1 The bridge. Wide.4 s · 1 take", "1.12 Card. End.4 s · 3 takes"]);
  expect(rows[0].querySelector("img")!.getAttribute("src")).toContain("a.png");
  expect(rows[1].getAttribute("href")).toBe("?shot=s12");
  fireEvent.click(rows[1], { ctrlKey: true });
  expect(onOpenShot).not.toHaveBeenCalled();
  fireEvent.click(rows[1]);
  expect(onOpenShot).toHaveBeenCalledWith("s12");
  // Opening a shot is not a click to edit.
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("reads shot numbers as scripts write them, and leaves two shots with one number alone", () => {
  expect(shotNumberOf("**1.5 Shield.** Side-on")).toBe("1.5");
  expect(shotNumberOf("**2.3b** Insert")).toBe("2.3b");
  expect(shotNumberOf("1.5.2 notes")).toBeNull();
  expect(shotNumberOf("The 1.5 shield")).toBeNull();
  expect(shotNumberOf("**06-03 (121–124s):** Regent Street")).toBe("6.3");
  expect(shotNumberOf("**12-10** Card")).toBe("12.10");
  expect(shotNumberOf("**09-00a** Battle")).toBe("9.0a");
  expect(shotNumberOf("**08-05b.** Dolly")).toBe("8.5b");
  expect(shotNumberOf("3-5 people cross")).toBeNull();
  expect(shotNumberOf("10-12 s of rain")).toBeNull();
  expect(shotNumberOf("12-07-2026 notes")).toBeNull();
  expect(shotNumberOf("06-031 archive")).toBeNull();
  const at = (folder: string) => ({ id: folder, folder });
  expect([
    ...shotsByNumber([
      at("scenes/02-a/shots/03b-x"),
      at("scenes/01-a/shots/01-x"),
      at("scenes/01-b/shots/01-y"),
      at("scenes/intro/shots/01-z"),
    ]).keys(),
  ]).toEqual(["2.3b"]);
});

it("has no Save button: leaving the page saves, and a refusal keeps the draft with its reason", async () => {
  const project = { id: "p", script_text: "Original" } as WorkspaceProject;
  let refuse = true;
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      refuse
        ? new Response(JSON.stringify({ error: "The script changed on disk." }), { status: 409 })
        : new Response("{}", { status: 200 }),
    );
  const onSaved = vi.fn();
  const view = render(<ScriptView project={project} active={false} onSaved={onSaved} />);
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  edit();
  fireEvent.blur(box());
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.change(box(), { target: { value: "Mine" } });
  fireEvent.blur(box());
  expect((await screen.findByRole("alert")).textContent).toBe("The script changed on disk.");
  expect(box().value).toBe("Mine");
  expect(screen.getByRole("status").textContent).toBe("Unsaved changes");
  expect(onSaved).not.toHaveBeenCalled();
  refuse = false;
  view.unmount();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ script_text: "Mine", expected_script: "Original" });
});
