// @vitest-environment happy-dom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { MediaCard } from "../components/ui/MediaCard";
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("defers offscreen previews and uses a poster until video hover", () => {
  let intersect: (entries: Array<{ isIntersecting: boolean }>) => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof intersect) {
        intersect = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const view = render(<MediaCard title="Video" videoSrc="/take.mp4" thumbSrc="/poster.jpg" videoHoverPlay />);
  expect(view.container.querySelector("img")).toBeNull();
  expect(view.container.querySelector("video")).toBeNull();
  act(() => intersect([{ isIntersecting: true }]));
  expect(view.container.querySelector("img")).not.toBeNull();
  expect(view.container.querySelector("video")).toBeNull();
  fireEvent.mouseEnter(view.container.firstElementChild!);
  expect(view.container.querySelector("video")).not.toBeNull();
  fireEvent.mouseLeave(view.container.firstElementChild!);
  expect(view.container.querySelector("video")).toBeNull();
  // Scrolling away keeps the loaded poster, so scrolling back shows it at once.
  act(() => intersect([{ isIntersecting: false }]));
  expect(view.container.querySelector("img")).not.toBeNull();
});
it("draws the options menu on the page, where the card cannot clip it, and closes it on a scroll", () => {
  const remove = vi.fn();
  const items = [{ label: "Download" }, { label: "Delete stack", tone: "danger" as const, onClick: remove }];
  const view = render(<MediaCard title="Take" imgSrc="/a.png" menuItems={items} />);
  const card = view.container.firstElementChild!;
  const button = view.getByRole("button", { name: "Options" });
  fireEvent.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(card.contains(view.getByText("Delete stack"))).toBe(false);
  // A press inside the menu is not a press outside the card's button.
  fireEvent.mouseDown(view.getByText("Delete stack"));
  fireEvent.click(view.getByText("Delete stack"));
  expect(remove).toHaveBeenCalledOnce();
  expect(view.queryByText("Delete stack")).toBeNull();
  fireEvent.click(button);
  fireEvent.scroll(window);
  expect(view.queryByText("Delete stack")).toBeNull();
});

it("lifts the loading veil once a hovered take plays, even if its poster never arrived", () => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        queueMicrotask(() => act(() => callback([{ isIntersecting: true }])));
      }
      observe() {}
      disconnect() {}
    },
  );
  const view = render(<MediaCard title="Take" videoSrc="/take.mp4" thumbSrc="/poster.jpg" videoHoverPlay />);
  return Promise.resolve().then(() => {
    fireEvent.mouseEnter(view.container.firstElementChild!);
    expect(view.container.querySelector("[data-loading]")).not.toBeNull();
    fireEvent.loadedData(view.container.querySelector("video")!);
    expect(view.container.querySelector("[data-loading]")).toBeNull();
  });
});
