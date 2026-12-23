// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { NavigationRail, SectionTabs } from "../components/workspace/NavigationRail";
import { MediaLightbox } from "../components/ui/MediaLightbox";
import { Dialog } from "../components/ui/Dialog";
import { SceneDetailView } from "../components/workspace/SceneDetailView";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Workspace rail", () => {
  const names = () => screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));

  it("is five entries in the order a film is made, each lit for every tab it holds", () => {
    const view = render(React.createElement(NavigationRail, { activeTab: "scenes", onSelect: () => {} }));
    expect(names()).toEqual(["Script", "Scenes", "Cast & places", "Assembly", "Library"]);
    for (const [tab, entry] of [
      ["objects", "Cast & places"],
      ["audio", "Library"],
      ["assembly", "Assembly"],
    ] as const) {
      view.rerender(React.createElement(NavigationRail, { activeTab: tab, onSelect: () => {} }));
      expect(
        screen
          .getAllByRole("button")
          .filter((button) => button.getAttribute("aria-current"))
          .map((button) => button.getAttribute("aria-label")),
      ).toEqual([entry]);
    }
  });

  it("opens an entry on its first tab, then on the one last seen in it, and hands back the open one to return to its first page", () => {
    const onSelect = vi.fn();
    const at = (activeTab: any) => React.createElement(NavigationRail, { activeTab, onSelect });
    const view = render(at("scenes"));
    fireEvent.click(screen.getByLabelText("Library"));
    expect(onSelect).toHaveBeenLastCalledWith("videos");
    view.rerender(at("audio"));
    view.rerender(at("script"));
    fireEvent.click(screen.getByLabelText("Library"));
    expect(onSelect).toHaveBeenLastCalledWith("audio");
    fireEvent.click(screen.getByLabelText("Script"));
    expect(onSelect).toHaveBeenLastCalledWith("script");
  });

  it("heads a page with its section's tabs and their totals", () => {
    const onSelect = vi.fn();
    render(
      React.createElement(SectionTabs, {
        activeTab: "locations",
        counts: { characters: 4, locations: 2, objects: 0, videos: 9 },
        onSelect,
      }),
    );
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Characters4", "Locations2", "Objects"]);
    expect(screen.getByRole("heading").textContent).toBe("Locations2");
    fireEvent.click(screen.getByRole("button", { name: "Characters" }));
    expect(onSelect).toHaveBeenCalledWith("characters");
  });
});

describe("Scene drill-down", () => {
  it("shows the take of each shot, else its storyboard, so a drawn shot is never blank", () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    // Cards load media when scrolled into view; without an observer they load at once.
    vi.stubGlobal("IntersectionObserver", undefined);
    const shot = (n: number, extra: Record<string, unknown>) => ({
      id: `shot-${n}`,
      scene_id: "scene-1",
      order_index: n,
      shot_number: n,
      scene_number: 1,
      description: `Shot ${n}`,
      duration_s: 3,
      intent: {},
      attachments: [],
      ...extra,
    });
    const { container } = render(
      React.createElement(SceneDetailView, {
        projectId: "p",
        aspectRatio: "9:16",
        allAssets: [],
        selectedShotId: null,
        scene: { id: "scene-1", name: "Dawn", description: "" },
        shots: [
          // Stored paths as the server sends them (src/server/project-fs/adapter.ts).
          shot(1, {
            opening_storyboard: {
              id: "sb",
              file_path: "/project-media/p/scenes/01/shots/01/storyboards/opening-01.png",
              is_favorite: false,
            },
          }),
          shot(2, {
            opening_storyboard: {
              id: "sb2",
              file_path: "/project-media/p/scenes/01/shots/02/storyboards/opening-01.png",
              is_favorite: false,
            },
            current_take: { id: "t", file_path: "/project-media/p/scenes/01/shots/02/takes/take-01.mp4", thumb_path: null },
          }),
        ],
        onOpenShot: vi.fn(),
        onGenerateShot: vi.fn(),
        onBack: vi.fn(),
        onRefresh: vi.fn(),
      } as any),
    );
    // Stills go through the image optimiser, whose URL encodes the path.
    const sources = [...container.querySelectorAll("img, video")].map((el) => decodeURIComponent(el.getAttribute("src") ?? ""));
    expect(sources.some((src) => src.includes("/api/project-media/p/scenes/01/shots/01/storyboards/opening-01.png"))).toBe(true);
    expect(sources.some((src) => src.startsWith("/api/project-media/p/scenes/01/shots/02/takes/take-01.mp4"))).toBe(true);
    // A shot with a take shows the take, not its storyboard.
    expect(sources.some((src) => src.includes("shots/02/storyboards"))).toBe(false);
  });
});

describe("MediaLightbox sidecar metadata", () => {
  it("renders sidecar fields including provider/model, cost, seed, and request ID with copy", async () => {
    const info = {
      filename: "take-01.mp4",
      provider: "modal",
      model: "Wan 2.1",
      prompt: "A cinematic establishing shot of the castle",
      seed: 42,
      resolution: "1280x720",
      duration_s: 5,
      cost: { usd: 0.0425, basis: "measured" },
      request_id: "req-modal-12345",
      origin: "valryn",
      job_origin: "Agent",
    };

    render(
      React.createElement(MediaLightbox, {
        isOpen: true,
        onClose: () => {},
        title: "take-01.mp4",
        videoSrc: "/test.mp4",
        info,
      }),
    );

    // The details sit in the panel beside the media; nothing to open first.
    expect(screen.getByText("modal · Wan 2.1")).toBeTruthy();
    expect(screen.getByText("Agent")).toBeTruthy();
    expect(screen.getByText("$0.0425 · measured")).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
    expect(screen.getByText("1280x720")).toBeTruthy();
    expect(screen.getByText("5s")).toBeTruthy();
    expect(screen.getByText("req-modal-12345")).toBeTruthy();
    expect(screen.getByText("A cinematic establishing shot of the castle")).toBeTruthy();
  });

  it("shows the generation record, not the caller prompt, once a media id is given", async () => {
    const record = {
      id: "take-1",
      kind: "video",
      name: "Take",
      file_path: "/data/assets/p/take.mp4",
      origin: "generated",
      created_at: null,
      width: 1280,
      height: 720,
      duration_s: 5,
      prompt: "the prompt that was rendered",
      provider: "fal",
      model: "seedance",
      seed: 9,
      cost: null,
      request_id: null,
      frames: { start: { id: "kf", kind: "image", name: "Opening frame", file_path: "/data/assets/p/kf.png", status: "ok" }, end: null },
      references: [{ id: null, kind: "image", name: "Mother", file_path: "/data/assets/p/m.png", status: "changed" }],
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ record }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(
        React.createElement(MediaLightbox, {
          isOpen: true,
          onClose: () => {},
          title: "Take",
          videoSrc: "/t.mp4",
          projectId: "p",
          mediaId: "take-1",
          info: { prompt: "the shot description today" },
        }),
      );
      expect(await screen.findByText("the prompt that was rendered")).toBeTruthy();
      expect(screen.queryByText("the shot description today")).toBeNull();
      expect(fetchMock).toHaveBeenCalledWith("/api/projects/p/media/take-1");
      expect(screen.getByText("Frames")).toBeTruthy();
      expect(screen.getByText("Mother")).toBeTruthy();
      expect(screen.getByText("Changed")).toBeTruthy();
      expect(screen.getByText("Estimate unavailable")).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hides frames, references and prompt for an upload", async () => {
    const record = {
      id: "u",
      kind: "image",
      name: "Upload",
      file_path: "/data/assets/p/u.png",
      origin: "uploaded",
      created_at: null,
      width: null,
      height: null,
      duration_s: null,
      prompt: null,
      provider: null,
      model: null,
      seed: null,
      request_id: null,
      frames: { start: null, end: null },
      references: [],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ record }), { status: 200 })),
    );
    try {
      render(
        React.createElement(MediaLightbox, {
          isOpen: true,
          onClose: () => {},
          title: "Upload",
          imgSrc: "/u.png",
          projectId: "p",
          mediaId: "u",
          info: { prompt: "not a prompt" },
        }),
      );
      expect(await screen.findByText("Uploaded")).toBeTruthy();
      expect(screen.queryByText("Prompt")).toBeNull();
      expect(screen.queryByText("References")).toBeNull();
      expect(screen.queryByText("Frames")).toBeNull();
      expect(screen.queryByText("not a prompt")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Dialog", () => {
  it("is a named modal dialog that keeps a field's own focus, closes on Escape and hands focus back", () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    const onClose = vi.fn();
    const view = render(
      React.createElement(Dialog, {
        label: "Delete Scene?",
        onClose,
        children: [
          React.createElement("button", { key: "confirm", type: "button" }, "Confirm"),
          React.createElement("button", { key: "cancel", type: "button", autoFocus: true }, "Cancel"),
        ],
      }),
    );
    const dialog = screen.getByRole("dialog", { name: "Delete Scene?" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement?.textContent).toBe("Cancel");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
