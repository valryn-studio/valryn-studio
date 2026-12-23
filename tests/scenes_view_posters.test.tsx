// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ScenesView } from "../components/workspace/ScenesView";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("scene cards are posters until hovered, so a long film's Scenes page loads no video", () => {
  const scenes = Array.from({ length: 3 }, (_, index) => ({ id: `s${index}`, name: `Act ${index + 1}`, description: "" }));
  const shots = scenes.map((scene, index) => ({
    id: `shot${index}`,
    scene_id: scene.id,
    current_take: { file_path: `/project-media/p/shots/take-${index}.mp4`, thumb_path: null },
  }));
  const { container } = render(
    React.createElement(ScenesView, { projectId: "p", scenes, shots, allAssets: [], onRefresh() {}, onOpenScene() {} } as any),
  );

  expect(container.querySelectorAll("video")).toHaveLength(0);
  // With no stored poster, the server's poster of the take.
  expect(screen.getByAltText("Act 1").getAttribute("src")).toBe("/api/project-media/p/shots/take-0.mp4?thumbnail=1");
  expect(screen.getByAltText("Act 1").getAttribute("loading")).toBe("lazy");

  // The hovered card alone plays its take.
  fireEvent.mouseEnter(screen.getByAltText("Act 2").closest('[draggable="true"]')!);
  const videos = container.querySelectorAll("video");
  expect(videos).toHaveLength(1);
  expect(videos[0].getAttribute("src")).toContain("take-1.mp4");
  // Small cards are offered here as in the libraries.
  expect(screen.getByRole("group", { name: "Card size" })).toBeTruthy();
});
