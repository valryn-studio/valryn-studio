// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DraftsView, vttOf } from "../components/workspace/editor/DraftsView";

/*
  The drafts beside the editor: what each control sends, with the server
  mocked. drafts.test.ts covers what the ops do.
*/
const FILMS = ["exports/film-b.mp4", "exports/film-a.mp4"];
const cut = { item_id: "item-2", label: "Shot 2", shot_id: "s2", at_s: 4.5, same_take: true };
let calls: Array<{ op: string; input: any }>;
let notes: any[];

beforeEach(() => {
  calls = [];
  notes = [
    { id: "n1", export: FILMS[0], at_s: 4, text: "Too bright", created_at: "2026-11-01", done: false, reply: "Graded down", cut },
    { id: "n2", export: FILMS[1], at_s: 1, text: "Other film", created_at: "2026-11-01", done: false, cut: null },
  ];
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  global.fetch = vi.fn(async (url: any, init?: any) => {
    const op = /\/ops\/([a-z_]+)$/.exec(String(url))?.[1] ?? "";
    calls.push({ op, input: init?.body ? JSON.parse(init.body) : {} });
    const result =
      op === "list_exports"
        ? {
            exports: FILMS.map((path, index) => ({
              path,
              media_id: path,
              created_at: "2026-11-01T10:00:00Z",
              duration_s: 10,
              resolution: "1280x720",
              size_bytes: 1,
              scene_id: null,
              languages: [],
              share_copy_of: null,
              subtitles: { burned: index === 1, files: index ? [] : [{ language: "en", path: "exports/film-b.en.srt" }] },
              cut_changed: false,
              notes: 1,
              open_notes: 1,
            })),
          }
        : op === "list_review_notes"
          ? { notes }
          : op === "get_export_subtitles"
            ? { lines: [{ start: 1, end: 2, text: "Hi" }] }
            : op === "export_moment"
              ? { cut, approximate: false }
              : {};
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as any;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sent = (op: string) => calls.filter((call) => call.op === op).map((call) => call.input);
const show = (onOpenInCut = vi.fn()) => {
  render(<DraftsView projectId="p1" onOpenInCut={onOpenInCut} />);
  return onOpenInCut;
};

test("the newest draft is shown with its own notes, and its subtitles are switched on and off", async () => {
  show();
  await screen.findByText("Too bright");
  expect(screen.queryByText("Other film")).toBeNull();
  expect(screen.getByText("Graded down")).toBeTruthy();
  const toggle = await waitFor(() => {
    const button = screen.getByRole("button", { name: "Subtitles" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    return button;
  });
  expect(sent("get_export_subtitles")).toEqual([{ path: "exports/film-b.en.srt" }]);
  expect(decodeURIComponent(document.querySelector("track")!.getAttribute("src")!)).toContain("00:00:01.000 --> 00:00:02.000\nHi");
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  // Subtitles that are part of the picture cannot be switched off.
  fireEvent.click(screen.getAllByRole("listitem")[1].querySelector("button")!);
  expect(((await screen.findByRole("button", { name: "Subtitles burned in" })) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("Other film")).toBeTruthy();
});

test("a moment and a note each open where they are in the cut", async () => {
  const open = show();
  fireEvent.click(await screen.findByRole("button", { name: "Open the note at 0:04.0 in the cut" }));
  expect(open).toHaveBeenCalledWith(cut);
  fireEvent.click(await screen.findByRole("button", { name: "Open in the cut" }));
  expect(open).toHaveBeenCalledTimes(2);
  expect(sent("export_moment")[0]).toEqual({ export: FILMS[0], at_s: 0 });
});

test("notes are added at the playhead, marked done and removed on a second click", async () => {
  show();
  await screen.findByText("Too bright");
  const video = document.querySelector("video")!;
  Object.defineProperty(video, "currentTime", { value: 6.25, writable: true });
  const box = screen.getByRole("textbox", { name: "New note" });
  const add = screen.getByRole("button", { name: "Add note" }) as HTMLButtonElement;
  expect(add.disabled).toBe(true);
  fireEvent.change(box, { target: { value: " Hold longer " } });
  fireEvent.click(add);
  await waitFor(() => expect(sent("add_review_note")).toEqual([{ export: FILMS[0], at_s: 6.25, text: "Hold longer" }]));
  await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(""));
  fireEvent.click(screen.getByRole("checkbox", { name: "Done" }));
  await waitFor(() => expect(sent("update_review_note")).toEqual([{ note_id: "n1", done: true }]));
  fireEvent.click(screen.getByRole("button", { name: "Remove note" }));
  expect(sent("remove_review_note")).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Click again to remove" }));
  await waitFor(() => expect(sent("remove_review_note")).toEqual([{ note_id: "n1" }]));
});

test("checked drafts play side by side", async () => {
  show();
  const compare = (await screen.findByRole("button", { name: "Compare" })) as HTMLButtonElement;
  expect(compare.disabled).toBe(true);
  for (const name of ["film-b.mp4", "film-a.mp4"]) fireEvent.click(screen.getByRole("checkbox", { name: `Compare ${name}` }));
  fireEvent.click(compare);
  expect(within(screen.getByRole("dialog", { name: "Compare drafts" })).getAllByText(/film-[ab]\.mp4/).length).toBeGreaterThanOrEqual(2);
});

test("subtitle text is escaped as WebVTT", () => {
  expect(vttOf([{ start: 3661.5, end: 3662, text: "<b>A & B" }])).toBe("WEBVTT\n\n01:01:01.500 --> 01:01:02.000\n&lt;b>A &amp; B\n");
});
