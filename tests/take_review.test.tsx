// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TakeCompare, initialCompareIds, COMPARE_MAX, type CompareTake } from "../components/ui/TakeCompare";
import { contextSegments, CONTEXT_SECONDS } from "../components/ui/ContextPlayer";
import { MediaLightbox } from "../components/ui/MediaLightbox";
import { orderTakeChains } from "../components/sequence/take-chains";
import { locationSearch } from "../components/workspace/location";
import { filmOrder } from "../components/workspace/shot-folder";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const takes: CompareTake[] = [1, 2, 3, 4, 5].map((n) => ({
  id: `t${n}`,
  src: `/t${n}.mp4`,
  thumb: null,
  label: `Take ${n}`,
  current: n === 3,
}));

describe("compare", () => {
  it("opens on the current take and the newest other, or on what was selected", () => {
    expect(initialCompareIds(takes)).toEqual(["t3", "t1"]);
    expect(initialCompareIds(takes, ["t5", "t4"])).toEqual(["t5", "t4"]);
    // One selected is not a comparison; the default stands.
    expect(initialCompareIds(takes, ["t5"])).toEqual(["t3", "t1"]);
    expect(
      initialCompareIds(
        takes,
        takes.map((take) => take.id),
      ),
    ).toHaveLength(COMPARE_MAX);
  });

  it("shows at most four takes and hears one at a time", () => {
    render(<TakeCompare takes={takes} onClose={() => {}} />);
    const videos = () => Array.from(document.querySelectorAll("video"));
    expect(videos()).toHaveLength(2);
    expect(videos().filter((video) => !video.muted)).toHaveLength(1);
    fireEvent.click(screen.getByTitle("Take 2"));
    fireEvent.click(screen.getByTitle("Take 4"));
    expect(videos()).toHaveLength(COMPARE_MAX);
    // The fifth cannot join.
    expect(screen.getByTitle("Up to 4 at once")).toHaveProperty("disabled", true);
    fireEvent.keyDown(window, { key: "2" });
    expect(videos().filter((video) => !video.muted)).toHaveLength(1);
    expect(videos()[1].muted).toBe(false);
  });

  it("pins only on an explicit click", () => {
    const onPin = vi.fn();
    render(<TakeCompare takes={takes} onClose={() => {}} onPin={onPin} />);
    expect(onPin).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByLabelText("Pin as the current take")[0]);
    expect(onPin).toHaveBeenCalledWith("t3", true);
  });
});

describe("in context", () => {
  it("plays the end of the shot before, the take whole, then the start of the shot after", () => {
    const segments = contextSegments({ src: "/b.mp4", label: "B" }, { src: "/a.mp4", label: "A" }, { src: "/c.mp4", label: "C" });
    expect(segments.map((segment) => [segment.src, segment.from, segment.span])).toEqual([
      ["/a.mp4", "tail", CONTEXT_SECONDS],
      ["/b.mp4", "start", null],
      ["/c.mp4", "start", CONTEXT_SECONDS],
    ]);
    expect(contextSegments({ src: "/b.mp4", label: "B" }, null, null)).toHaveLength(1);
  });
});

describe("lightbox triage", () => {
  it("F toggles the favorite, the strip opens another take, K plays in context", () => {
    const onToggleFavorite = vi.fn();
    const onStripPick = vi.fn();
    render(
      <MediaLightbox
        isOpen
        onClose={() => {}}
        title="Take 1"
        videoSrc="/t1.mp4"
        mediaId="t1"
        isFavorite={false}
        onToggleFavorite={onToggleFavorite}
        strip={[
          { id: "t1", thumb: null, label: "Take 1" },
          { id: "t2", thumb: null, label: "Take 2", current: true },
        ]}
        onStripPick={onStripPick}
        context={{ take: { src: "/t1.mp4", label: "Take 1" }, after: { src: "/next.mp4", label: "Next" } }}
      />,
    );
    fireEvent.keyDown(window, { key: "f" });
    expect(onToggleFavorite).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Take 2" }));
    expect(onStripPick).toHaveBeenCalledWith("t2");
    expect(document.querySelectorAll("video")).toHaveLength(1);
    fireEvent.keyDown(window, { key: "k" });
    expect(Array.from(document.querySelectorAll("video")).map((video) => video.getAttribute("src"))).toEqual(["/t1.mp4", "/next.mp4"]);
  });
});

describe("lightbox history branches", () => {
  it("names the version each step was made from and nests it under that version", () => {
    // Two face fixes of one base, and an upscale of the older fix: a branch, not a line.
    const takes = [
      { id: "base", title: "Take 01" },
      { id: "fix-new", title: "Take 03", parent_generation_id: "base" },
      { id: "fix-old", title: "Take 02", parent_generation_id: "base" },
      { id: "up", title: "Upscaled 06", parent_generation_id: "fix-old" },
    ];
    const history = orderTakeChains(takes).map(({ item, step, parentId }) => ({
      id: item.id,
      step,
      parentId,
      kindLabel: item.id,
      title: item.title,
      thumb: null,
    }));
    expect(history.map((entry) => entry.id)).toEqual(["base", "fix-new", "fix-old", "up"]);
    render(<MediaLightbox isOpen onClose={() => {}} title="Upscaled 06" videoSrc="/up.mp4" mediaId="up" history={history} />);

    const card = (name: string) => screen.getByText(name, { selector: "div" }).closest("[data-history-depth]")!;
    expect(card("Upscaled 06").textContent).toContain("From Take 02");
    expect(card("Take 03").textContent).toContain("From Take 01");
    expect(card("Take 01").textContent).not.toContain("From");
    expect(["Take 01", "Take 03", "Take 02", "Upscaled 06"].map((name) => card(name).getAttribute("data-history-depth"))).toEqual([
      "0",
      "1",
      "1",
      "2",
    ]);
  });

  it("opens a long history on the version being shown, in the panel and the header strip", () => {
    // jsdom has no layout, so the scroll itself is unobservable: assert which elements were asked to come into view.
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      const history = Array.from({ length: 20 }, (_, i) => ({
        id: `v${i + 1}`,
        step: i + 1,
        parentId: i ? `v${i}` : null,
        kindLabel: "Edit",
        title: `Take ${i + 1}`,
        thumb: null,
      }));
      render(<MediaLightbox isOpen onClose={() => {}} title="Take 18" videoSrc="/v18.mp4" mediaId="v18" history={history} />);
      const targets = scrolled.filter((el) => el.getAttribute("aria-current") === "true");
      expect(targets).toHaveLength(2);
      expect(targets.every((el) => el.textContent?.includes("18") || el.getAttribute("title")?.includes("Take 18"))).toBe(true);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});

describe("workspace location", () => {
  it("names the tab and only the selection that belongs to it", () => {
    expect(locationSearch({ tab: "scenes", scene: "s1", shot: "h1", asset: "a1" })).toBe("?tab=scenes&scene=s1&shot=h1");
    expect(locationSearch({ tab: "characters", scene: "s1", shot: null, asset: "a1" })).toBe("?tab=characters&asset=a1");
    expect(locationSearch({ tab: "assembly", scene: "s1", shot: "h1", asset: null })).toBe("?tab=assembly");
  });

  it("orders shots by scene order, then shot order", () => {
    const scenes = [
      { id: "b", order_index: 1 },
      { id: "a", order_index: 0 },
    ];
    const shots = [
      { id: "b1", scene_id: "b", order_index: 0 },
      { id: "a2", scene_id: "a", order_index: 1 },
      { id: "a1", scene_id: "a", order_index: 0 },
      { id: "loose", scene_id: null, order_index: 0 },
    ];
    expect(filmOrder(scenes, shots).map((shot) => shot.id)).toEqual(["a1", "a2", "b1"]);
  });
});
