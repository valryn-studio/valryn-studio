// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { TimelinePanel } from "../components/workspace/editor/TimelinePanel";
import type { Timeline } from "../components/workspace/editor/model";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test("a long cut fetches waveforms only for the sounds in or beside the view, and more as it scrolls", async () => {
  const fetched: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: any) => { fetched.push(String(url)); return new Response(JSON.stringify({ rate: 50, peaks: [] })); }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ clearRect() {}, fillRect() {}, drawImage() {} } as any);
  // The view shows 10 s at 100 px/s, beside the 92 px track labels.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1092);
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { run(0); return 1; });

  const cues = Array.from({ length: 30 }, (_, index) => ({
    id: `c${index}`, kind: "narration" as const, path: `cut/audio/line-${index}.wav`, start_s: index * 10, play_s: 10, file_duration_s: 10,
    sound: { path: `cut/audio/line-${index}.wav` }, mix: { gain_db: 0, fade_in_s: 0, fade_out_s: 0 },
  }));
  const timeline = { fps: 24, total_s: 300, items: [], scenes: [], layers: [], cues, subtitles: null } as unknown as Timeline;
  const clock = { time: 0, subscribe: () => () => {}, seek() {} } as any;
  const { container } = render(React.createElement(TimelinePanel, { projectId: "p", timeline, clock, zoom: 100, selection: null, snapping: false,
    marks: { in: null, out: null }, onSelect() {}, onEdit() {}, onZoom() {} }));
  await act(async () => {});

  const lines = () => fetched.map((url) => decodeURIComponent(url).match(/line-(\d+)/)![1]).sort((a, b) => +a - +b);
  // In view (0-10 s) and one view either side: lines 0, 1 and 2, not the other 27.
  expect(lines()).toEqual(["0", "1", "2"]);

  const view = container.querySelector(".overflow-auto") as HTMLElement;
  view.scrollLeft = 5000;
  await act(async () => { view.dispatchEvent(new Event("scroll")); });
  // Now 50-60 s, with 40-70 s around it: lines 3 to 7 join; the ones fetched stay cached.
  expect(lines()).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
});
