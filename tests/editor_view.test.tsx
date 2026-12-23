// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "../components/workspace/editor/EditorView";
import { DRAG_TYPE } from "../components/workspace/editor/TimelinePanel";

/*
  The editor's gestures, each the one op it stands for, sent with the ids the
  timeline showed and the base it read. The server is mocked: these tests are
  about what the view sends, and cut_edit.test.ts about what the ops do.
*/

const ITEM_A = "11111111-1111-4111-8111-111111111111";
const ITEM_B = "22222222-2222-4222-8222-222222222222";
const CUE = "33333333-3333-4333-8333-333333333333";

function cutState(base = "base-1") {
  const item = (index: number, id: string, start: number) => ({
    index,
    item_id: id,
    kind: "shot",
    label: `Shot ${index + 1}`,
    shot_id: `shot-${index}`,
    scene_id: "scene-1",
    path: `scenes/01/shots/0${index + 1}/takes/take-01.mp4`,
    start_s: start,
    duration_s: 5,
    dissolve_s: 0,
    source_s: 5,
    edit: { id, shot: `shot-${index}` },
    sound: {
      bus: "dialogue",
      path: `scenes/01/shots/0${index + 1}/takes/take-01.mp4`,
      clean_path: index ? "scenes/01/shots/02/audio/clean-01.wav" : null,
      effects_path: index ? "scenes/01/shots/02/audio/effects-01.wav" : null,
      measured_lufs: -23,
      level_db: 3,
      gain_db: 3,
    },
  });
  return {
    timeline: {
      language: viewed,
      languages,
      has_cut_file: true,
      fps: 24,
      total_s: 10,
      items: [item(0, ITEM_A, 0), item(1, ITEM_B, 5)],
      scenes: [{ scene_id: "scene-1", number: 1, name: "Opening", start_s: 0, duration_s: 10, skipped: false, shots: 2 }],
      cues: [
        {
          id: CUE,
          kind: "narration",
          path: "cut/audio/speech-01.wav",
          start_s: 0,
          play_s: 2,
          file_duration_s: 2,
          note: "Line one",
          sound: {
            bus: "narration",
            path: "cut/audio/speech-01.wav",
            clean_path: null,
            effects_path: null,
            measured_lufs: -20,
            level_db: 0,
            gain_db: 0,
          },
          mix: { gain_db: 0, fade_in_s: 0, fade_out_s: 0 },
        },
      ],
      layers: [
        { id: "overlay", name: "Overlay", clips: [] },
        {
          id: "graphics",
          name: "Graphics",
          clips: [
            {
              id: "clip-1",
              track: "graphics",
              path: "cut/overlays/motion-01.webm",
              kind: "video",
              has_alpha: true,
              start_s: 0.5,
              scale: 0.4,
              note: "Name card",
              play_s: 1,
              file_duration_s: 1,
            },
          ],
        },
      ],
      missing_shots: [],
      issues: [],
      subtitle_issue: null,
      subtitles: {
        path: "subtitles/zh.srt",
        lines: [{ start: 1, end: 3, text: "你好", index: 0 }],
        past_end: 0,
        burn: true,
        soft: false,
        issues: [],
        style: { size: 16, color: "#FFFFFF", outline: 1, position: "bottom", margin_v: 24 },
      },
      looks: [
        { id: "natural", label: "Natural" },
        { id: "warm", label: "Warm" },
      ],
      camera: null,
      cameras: [
        { id: "cinema", label: "Cinema" },
        { id: "16mm", label: "16mm Film" },
      ],
      mix: {
        lufs: -16,
        profile: "web",
        lufs_range: { min: -30, max: -8 },
        true_peak_dbtp: -1,
        buses: { dialogue: 0, narration: 0, effects: 0, music: 0 },
        profiles: [
          { name: "web", label: "Web", lufs: -16 },
          { name: "youtube", label: "YouTube", lufs: -14 },
        ],
        bus_targets: { dialogue: -20, narration: -20, effects: -26, music: -28 },
      },
    },
    render: null,
    base,
    history: { undo: 1, redo: 0 },
  };
}

/** An answer as the API gives it: the result, or the refusal's message. */
const reply = (body: any, status: number) =>
  new Response(
    JSON.stringify(status < 400 ? { ok: true, result: body } : { ok: false, error: { code: "conflict", message: body.error } }),
    { status },
  );

let calls: Array<{ op: string; input: any }>;
let refuse: string | null;
/** The film's languages, and the one get_cut was last asked for. */
let languages: string[] = [];
let viewed: string | null = null;
/** The base get_cut answers with from now on, as when a job or the agent moved the cut. */
let readBase: string | null;

beforeEach(() => {
  calls = [];
  refuse = null;
  readBase = null;
  languages = [];
  viewed = null;
  global.fetch = vi.fn(async (url: any, init?: any) => {
    const href = String(url);
    const op = /\/ops\/([a-z_]+)$/.exec(href)?.[1];
    if (!op) return new Response("{}", { status: 404 });
    const input = init?.body ? JSON.parse(init.body) : {};
    calls.push({ op, input });
    if (op === "get_cut") viewed = input.language ?? languages[0] ?? null;
    if (op === "get_cut")
      return reply(cutState(readBase ?? (calls.filter((c) => c.op === "get_cut").length > 1 && refuse ? "base-2" : "base-1")), 200);
    if (op === "upscale_film" && input.plan)
      return reply(
        {
          status: "plan",
          targets: [
            { target: "1080p", width: 1080, height: 1920 },
            { target: "1440p", width: 1440, height: 2560 },
            { target: "2160p", width: 2160, height: 3840 },
          ],
        },
        200,
      );
    if (refuse) return reply({ error: refuse }, 409);
    return reply({ base: "base-2" }, 200);
  }) as any;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const edits = () =>
  calls.filter(
    (call) =>
      call.op !== "get_cut" &&
      call.op !== "list_media" &&
      call.op !== "preview_looks" &&
      call.op !== "preview_cameras" &&
      call.op !== "get_upscaler_status" &&
      !call.input.plan,
  );

async function openEditor() {
  render(React.createElement(EditorView, { projectId: "editor-test", aspectRatio: "9:16" }));
  await screen.findByRole("button", { name: /^Shot 1,/ });
}

test("S splits at the playhead and Ctrl+Z undoes, each sent with the base the view read", async () => {
  await openEditor();
  fireEvent.keyDown(document.body, { key: "s" });
  await waitFor(() => expect(edits()).toEqual([{ op: "split", input: { at_s: 0, base: "base-1" } }]));
  fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
  await waitFor(() => expect(edits().at(-1)).toEqual({ op: "undo", input: { base: "base-1" } }));
  fireEvent.keyDown(document.body, { key: "z", ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(edits().at(-1)?.op).toBe("redo"));
});

test("dragging a clip's end trims it by the timeline's id to the frame it lands on, once", async () => {
  await openEditor();
  const [, end] = screen.getAllByLabelText("Trim end");
  // The view fits the film at its narrowest zoom here (2 px a second), so 3 px is 1.5 s shorter.
  fireEvent.pointerDown(end, { clientX: 100, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 97 }));
  });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 97 }));
  });
  await waitFor(() => expect(edits()).toEqual([{ op: "trim", input: { item_id: ITEM_B, out_s: 3.5, base: "base-1" } }]));
});

test("Delete removes the selected clips and closes the gap; a click on an empty track clears the selection", async () => {
  await openEditor();
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Shot 1,/ }), { clientX: 2, button: 0 });
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Shot 2,/ }), { clientX: 12, button: 0, shiftKey: true });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 12 }));
  });
  fireEvent.keyDown(document.body, { key: "Delete" });
  await waitFor(() => expect(edits()).toEqual([{ op: "ripple_delete", input: { item_ids: [ITEM_A, ITEM_B], base: "base-1" } }]));
});

test("I and O mark a stretch and Shift+Delete removes it across the picture", async () => {
  await openEditor();
  fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyDown(document.body, { key: "i" });
  fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyDown(document.body, { key: "o" });
  fireEvent.keyDown(document.body, { key: "Delete", shiftKey: true });
  await waitFor(() => expect(edits()).toEqual([{ op: "ripple_delete", input: { from_s: 1, to_s: 3, base: "base-1" } }]));
});

test("an edit refused because the agent changed the cut reads it again and says so", async () => {
  await openEditor();
  refuse = "cut.json changed since it was read (base base-1, now base-2). Read it again with get_cut.";
  fireEvent.keyDown(document.body, { key: "s" });
  expect(await screen.findByRole("status")).toHaveProperty("textContent", expect.stringContaining("The cut was changed elsewhere"));
  expect(calls.filter((call) => call.op === "get_cut").length).toBe(2);
  // The mock refuses every op, the media bin's listing too; the edit's refusal itself is no error.
  expect(screen.queryAllByRole("alert").filter((alert) => /changed|cut\.json/.test(alert.textContent ?? ""))).toEqual([]);
});

test("Isolate voice separates the voice the first time and then plays it, with the base read after the job; once separated it only switches", async () => {
  await openEditor();
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Shot 1,/ }), { clientX: 2, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 2 }));
  });
  fireEvent.click(screen.getByRole("tab", { name: "Audio" }));
  // The job's answer moves the cut on; the voice is chosen on the cut as read after it.
  readBase = "base-3";
  fireEvent.click(screen.getByRole("switch", { name: /Isolate voice/ }));
  await waitFor(() =>
    expect(edits()).toEqual([
      // Free on this computer: no consent to a price goes with it.
      { op: "enhance_voice", input: { media: "scenes/01/shots/01/takes/take-01.mp4" } },
      { op: "update_item", input: { item_id: ITEM_A, voice: "clean", base: "base-3" } },
    ]),
  );

  fireEvent.pointerDown(screen.getByRole("button", { name: /^Shot 2,/ }), { clientX: 12, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 12 }));
  });
  fireEvent.click(screen.getByRole("switch", { name: /Isolate voice/ }));
  await waitFor(() => expect(edits().at(-1)).toEqual({ op: "update_item", input: { item_id: ITEM_B, voice: "clean", base: "base-3" } }));
  expect(edits().filter((call) => call.op === "enhance_voice").length).toBe(1);
});

test("a subtitle line: S splits it at the playhead and dragging its end retimes it, both by its index in the file", async () => {
  await openEditor();
  fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
  const line = screen.getByRole("button", { name: "Subtitle 1: 你好" });
  fireEvent.pointerDown(line, { clientX: 3, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 3 }));
  });
  fireEvent.keyDown(document.body, { key: "s" });
  await waitFor(() => expect(edits()).toEqual([{ op: "split_subtitle", input: { index: 0, at_s: 2, base: "base-1" } }]));
  // Its end edge, 2 px a second: 3 px later is 1.5 s longer, and snaps on to the cut at 5 s close by.
  fireEvent.pointerDown(line.querySelectorAll("span")[1], { clientX: 6, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 9 }));
  });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 9 }));
  });
  await waitFor(() => expect(edits().at(-1)).toEqual({ op: "update_subtitle_line", input: { index: 0, end_s: 5, base: "base-1" } }));
});

test("Ctrl-click selects across tracks, a second Ctrl-click takes one out, and Delete removes the rest in one step", async () => {
  await openEditor();
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Shot 1,/ }), { clientX: 2, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 2 }));
  });
  fireEvent.pointerDown(screen.getByRole("button", { name: "Narration Line one" }), { clientX: 60, button: 0, ctrlKey: true });
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Shot 2,/ }), { clientX: 12, button: 0, ctrlKey: true });
  expect(await screen.findByText("3 selected")).toBeTruthy();
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Shot 2,/ }), { clientX: 12, button: 0, ctrlKey: true });
  expect(await screen.findByText("2 selected")).toBeTruthy();
  fireEvent.keyDown(document.body, { key: "Delete" });
  await waitFor(() => expect(edits()).toEqual([{ op: "ripple_delete", input: { item_ids: [ITEM_A], cue_ids: [CUE], base: "base-1" } }]));
});

test("a take's sound is its own clip on the Sound track: clicking it selects the shot, and Separate audio lays it on a track of its own", async () => {
  await openEditor();
  fireEvent.pointerDown(screen.getByRole("button", { name: "Sound of Shot 2" }), { clientX: 12, button: 0 });
  // A click on its sound opens the shot's Audio tab.
  expect(screen.getByRole("tab", { name: "Audio" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(await screen.findByRole("button", { name: "Separate audio" }));
  await waitFor(() => expect(edits()).toEqual([{ op: "separate_audio", input: { item_ids: [ITEM_B], base: "base-1" } }]));
});

test("Export is one button: its dialog sends the film or the tracks zip, at the cut's size or upscaled, as the job it stands for", async () => {
  await openEditor();
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  let dialog = await screen.findByRole("dialog", { name: "Export" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Tracks (zip)" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Export" }));
  await waitFor(() => expect(edits()[0]).toEqual({ op: "assemble", input: { cut: true, target: "preview", zip: true } }));
  expect(screen.queryByRole("dialog")).toBeNull();

  await waitFor(() => expect((screen.getByRole("button", { name: "Export" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  dialog = await screen.findByRole("dialog", { name: "Export" });
  // Each upscale target shows its frame in the project's aspect; upscaling is free, on this computer.
  fireEvent.click(await within(dialog).findByRole("button", { name: /4K\s*2160×3840/ }));
  // Nothing is laid on an upscale: the dialog offers no sharpening or grain.
  expect(within(dialog).queryByRole("button", { name: /sharpen|grain/i })).toBeNull();
  // Each export chooses its upscaler and Add detail, starting at Auto without detail; Settings holds no default.
  const upscaler = within(dialog).getByRole("combobox", { name: "Upscaler" }) as HTMLSelectElement;
  expect(upscaler.value).toBe("auto");
  const addDetail = within(dialog).getByRole("combobox", { name: /Add detail/ }) as HTMLSelectElement;
  expect(addDetail.value).toBe("none");
  fireEvent.change(upscaler, { target: { value: "rtx-vsr" } });
  fireEvent.change(addDetail, { target: { value: "starlight" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Export" }));
  await waitFor(() =>
    expect(edits()[1]).toEqual({
      op: "assemble",
      input: { cut: true, target: "2160p", zip: false, upscaler: "rtx-vsr", detail: "starlight" },
    }),
  );
  expect(calls.some((call) => call.op === "get_upscaler_status")).toBe(false);
});

test("the player's frame keeps its layers' z-indices to itself, so the graded picture never covers a dialog", async () => {
  await openEditor();
  // jsdom computes no stacking order, so the frame's own stacking context (isolate) stands for it: without it the
  // graded canvas (z 999) painted over the Export dialog's scrim (z 60) and took its clicks.
  const frame = document.querySelector("video")!.parentElement!;
  expect(frame.classList).toContain("isolate");
});

test("the timeline's keys do nothing while the Export dialog is open", async () => {
  await openEditor();
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Shot 1,/ }), { clientX: 2, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 2 }));
  });
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  const radio = within(await screen.findByRole("dialog", { name: "Export" })).getByRole("button", { name: "Tracks (zip)" });
  for (const key of ["s", "Delete"]) fireEvent.keyDown(radio, { key });
  fireEvent.keyDown(radio, { key: "z", ctrlKey: true });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(edits()).toEqual([]);
});

test("with nothing selected, a look and a volume profile are chosen by name and set exact values", async () => {
  await openEditor();
  fireEvent.click(within(screen.getByRole("radiogroup", { name: "Look" })).getByRole("radio", { name: "Warm" }));
  await waitFor(() => expect(edits()[0]).toMatchObject({ op: "set_grade", input: { grade: { look: "warm" } } }));
  const volume = screen.getByRole("combobox", { name: "Volume" });
  fireEvent.change(volume, { target: { value: "youtube" } });
  await waitFor(() => expect(edits()[1]).toMatchObject({ op: "set_mix", input: { lufs: -14 } }));
  const lufs = screen.getByRole("textbox", { name: "LUFS" });
  fireEvent.change(lufs, { target: { value: "-40" } });
  fireEvent.blur(lufs);
  // Out of range is brought to the nearest value the mix allows.
  await waitFor(() => expect(edits()[2]).toMatchObject({ op: "set_mix", input: { lufs: -30 } }));
});

test("a camera finish is chosen for the film by tile, and a clip takes the film's, none or its own", async () => {
  await openEditor();
  fireEvent.click(within(screen.getByRole("radiogroup", { name: "Camera finish" })).getByRole("radio", { name: "16mm Film" }));
  await waitFor(() => expect(edits()[0]).toEqual({ op: "set_camera", input: { camera: { preset: "16mm" }, base: "base-1" } }));
  fireEvent.pointerDown(screen.getByRole("button", { name: /^Shot 1,/ }), { clientX: 2, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 2 }));
  });
  fireEvent.click(screen.getByRole("tab", { name: "Color" }));
  const own = screen.getByRole("combobox", { name: "Camera for this clip" });
  fireEvent.change(own, { target: { value: "none" } });
  await waitFor(() => expect(edits()[1]).toMatchObject({ op: "set_camera", input: { item_ids: [ITEM_A], camera: { preset: null } } }));
  fireEvent.change(own, { target: { value: "cinema" } });
  await waitFor(() => expect(edits()[2]).toMatchObject({ op: "set_camera", input: { item_ids: [ITEM_A], camera: { preset: "cinema" } } }));
});

test("a track shows once it holds something, or while media is dragged from the bin, and a clip is placed by grid, size, opacity and fade", async () => {
  await openEditor();
  expect(screen.queryByText("New layer")).toBeNull();
  expect(screen.getByText("Graphics")).toBeTruthy();
  // Nothing is on Overlay or Music, so neither takes a row until there is something to drop on it.
  expect(screen.queryByText("Overlay")).toBeNull();
  expect(screen.queryByText("Music")).toBeNull();
  const drag = (name: string, types: string[]) => fireEvent(window, Object.assign(new Event(name), { dataTransfer: { types } }));
  drag("dragstart", ["text/plain"]);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  expect(screen.queryByText("Overlay")).toBeNull();
  drag("dragstart", [DRAG_TYPE]);
  expect(await screen.findByText("Overlay")).toBeTruthy();
  expect(screen.getByText("Music")).toBeTruthy();
  drag("dragend", []);
  expect(screen.queryByText("Overlay")).toBeNull();
  const clip = screen.getByRole("button", { name: /Layer clip .*motion-01/ });
  expect(clip.getAttribute("title")).toBe("Name card");
  fireEvent.pointerDown(clip, { clientX: 2, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 2 }));
  });
  fireEvent.click(await screen.findByRole("radio", { name: "Top right" }));
  // A 40% clip against the top right corner, a small margin in.
  await waitFor(() => expect(edits()[0]).toMatchObject({ op: "update_layer_clip", input: { clip_id: "clip-1", x: 0.77, y: 0.23 } }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Fade in and out" }));
  await waitFor(() =>
    expect(edits()[1]).toMatchObject({ op: "update_layer_clip", input: { clip_id: "clip-1", fade_in_s: 0.3, fade_out_s: 0.3 } }),
  );
});

test("Split splits the selected layer clip at the playhead, not the picture", async () => {
  await openEditor();
  const clip = screen.getByRole("button", { name: /Layer clip .*motion-01/ });
  fireEvent.pointerDown(clip, { clientX: 2, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 2 }));
  });
  fireEvent.click(screen.getByRole("button", { name: /Split/ }));
  await waitFor(() => expect(edits()[0]).toMatchObject({ op: "split", input: { cue_ids: [], clip_ids: ["clip-1"] } }));
});

test("in a film with languages, the version viewed is the one whose subtitles and speech are edited", async () => {
  languages = ["en", "zh"];
  await openEditor();
  fireEvent.change(screen.getByLabelText("Language version"), { target: { value: "zh" } });
  await waitFor(() => expect((screen.getByLabelText("Language version") as HTMLSelectElement).value).toBe("zh"));
  fireEvent.pointerDown(screen.getByRole("button", { name: /你好/ }), { clientX: 2, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 2 }));
  });
  fireEvent.keyDown(document.body, { key: "Delete" });
  await waitFor(() => expect(edits()[0]).toEqual({ op: "remove_subtitle_line", input: { index: 0, language: "zh", base: "base-1" } }));
  // The picture is every version's, so its edits name none.
  fireEvent.keyDown(document.body, { key: "s" });
  await waitFor(() => expect(edits()[1]).toEqual({ op: "split", input: { at_s: 0, base: "base-1" } }));
});

test("a cue plays in every language or the one chosen for it", async () => {
  languages = ["en", "zh"];
  await openEditor();
  fireEvent.pointerDown(screen.getByRole("button", { name: /speech-01|Line one/ }), { clientX: 2, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 2 }));
  });
  fireEvent.change(await screen.findByLabelText("Language"), { target: { value: "zh" } });
  await waitFor(() => expect(edits()[0]).toEqual({ op: "update_cue", input: { cue_id: CUE, language: "zh", base: "base-1" } }));
});

test("a film without languages shows no version switch and no cue language", async () => {
  await openEditor();
  expect(screen.queryByLabelText("Language version")).toBeNull();
  fireEvent.pointerDown(screen.getByRole("button", { name: /speech-01|Line one/ }), { clientX: 2, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 2 }));
  });
  expect(await screen.findByLabelText("Note")).toBeTruthy();
  expect(screen.queryByLabelText("Language")).toBeNull();
});

test("dragging through the subtitle colour picker sends one edit, when the picker settles", async () => {
  await openEditor();
  const line = screen.getByRole("button", { name: "Subtitle 1: 你好" });
  fireEvent.pointerDown(line, { clientX: 3, button: 0 });
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 3 }));
  });
  const well = (await screen.findByLabelText("Subtitle color")) as HTMLInputElement;
  const before = edits().length;
  for (const value of ["#110000", "#220000", "#330000"]) fireEvent.input(well, { target: { value } });
  expect(edits().length).toBe(before);
  fireEvent.change(well, { target: { value: "#330000" } });
  await waitFor(() => expect(edits().length).toBe(before + 1));
  expect(JSON.stringify(edits().at(-1))).toContain("#330000");
});
