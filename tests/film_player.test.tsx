// @vitest-environment happy-dom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FilmPlayer } from "../components/ui/FilmPlayer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("plays, seeks and mutes the film with its own controls, and hands the video to its caller", () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const ref = React.createRef<HTMLVideoElement>();
  render(<FilmPlayer ref={ref} src="/film.mp4" />);
  const video = ref.current!;
  expect(video.hasAttribute("controls")).toBe(false);
  Object.defineProperty(video, "duration", { value: 90, configurable: true });
  fireEvent(video, new Event("loadedmetadata"));
  expect(screen.getByText("0:00 / 1:30")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  expect(play).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByRole("slider", { name: "Position" }), { target: { value: "65" } });
  expect(video.currentTime).toBe(65);
  fireEvent.click(screen.getByRole("button", { name: "Mute" }));
  expect(video.muted).toBe(true);
});

it("steps a frame or a second and plays from the keyboard, leaving fields, dialogs and other players their keys", () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const ref = React.createRef<HTMLVideoElement>();
  const page = (keys: boolean, dialog = false) => (
    <>
      <FilmPlayer ref={ref} src="/film.mp4" keys={keys} />
      <textarea aria-label="Note" />
      <input type="checkbox" aria-label="Tick" />
      {dialog && <div role="dialog" />}
    </>
  );
  const view = render(page(true));
  const video = ref.current!;
  Object.defineProperty(video, "duration", { value: 90, configurable: true });
  video.currentTime = 10;
  const press = (key: string, more = {}, on: Element = document.body) => fireEvent.keyDown(on, { key, ...more });

  press("ArrowRight");
  expect(video.currentTime).toBeCloseTo(10 + 1 / 24);
  expect(pause).toHaveBeenCalled();
  press("ArrowLeft");
  press("ArrowLeft", { shiftKey: true });
  expect(video.currentTime).toBeCloseTo(9);
  // The position bar would otherwise move by its own step.
  expect(press("ArrowRight", { shiftKey: true }, screen.getByRole("slider", { name: "Position" }))).toBe(false);
  expect(video.currentTime).toBeCloseTo(10);
  press(" ");
  press(" ", { repeat: true });
  expect(play).toHaveBeenCalledOnce();

  video.currentTime = 0.5;
  press("ArrowLeft", { shiftKey: true });
  expect(video.currentTime).toBe(0);
  video.currentTime = 89.5;
  press("ArrowRight", { shiftKey: true });
  expect(video.currentTime).toBe(90);

  video.currentTime = 10;
  press("ArrowRight", {}, screen.getByRole("textbox"));
  press("ArrowRight", {}, screen.getByRole("slider", { name: "Volume" }));
  press("ArrowLeft", { altKey: true });
  press(" ", {}, screen.getByRole("checkbox"));
  view.rerender(page(true, true));
  press("ArrowRight");
  view.rerender(page(false));
  press("ArrowRight");
  press(" ");
  expect(video.currentTime).toBe(10);
  expect(play).toHaveBeenCalledOnce();
});
