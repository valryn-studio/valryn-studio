// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { TimelinePanel } from "../components/workspace/editor/TimelinePanel";
import { dropDrawings, holdDrawings, peaksOf } from "../components/ui/peaks";
import type { Timeline } from "../components/workspace/editor/model";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("a long cut fetches waveforms only for the sounds in or beside the view, and more as it scrolls", async () => {
  const fetched: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: any) => {
      fetched.push(String(url));
      return new Response(JSON.stringify({ rate: 50, peaks: [] }));
    }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ clearRect() {}, fillRect() {}, drawImage() {} } as any);
  // The view shows 10 s at 100 px/s, beside the 92 px track labels.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1092);
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    run(0);
    return 1;
  });

  const cues = Array.from({ length: 30 }, (_, index) => ({
    id: `c${index}`,
    kind: "narration" as const,
    path: `cut/audio/line-${index}.wav`,
    start_s: index * 10,
    play_s: 10,
    file_duration_s: 10,
    sound: { path: `cut/audio/line-${index}.wav` },
    mix: { gain_db: 0, fade_in_s: 0, fade_out_s: 0 },
  }));
  const timeline = { fps: 24, total_s: 300, items: [], scenes: [], layers: [], cues, subtitles: null } as unknown as Timeline;
  const clock = { time: 0, subscribe: () => () => {}, seek() {} } as any;
  const { container } = render(
    React.createElement(TimelinePanel, {
      projectId: "p",
      timeline,
      clock,
      zoom: 100,
      selection: null,
      snapping: false,
      marks: { in: null, out: null },
      onSelect() {},
      onEdit() {},
      onZoom() {},
    }),
  );
  await act(async () => {});

  const lines = () => fetched.map((url) => decodeURIComponent(url).match(/line-(\d+)/)![1]).sort((a, b) => +a - +b);
  // In view (0-10 s) and one view either side: lines 0, 1 and 2, not the other 27.
  expect(lines()).toEqual(["0", "1", "2"]);

  const view = container.querySelector(".overflow-auto") as HTMLElement;
  view.scrollLeft = 5000;
  await act(async () => {
    view.dispatchEvent(new Event("scroll"));
  });
  // Now 50-60 s, with 40-70 s around it: lines 3 to 7 join; the ones fetched stay cached.
  expect(lines()).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
});

function cueTimeline(name: string, count = 1) {
  const cues = Array.from({ length: count }, (_, index) => ({
    id: `c${index}`,
    kind: "narration" as const,
    path: `cut/audio/${name}-${index}.wav`,
    start_s: index * 10,
    play_s: 10,
    file_duration_s: 10,
    sound: { path: `cut/audio/${name}-${index}.wav` },
    mix: { gain_db: 0, fade_in_s: 0, fade_out_s: 0 },
  }));
  return { fps: 24, total_s: 10 * count, items: [], scenes: [], layers: [], cues, subtitles: null } as unknown as Timeline;
}
function mount(timeline: Timeline, handlers: Partial<Record<"onSelect" | "onEdit" | "onZoom", (...args: any[]) => void>> = {}) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ clearRect() {}, fillRect() {}, drawImage() {} } as any);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1092);
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    run(0);
    return 1;
  });
  const clock = { time: 0, subscribe: () => () => {}, seek() {} } as any;
  return render(
    React.createElement(TimelinePanel, {
      projectId: "p",
      timeline,
      clock,
      zoom: 100,
      selection: null,
      snapping: false,
      marks: { in: null, out: null },
      onSelect: handlers.onSelect ?? (() => {}),
      onEdit: handlers.onEdit ?? (() => {}),
      onZoom: handlers.onZoom ?? (() => {}),
    }),
  );
}

test("Enter on a focused clip selects it, as a click does", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ rate: 50, peaks: [] }))),
  );
  const onSelect = vi.fn();
  const { container } = mount(cueTimeline("enter"), { onSelect });
  await act(async () => {});
  const cue = container.querySelector('[role="button"][tabindex="0"]') as HTMLElement;
  await act(async () => {
    cue.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(onSelect).toHaveBeenCalledWith({ kind: "cue", ids: ["c0"] });
});

test("a cancelled pointer drops a drag without sending an edit", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ rate: 50, peaks: [] }))),
  );
  const onEdit = vi.fn();
  const { container } = mount(cueTimeline("cancel"), { onEdit });
  await act(async () => {});
  const cue = container.querySelector('[role="button"][tabindex="0"]') as HTMLElement;
  await act(async () => {
    cue.dispatchEvent(new PointerEvent("pointerdown", { clientX: 200, button: 0, bubbles: true }));
  });
  await act(async () => {
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 400 }));
  });
  await act(async () => {
    window.dispatchEvent(new PointerEvent("pointercancel"));
  });
  await act(async () => {
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 400 }));
  });
  expect(onEdit).not.toHaveBeenCalled();
});

test("Ctrl+wheel zooms the timeline and keeps the page from zooming", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ rate: 50, peaks: [] }))),
  );
  const onZoom = vi.fn();
  const { container } = mount(cueTimeline("wheel"), { onZoom });
  await act(async () => {});
  const view = container.querySelector(".overflow-auto") as HTMLElement;
  // happy-dom's WheelEvent drops ctrlKey, so the fields are set on the event directly.
  const wheel = Object.assign(new Event("wheel", { bubbles: true, cancelable: true }), {
    deltaY: -100,
    ctrlKey: true,
    metaKey: false,
    clientX: 300,
  });
  await act(async () => {
    view.dispatchEvent(wheel);
  });
  expect(onZoom).toHaveBeenCalledTimes(1);
  expect(onZoom.mock.calls[0][0]).toBeCloseTo(120);
  expect(wheel.defaultPrevented).toBe(true);
});

test("a waveform that failed to load is asked for again the next time it is drawn", async () => {
  let fail = true;
  const fetched: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: any) => {
      fetched.push(String(url));
      return fail ? new Response("", { status: 404 }) : new Response(JSON.stringify({ rate: 50, peaks: [] }));
    }),
  );
  const first = mount(cueTimeline("again"));
  await act(async () => {});
  first.unmount();
  fail = false;
  mount(cueTimeline("again"));
  await act(async () => {});
  expect(fetched.filter((url) => url.includes("again-0"))).toHaveLength(2);
});

test("a long cut's drawings load two at a time, wait while held, and are asked for again once dropped", async () => {
  const asked: string[] = [];
  const answers: Array<() => void> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: any) => {
      asked.push(String(url));
      return new Promise((resolve) => answers.push(() => resolve(new Response(JSON.stringify({ rate: 50, peaks: [] })))));
    }),
  );
  const drawn = ["a", "b", "c", "d", "e"].map((name) => peaksOf(`turn-${name}`));
  expect(asked).toEqual(["turn-a", "turn-b"]);
  await act(async () => answers[0]());
  expect(asked).toEqual(["turn-a", "turn-b", "turn-c"]);

  holdDrawings(true);
  await act(async () => answers[1]());
  await act(async () => answers[2]());
  expect(asked.length).toBe(3);
  holdDrawings(false);
  expect(asked).toEqual(["turn-a", "turn-b", "turn-c", "turn-d", "turn-e"]);

  const left = peaksOf("turn-f");
  dropDrawings();
  expect(await left).toBeNull();
  await act(async () => answers.slice(3).forEach((answer) => answer()));
  await Promise.all(drawn);
  void peaksOf("turn-f");
  expect(asked.at(-1)).toBe("turn-f");
  await act(async () => answers.at(-1)!());
});
