// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CardWaveform } from "../components/ui/CardWaveform";
import { Dialog } from "../components/ui/Dialog";
import { waveBars } from "../components/ui/peaks";
import { placeThumb } from "../components/workspace/places";
import { isStaleCheck } from "../components/settings/shared";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("an audio card's picture", () => {
  it("is the file's own sound: its loudest moment full height, silence flat", () => {
    expect(waveBars([0, 0.25, 1, 0], 4)).toEqual([0, 0.5, 1, 0]);
    expect(waveBars([0, 0, 0], 2)).toEqual([0, 0]);
    expect(waveBars([], 2)).toEqual([0, 0]);
  });

  it("differs between two files, and waits flat until one is measured", async () => {
    global.fetch = vi.fn(
      async (url: any) =>
        new Response(JSON.stringify({ rate: 10, peaks: String(url).includes("loud") ? [1, 0, 1, 0] : [0, 1, 0, 0] }), { status: 200 }),
    ) as never;
    const { container } = render(
      <>
        <CardWaveform src="/loud.wav" shown playing={false} />
        <CardWaveform src="/soft.wav" shown playing={false} />
        <CardWaveform src="/far.wav" shown={false} playing={false} />
      </>,
    );
    await waitFor(() => expect(container.querySelectorAll('[data-waveform="measured"]')).toHaveLength(2));
    const [loud, soft] = [...container.querySelectorAll("svg")].map((svg) => svg.innerHTML);
    expect(loud).not.toBe(soft);
    // A card off screen asks for nothing.
    expect(container.querySelectorAll('[data-waveform="pending"]')).toHaveLength(1);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("the picture of a place", () => {
  const shots = [
    { id: "bare", scene_id: "s1" },
    { id: "drawn", scene_id: "s1", opening_storyboard: { file_path: "/project-media/p/board.png" } },
    {
      id: "taken",
      scene_id: "s2",
      current_take: { file_path: "/project-media/p/take.mp4", thumb_path: "/project-media/p/take.jpg" },
      opening_storyboard: { file_path: "/project-media/p/other.png" },
    },
  ];
  const assets = [{ id: "mira", primary_thumb_path: "/project-media/p/mira.png" }];
  const of = (kind: "shot" | "scene" | "asset", id: string) => placeThumb({ kind, id }, { shots, assets });

  it("is a shot's take, else its storyboard; a scene's first; a reference's still", () => {
    expect(of("shot", "taken")).toContain("take.jpg");
    expect(of("shot", "drawn")).toContain("board.png");
    expect(of("shot", "bare")).toBeNull();
    expect(of("scene", "s1")).toContain("board.png");
    expect(of("asset", "mira")).toContain("mira.png");
    expect(of("asset", "gone")).toBeNull();
  });
});

it("a passed check older than a day is stale, and SQLite's times are UTC", () => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  expect(isStaleCheck(ago(1))).toBe(false);
  expect(isStaleCheck(ago(25))).toBe(true);
  expect(isStaleCheck(null)).toBe(true);
  expect(isStaleCheck(ago(23.9).slice(0, 19).replace("T", " "))).toBe(false);
});

it("a dialog marks the Escape that closed it, so nothing under it closes too", () => {
  const close = vi.fn();
  const under = vi.fn();
  const listen = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) under();
  };
  window.addEventListener("keydown", listen);
  try {
    render(
      <Dialog label="Go to" onClose={close}>
        <input aria-label="Search" />
      </Dialog>,
    );
    act(() => {
      fireEvent.keyDown(screen.getByLabelText("Search"), { key: "Escape" });
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(under).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", listen);
  }
});
