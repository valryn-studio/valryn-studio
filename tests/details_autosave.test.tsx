// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DetailsField, DetailsPanel } from "../components/ui/DetailsPanel";
import { useAutosaveForm } from "../components/ui/useAutosaveForm";
import { shotPatch } from "../components/sequence/ShotDetails";

/*
  Details save themselves. They are written to a project folder the film agent
  writes too, so what is sent is only what the user changed.
*/
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Values = { name: string; note: string };
function Form({ saved, save }: { saved: Values; save: (changed: Partial<Values>, values: Values) => Promise<void> }) {
  const form = useAutosaveForm<Values>({ saved, required: ["name"], save });
  return (
    <DetailsPanel form={form}>
      <DetailsField label="Name">
        <input value={form.values.name} onChange={(event) => form.set("name", event.target.value)} />
      </DetailsField>
      <DetailsField label="Note">
        <input value={form.values.note} onChange={(event) => form.set("note", event.target.value)} />
      </DetailsField>
    </DetailsPanel>
  );
}
const open = () => fireEvent.click(screen.getByRole("button", { name: "Details" }));
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const leave = async (label: string) => {
  await act(async () => {
    fireEvent.blur(field(label));
  });
};
const SAVED = { name: "Yard", note: "Night" };

describe("details", () => {
  it("save the changed field alone when it is left, and nothing when nothing changed", async () => {
    const save = vi.fn(async () => {});
    render(<Form saved={SAVED} save={save} />);
    open();
    await leave("Name");
    expect(save).not.toHaveBeenCalled();
    type("Name", "Garden");
    expect(save).not.toHaveBeenCalled();
    await leave("Name");
    expect(save.mock.calls).toEqual([[{ name: "Garden" }, { name: "Garden", note: "Night" }]]);
    await leave("Name");
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("save what was still being typed when the page closes", async () => {
    const save = vi.fn(async () => {});
    const view = render(<Form saved={SAVED} save={save} />);
    open();
    type("Note", "Dawn");
    view.unmount();
    expect(save).toHaveBeenCalledWith({ note: "Dawn" }, { name: "Yard", note: "Dawn" });
  });

  it("return a blank name to the saved one", async () => {
    const save = vi.fn(async () => {});
    render(<Form saved={SAVED} save={save} />);
    open();
    type("Name", "  ");
    await leave("Name");
    expect(field("Name").value).toBe("Yard");
    expect(save).not.toHaveBeenCalled();
  });

  it("keep a refused draft with its reason, warn before the window closes, and send it again", async () => {
    const add = vi.spyOn(window, "addEventListener");
    const save = vi.fn(async () => {}).mockRejectedValueOnce(new Error("Folder is read-only"));
    render(<Form saved={SAVED} save={save} />);
    open();
    expect(add.mock.calls.some(([name]) => name === "beforeunload")).toBe(false);
    type("Note", "Dawn");
    expect(add.mock.calls.some(([name]) => name === "beforeunload")).toBe(true);
    await leave("Note");
    expect(screen.getByRole("alert").textContent).toBe("Folder is read-only");
    expect(field("Note").value).toBe("Dawn");
    await leave("Note");
    expect(save).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("open in a drawer from the icon, and save what was still being typed when it closes", async () => {
    const save = vi.fn(async () => {});
    render(<Form saved={SAVED} save={save} />);
    expect(screen.queryByLabelText("Name")).toBeNull();
    open();
    expect(screen.getByRole("dialog", { name: "Details" })).toBeTruthy();
    type("Note", "Dawn");
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(save.mock.calls).toEqual([[{ note: "Dawn" }, { name: "Yard", note: "Dawn" }]]);
  });

  it("keep a draft refused as the drawer closed, and say why on the icon", async () => {
    render(
      <Form
        saved={SAVED}
        save={async () => {
          throw new Error("Folder is read-only");
        }}
      />,
    );
    open();
    type("Note", "Dawn");
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(screen.getByRole("button", { name: "Details" }).title).toBe("Folder is read-only");
    open();
    expect(field("Note").value).toBe("Dawn");
  });
});

describe("a shot's patch", () => {
  const shot = {
    intent: {
      name: "Break",
      action: "She runs.",
      shot_size: "wide",
      camera: { motion: "static", rig: "crane" },
      dialogue: [
        { speaker: "Mira", text: "Go.", tone: "low" },
        { speaker: "Tom", text: "Wait." },
      ],
    },
  };
  const values = { name: "Break", description: "She runs.", speaker: "Mira", line: "Go now.", framing: "Close-up", movement: "Pan" };

  it("changes only what was edited and keeps the rest of the shot", () => {
    expect(shotPatch(shot, { framing: "Close-up" }, values)).toEqual({ intent: { ...shot.intent, shot_size: "close-up" } });
    expect(shotPatch(shot, { movement: "Pan" }, values).intent.camera).toEqual({ motion: "pan", rig: "crane" });
    expect(shotPatch(shot, { line: "Go now." }, values).intent.dialogue).toEqual([
      { speaker: "Mira", text: "Go now.", tone: "low" },
      { speaker: "Tom", text: "Wait." },
    ]);
  });
});
