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
let scenes: string[];

beforeEach(() => {
  calls = [];
  scenes = [];
  notes = [
    {
      id: "n1",
      export: FILMS[0],
      at_s: 4,
      text: "Too bright",
      created_at: "2026-11-01",
      done: false,
      state: "open",
      carried: false,
      at: { at_s: 4, same_take: true },
      reply: "Graded down",
      cut,
    },
    {
      id: "n2",
      export: FILMS[1],
      at_s: 1,
      text: "Other film",
      created_at: "2026-11-01",
      done: false,
      state: "open",
      carried: false,
      at: { at_s: 1, same_take: true },
      cut: null,
    },
  ];
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  global.fetch = vi.fn(async (url: any, init?: any) => {
    const op = /\/ops\/([a-z_]+)$/.exec(String(url))?.[1] ?? "";
    calls.push({ op, input: init?.body ? JSON.parse(init.body) : {} });
    const result =
      op === "list_exports"
        ? {
            exports: [...scenes, ...FILMS].map((path) => ({
              path,
              media_id: path,
              created_at: "2026-11-01T10:00:00Z",
              duration_s: 10,
              resolution: "1280x720",
              size_bytes: 1,
              scenes: null,
              languages: [],
              share_copy_of: null,
              subtitles: { burned: path === FILMS[1], files: path !== FILMS[0] ? [] : [{ language: "en", path: "exports/film-b.en.srt" }] },
              cut_changed: false,
              notes: 1,
              open_notes: 1,
              unfinished_notes: 1,
              ...(path.startsWith("exports/scene-")
                ? {
                    scenes: [{ id: path, number: path.includes("-02-") ? 2 : 1, name: path.includes("-02-") ? "The science" : "The leak" }],
                  }
                : {}),
            })),
          }
        : op === "list_review_notes"
          ? { notes: notes.filter((note) => (note.shown_on ?? note.export) === JSON.parse(init.body).export) }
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
const show = () => void render(<DraftsView projectId="p1" />);

test("the newest draft is shown with its own notes, and its subtitles are switched on and off", async () => {
  show();
  // The file's first render is cold, and can take over the usual second on a busy machine.
  await screen.findByText("Too bright", {}, { timeout: 5000 });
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

test("a note's arrow moves the film to it and stays in the drafts, where the shot playing is named", async () => {
  show();
  // On the note, and under the film for the moment shown.
  await waitFor(() => expect(screen.getAllByText("Shot 2").length).toBe(2));
  fireEvent.click(await screen.findByRole("button", { name: "Show 0:04.0 in the film" }));
  expect(document.querySelector("video")!.currentTime).toBe(4);
  expect(screen.queryByRole("button", { name: /in the cut/ })).toBeNull();
  expect(sent("export_moment")[0]).toEqual({ export: FILMS[0], at_s: 0 });
});

test("notes are added at the playhead, accepted, and removed with one click", async () => {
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
  const accept = await screen.findByRole("button", { name: "Accept" });
  // What a read after the click answers.
  notes[0].state = "accepted";
  fireEvent.click(accept);
  await waitFor(() => expect(sent("update_review_note")).toEqual([{ note_id: "n1", accepted: true }]));
  // Accepted, it leaves the list until asked for.
  fireEvent.click(await screen.findByRole("button", { name: "Show accepted (1)" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove note" }));
  await waitFor(() => expect(sent("remove_review_note")).toEqual([{ note_id: "n1" }]));
});

/** The server answering `op` only when told to, with a refusal if given one. */
function slow(op: string) {
  const answer = global.fetch;
  let finish!: (refusal?: string) => void;
  const waiting = new Promise<string | undefined>((resolve) => (finish = resolve));
  global.fetch = vi.fn(async (url: any, init?: any) => {
    const answered = await answer(url, init);
    if (!String(url).endsWith(`/${op}`)) return answered;
    const message = await waiting;
    return message ? new Response(JSON.stringify({ ok: false, error: { code: "failed", message } }), { status: 500 }) : answered;
  }) as any;
  return finish;
}

test("a note is gone at the click, stays gone through a late read, and comes back if the server refuses", async () => {
  const finish = slow("remove_review_note");
  const view = render(<DraftsView projectId="p1" refreshTrigger={0} />);
  await screen.findByText("Too bright");
  fireEvent.click(screen.getByRole("button", { name: "Remove note" }));
  expect(screen.queryByText("Too bright")).toBeNull();
  const reads = sent("list_review_notes").length;
  // The server still lists it, as a read that began before the removal would.
  view.rerender(<DraftsView projectId="p1" refreshTrigger={1} />);
  await waitFor(() => expect(sent("list_review_notes").length).toBeGreaterThan(reads));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByText("Too bright")).toBeNull();
  finish("The folder is read-only.");
  await screen.findByText("Too bright");
  expect(screen.getByRole("alert").textContent).toContain("read-only");
});

test("Add empties the box at once, so a second press sends nothing, and a refused note's words return to it", async () => {
  const finish = slow("add_review_note");
  const view = render(<DraftsView projectId="p1" refreshTrigger={0} />);
  await screen.findByText("Too bright");
  const box = screen.getByRole("textbox", { name: "New note" }) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "Hold longer" } });
  fireEvent.click(screen.getByRole("button", { name: "Add note" }));
  fireEvent.click(screen.getByRole("button", { name: "Add note" }));
  expect(box.value).toBe("");
  expect(screen.getAllByText("Hold longer").length).toBe(1);
  await waitFor(() => expect(sent("add_review_note").length).toBe(1));
  // A read that does not have it yet leaves it in the list.
  const reads = sent("list_review_notes").length;
  view.rerender(<DraftsView projectId="p1" refreshTrigger={1} />);
  await waitFor(() => expect(sent("list_review_notes").length).toBeGreaterThan(reads));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getAllByText("Hold longer").length).toBe(1);
  finish("The folder is read-only.");
  await waitFor(() => expect(box.value).toBe("Hold longer"));
  expect(screen.queryAllByRole("listitem").some((row) => row.textContent?.includes("Hold longer"))).toBe(false);
});

/** A note from the older film, fixed and carried onto the newest. */
const carried = (id: string, text: string, extra: object = {}) => ({
  id,
  export: FILMS[1],
  shown_on: FILMS[0],
  at_s: 7,
  text,
  created_at: "2026-11-01",
  done: true,
  state: "fixed",
  reply: `${text}: changed`,
  carried: true,
  at: { at_s: 5, same_take: false },
  before: { path: FILMS[1], at_s: 7 },
  fixed_after: false,
  cut,
  ...extra,
});

test("fixes are checked one at a time beside the film they were noted on, by keyboard", async () => {
  notes = [
    ...notes,
    carried("c1", "Too dark"),
    carried("c2", "Too slow", { before: { path: "scenes/01/shots/01/takes/take-01.mp4", at_s: 2 } }),
    carried("c3", "Lost shot", { at: null }),
  ];
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Check fixes (3)" }));
  const dialog = within(screen.getByRole("dialog", { name: "Check fixes" }));
  const source = (label: string) => dialog.getByLabelText(label).getAttribute("src");
  expect(source("Before")).toContain(FILMS[1]);
  expect(source("Now")).toContain(FILMS[0]);
  for (const [label, at] of [
    ["Before", 7],
    ["Now", 5],
  ] as const) {
    const player = dialog.getByLabelText(label) as HTMLVideoElement;
    fireEvent.loadedMetadata(player);
    expect(player.currentTime).toBe(at);
  }
  expect((dialog.getByLabelText("Before") as HTMLVideoElement).muted).toBe(true);

  // Go to (Ctrl+K) opens over this dialog, and what is typed there is no verdict.
  const palette = document.body.appendChild(document.createElement("input"));
  fireEvent.keyDown(palette, { key: "a" });
  palette.remove();
  expect(sent("update_review_note")).toEqual([]);
  fireEvent.keyDown(window, { key: "a" });
  await dialog.findByText("Too slow");
  expect(sent("update_review_note")).toEqual([{ note_id: "c1", accepted: true }]);
  // Its film is gone, so its take stands in.
  expect(source("Before (original take)")).toContain("take-01.mp4");
  fireEvent.keyDown(window, { key: "r" });
  const box = dialog.getByRole("textbox", { name: "What still needs work" });
  // A letter typed here is words, never a verdict.
  fireEvent.keyDown(box, { key: "a" });
  fireEvent.change(box, { target: { value: "Cut sooner" } });
  fireEvent.click(dialog.getByRole("button", { name: "Send back" }));
  await dialog.findByText("Lost shot");
  expect(sent("update_review_note")[1]).toEqual({ note_id: "c2", follow_up: "Cut sooner" });
  expect(sent("update_review_note")).toHaveLength(2);
  expect(dialog.getByText("Shot no longer in this film")).toBeTruthy();
  // The key handler follows the note shown a moment after it is drawn, so a busy machine can take a key for the note before.
  await waitFor(() => {
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(dialog.getByText("All checked. Accepted: 1. Sent back: 1.")).toBeTruthy();
  });
});

test("accepted notes are hidden and shown again, and the button is there only when the film has some", async () => {
  show();
  await screen.findByText("Too bright");
  expect(screen.queryByRole("button", { name: /accepted/i })).toBeNull();
  cleanup();

  notes[0].state = "accepted";
  show();
  const reveal = await screen.findByRole("button", { name: "Show accepted (1)" });
  expect(screen.queryByText("Too bright")).toBeNull();
  expect(screen.queryByText("No notes on this film.")).toBeNull();
  fireEvent.click(reveal);
  expect(screen.getByText("Too bright")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Hide accepted (1)" }));
  expect(screen.queryByText("Too bright")).toBeNull();
});

test("editing a note opens all the user's words on it, and sends only those changed", async () => {
  notes[0].follow_ups = [
    { text: "Still bright", at: "2026-11-02", reply: "First try" },
    { text: "Now too blue", at: "2026-11-03", reply: "Second try" },
  ];
  show();
  await screen.findByText("Now too blue");
  const edit = () => fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
  const save = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
  edit();
  const boxes = screen.getAllByRole("textbox", { name: "Edit follow-up" }) as HTMLTextAreaElement[];
  expect(boxes.map((box) => box.value)).toEqual(["Still bright", "Now too blue"]);
  expect(document.activeElement).toBe(boxes[1]);
  // The agent's words are not the user's to change.
  expect(screen.getByText("First try")).toBeTruthy();
  fireEvent.change(boxes[1], { target: { value: " " } });
  expect(save().disabled).toBe(true);
  fireEvent.change(boxes[1], { target: { value: "Now too green " } });
  // The next read never answers: the new words show without it.
  const answer = global.fetch;
  global.fetch = vi.fn((url: any, init?: any) => (/list_/.test(String(url)) ? new Promise(() => {}) : answer(url, init))) as any;
  fireEvent.click(save());
  expect(await screen.findByText("Now too green")).toBeTruthy();
  expect(screen.queryByText("Now too blue")).toBeNull();
  await waitFor(() =>
    expect(sent("update_review_note")).toEqual([{ note_id: "n1", follow_ups: [{ at: "2026-11-03", text: "Now too green" }] }]),
  );
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
  edit();
  fireEvent.change(screen.getByRole("textbox", { name: "Edit note" }), { target: { value: "Too warm" } });
  fireEvent.click(save());
  await waitFor(() => expect(sent("update_review_note")[1]).toEqual({ note_id: "n1", text: "Too warm" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
  // Nothing changed, nothing sent.
  edit();
  fireEvent.click(save());
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(sent("update_review_note")).toHaveLength(2);
});

test("Accept all takes every fix the film shows, and Undo takes it back", async () => {
  notes = [...notes, carried("c1", "Too dark"), carried("c2", "Too slow"), carried("c3", "Not in here", { fixed_after: true })];
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Accept all" }));
  expect(await screen.findByText("2 accepted")).toBeTruthy();
  // The one fixed after this film was made, and the open one, are left.
  expect(sent("update_review_note")).toEqual([{ note_ids: ["c1", "c2"], accepted: true }]);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(sent("update_review_note")[1]).toEqual({ note_ids: ["c1", "c2"], accepted: false }));
  expect(screen.queryByText("2 accepted")).toBeNull();
});

test("a fix noted on this same film has nothing newer to check, and can be sent back from its row", async () => {
  notes = [
    {
      ...notes[0],
      done: true,
      state: "fixed",
      fixed_after: true,
      follow_ups: [{ text: "Still bright", at: "2026-11-02", reply: "First try" }],
    },
  ];
  show();
  await screen.findByText("Still bright");
  expect(screen.getByText("First try")).toBeTruthy();
  expect(screen.getByText(/Marked fixed after this film was made/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Check fixes/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Needs work" }));
  fireEvent.change(screen.getByRole("textbox", { name: "What still needs work" }), { target: { value: "No" } });
  fireEvent.click(screen.getByRole("button", { name: "Send back" }));
  await waitFor(() => expect(sent("update_review_note")).toEqual([{ note_id: "n1", follow_up: "No" }]));
});

test("checked drafts play side by side", async () => {
  show();
  const compare = (await screen.findByRole("button", { name: "Compare" })) as HTMLButtonElement;
  expect(compare.disabled).toBe(true);
  for (const name of ["film-b.mp4", "film-a.mp4"]) fireEvent.click(screen.getByRole("checkbox", { name: `Select ${name}` }));
  fireEvent.click(compare);
  expect(within(screen.getByRole("dialog", { name: "Compare films" })).getAllByText(/film-[ab]\.mp4/).length).toBeGreaterThanOrEqual(2);
});

test("deleting a film offers to take its unfinished notes, unticked", async () => {
  show();
  fireEvent.click(await screen.findByRole("checkbox", { name: "Select film-b.mp4" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  const choice = screen.getByRole("checkbox", { name: "Also delete its 1 unfinished note for good" }) as HTMLInputElement;
  expect(choice.checked).toBe(false);
  fireEvent.click(choice);
  // Asked again for each delete.
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  const again = screen.getByRole("checkbox", { name: "Also delete its 1 unfinished note for good" }) as HTMLInputElement;
  expect(again.checked).toBe(false);
  fireEvent.click(again);
  fireEvent.click(screen.getByRole("button", { name: "Delete (1)" }));
  await waitFor(() => expect(sent("delete_media")).toEqual([{ media_ids: [FILMS[0]], with_notes: true }]));
});

test("notes that could not be deleted with their film are said", async () => {
  const answer = global.fetch;
  global.fetch = vi.fn(async (url: any, init?: any) => {
    const response = await answer(url, init);
    if (!/\/ops\/delete_media$/.test(String(url))) return response;
    const result = { deleted: 1, refused: 0, results: [{ deleted: true }], notes_error: "The file is locked." };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as any;
  show();
  fireEvent.click(await screen.findByRole("checkbox", { name: "Select film-b.mp4" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete (1)" }));
  expect(await screen.findByText("The films were deleted, but their notes were not: The file is locked.")).toBeTruthy();
});

test("ticked films are deleted once confirmed, and one the server keeps comes back with its reason", async () => {
  const answer = global.fetch;
  let refused = false;
  global.fetch = vi.fn(async (url: any, init?: any) => {
    const response = await answer(url, init);
    if (!/\/ops\/delete_media$/.test(String(url))) return response;
    const result = refused
      ? { deleted: 0, refused: 1, results: [{ deleted: false, reason: "A job uses it." }] }
      : { deleted: 1, refused: 0, results: [{ deleted: true }] };
    if (!refused) FILMS.splice(0, 1);
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as any;
  const films = [...FILMS];
  try {
    show();
    const remove = (await screen.findByRole("button", { name: "Delete selected" })) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select film-b.mp4" }));
    fireEvent.click(remove);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(sent("delete_media")).toEqual([]);
    fireEvent.click(remove);
    fireEvent.click(screen.getByRole("button", { name: "Delete (1)" }));
    await screen.findByText("Films (1)");
    expect(sent("delete_media")).toEqual([{ media_ids: [films[0]] }]);
    // The film shown was the one deleted: the next one opens.
    await screen.findByText("Other film");

    refused = true;
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select film-a.mp4" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete (1)" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A job uses it.");
    expect(await screen.findByText("Films (1)")).toBeTruthy();
  } finally {
    FILMS.splice(0, FILMS.length, ...films);
  }
});

test("the agent's reply is headed as its own, and the person's words are not", async () => {
  show();
  const reply = await screen.findByText("Graded down");
  expect(within(reply.parentElement!).getByText("Agent")).toBeTruthy();
  expect(within(reply.parentElement!).queryByText("Too bright")).toBeNull();
  expect(screen.getAllByText("Agent")).toHaveLength(1);
});

test("the newest film opens, and renders of one scene are left out", async () => {
  // Newer than either film, as a render of one scene made after them is.
  scenes = ["exports/scene-02-science.mp4", "exports/scene-01-leak.mp4"];
  show();
  await screen.findByText("Too bright");
  expect(document.querySelector("video")!.getAttribute("src")).toContain(FILMS[0]);
  expect(screen.getByText("Films (2)")).toBeTruthy();
  expect(screen.getAllByText("Latest")).toHaveLength(1);
  expect(document.body.innerHTML).not.toContain("exports/scene-");
});

test("with only renders of one scene there is no film yet", async () => {
  scenes = ["exports/scene-01-leak.mp4"];
  const films = FILMS.splice(0);
  try {
    show();
    expect(await screen.findByText("No exports yet. Exported films appear here.")).toBeTruthy();
    expect(document.querySelector("video")).toBeNull();
  } finally {
    FILMS.push(...films);
  }
});

test("subtitle text is escaped as WebVTT", () => {
  expect(vttOf([{ start: 3661.5, end: 3662, text: "<b>A & B" }])).toBe("WEBVTT\n\n01:01:01.500 --> 01:01:02.000\n&lt;b>A &amp; B\n");
});

test("a film left for another stops downloading", async () => {
  render(React.createElement(DraftsView, { projectId: "p" }));
  const first = await waitFor(() => {
    const film = document.querySelector<HTMLVideoElement>("video")!;
    expect(film.getAttribute("src")).toContain("film-b.mp4");
    return film;
  });
  const row = screen.getAllByRole("button").find((button) => button.querySelector('img[src*="film-a.mp4"]'))!;
  fireEvent.click(row);
  await waitFor(() => expect(document.querySelector("video")!.getAttribute("src")).toContain("film-a.mp4"));
  expect(first.isConnected).toBe(false);
  expect(first.hasAttribute("src")).toBe(false);
});

test("with the server gone, a removed or accepted note is put back", async () => {
  show();
  await screen.findByText("Too bright");
  global.fetch = vi.fn(async () => {
    throw new Error("Failed to fetch");
  }) as any;
  fireEvent.click(screen.getByRole("button", { name: "Remove note" }));
  expect(screen.queryByText("Too bright")).toBeNull();
  await screen.findByText("Too bright");
  fireEvent.click(screen.getByRole("button", { name: "Accept" }));
  expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  await screen.findByRole("button", { name: "Accept" });
});

test("deleting a film takes its share copy off the screen before the Trash is asked, and a list read earlier does not bring them back", async () => {
  const answer = global.fetch;
  let trashed = false;
  let late: (() => void) | null = null;
  let hold = false;
  let finishTrash = () => {};
  const trash = new Promise<void>((resolve) => (finishTrash = resolve));
  const onDeleted = vi.fn();
  global.fetch = vi.fn(async (url: any, init?: any) => {
    const op = String(url).split("/").pop();
    if (op === "delete_media") {
      await trash;
      trashed = true;
      return new Response(JSON.stringify({ ok: true, result: { deleted: 1, refused: 0, results: [{ deleted: true }] } }), { status: 200 });
    }
    const response = await answer(url, init);
    if (op !== "list_exports") return response;
    const body = await response.json();
    const original = body.result.exports[1];
    const copy = { ...original, path: "exports/film-a-share.mp4", media_id: "copy", share_copy_of: original.path };
    body.result.exports = trashed ? [body.result.exports[0]] : [...body.result.exports, copy];
    if (hold) {
      hold = false;
      await new Promise<void>((resolve) => (late = resolve));
    }
    return new Response(JSON.stringify(body), { status: 200 });
  }) as any;
  const view = render(<DraftsView projectId="p1" refreshTrigger={0} onDeleted={onDeleted} />);
  await screen.findByText("Films (3)");
  const shown = () => document.querySelector("video")!.getAttribute("src");
  fireEvent.click(screen.getAllByRole("button").find((button) => button.querySelector('img[src*="film-a-share.mp4"]'))!);
  await waitFor(() => expect(shown()).toContain("film-a-share.mp4"));
  hold = true;
  view.rerender(<DraftsView projectId="p1" refreshTrigger={1} onDeleted={onDeleted} />);
  await waitFor(() => expect(late).not.toBeNull());

  fireEvent.click(screen.getByRole("checkbox", { name: "Select film-a.mp4" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete (1)" }));
  await screen.findByText("Films (1)");
  expect(shown()).toContain("film-b.mp4");
  late!();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getByText("Films (1)")).toBeTruthy();
  expect(onDeleted).not.toHaveBeenCalled();
  finishTrash();
  await waitFor(() => expect(onDeleted).toHaveBeenCalled());
});

test("Download, Download .srt and Show in folder act on the selected film and its subtitle file", async () => {
  show();
  await screen.findByText("Too bright", {}, { timeout: 5000 });
  const downloadLink = screen.getByRole("link", { name: "Download" }) as HTMLAnchorElement;
  expect(downloadLink.getAttribute("href")).toContain("/project-media/p1/exports/film-b.mp4?download=1");
  expect(downloadLink.getAttribute("download")).toBe("film-b.mp4");

  const srtLink = screen.getByRole("link", { name: "Download .srt" }) as HTMLAnchorElement;
  expect(srtLink.getAttribute("href")).toContain("/project-media/p1/exports/film-b.en.srt?download=1");
  expect(srtLink.getAttribute("download")).toBe("film-b.en.srt");

  fireEvent.click(screen.getByRole("button", { name: "Show in folder" }));
  await waitFor(() => expect(sent("show_in_folder")).toEqual([{ path: "exports/film-b.mp4" }]));
});
