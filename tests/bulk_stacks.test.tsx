// @vitest-environment happy-dom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ImagesView } from "../components/assets/ImagesView";
import { VideosView } from "../components/sequence/VideosView";

/*
  Bulk mode only adds checkboxes: a stack stays one card, a tick takes all of
  it, and what is about to be deleted is counted in files.
*/
const file = (id: string, parent: string | null) => ({
  id,
  name: id,
  asset_id: null,
  shot_id: "s1",
  role: "view",
  label: null,
  prompt_mode: parent ? "upscale" : null,
  parent_generation_id: parent,
  parent_image_id: parent,
  parent_name: parent,
  file_path: `/project-media/p/unassigned/${id}.mp4`,
  created_at: "2026-01-01T00:00:00Z",
});
// Newest first, as the lists arrive: one stack of three, then two files of their own.
const ROWS = [file("fixed", "upscaled"), file("upscaled", "first"), file("second", null), file("first", null), file("third", null)];
let trashed: string[][];
beforeEach(() => {
  trashed = [];
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener() {}
      close() {}
      onmessage = null;
      onerror = null;
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname } = new URL(String(url), "http://localhost");
      if (pathname.endsWith("/ops/delete_media")) {
        const ids = JSON.parse(String(init?.body)).media_ids;
        trashed.push(ids);
        return Response.json({ deleted: ids, results: ids.map((id: string) => ({ media_id: id, deleted: true })) });
      }
      if (pathname.endsWith("/images")) return Response.json({ images: ROWS, total: 3, counts: {} });
      if (pathname.endsWith("/videos")) return Response.json({ videos: ROWS, total: 3 });
      return Response.json({});
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = async (view: React.ComponentType<any>, props = {}) => {
  render(
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      React.createElement(view, { projectId: "p", allAssets: [], shots: [], scenes: [], onRefresh: () => {}, ...props }),
    ),
  );
  // A shot opens on its storyboard until it has a take of its own.
  if ("focusShotId" in props)
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Videos" }).at(-1)!);
    });
  await screen.findByText("fixed");
};
const cards = () => ["fixed", "upscaled", "first", "second", "third"].filter((name) => screen.queryByText(name));
const press = async (name: string | RegExp, root = screen as Pick<typeof screen, "getByRole">) => {
  await act(async () => {
    fireEvent.click(root.getByRole("button", { name }));
  });
};

it.each([
  ["images", ImagesView],
  ["videos", VideosView],
] as const)("keeps %s stacked in Bulk mode, and deletes every version of a ticked stack", async (_, view) => {
  await show(view as React.ComponentType<any>);
  expect(cards()).toEqual(["fixed", "second", "third"]);
  await press("Bulk mode");
  expect(cards()).toEqual(["fixed", "second", "third"]);
  await press("Select all");
  expect(screen.getByText(/^3 of 3 /)).toBeTruthy();
  await press("Clear selection");
  await act(async () => {
    fireEvent.click(screen.getByText("fixed"));
  });
  expect(screen.getByText(/^1 of 3 /)).toBeTruthy();
  await press("Delete selected (1)");
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(/every version of what you selected/).textContent).toMatch(/^3 files/);
  await press("Delete selected (3)", dialog);
  expect(trashed.map((ids) => [...ids].sort())).toEqual([["first", "fixed", "upscaled"]]);
});

it("compares the ticked stacks by their front version, and one ticked alone by its own versions", async () => {
  await show(VideosView as React.ComponentType<any>, { focusShotId: "s1", onClearFocusShot: () => {} });
  const compared = async () => {
    await press("Compare");
    const names = [...new Set((screen.getByRole("dialog").textContent ?? "").match(/fixed|upscaled|first|second|third/g))].sort();
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    return names;
  };
  await press("Bulk mode");
  await act(async () => {
    fireEvent.click(screen.getByText("fixed"));
  });
  expect(await compared()).toEqual(["first", "fixed", "upscaled"]);
  await act(async () => {
    fireEvent.click(screen.getByText("second"));
  });
  expect(await compared()).toEqual(["fixed", "second", "third"]);
});

it("says how many files Delete stack takes, and offers no video picker on a shot's Audio tab", async () => {
  await show(VideosView as React.ComponentType<any>, { focusShotId: "s1", onClearFocusShot: () => {} });
  const tab = (name: string) => act(async () => void fireEvent.click(screen.getAllByRole("button", { name }).at(-1)!));
  expect(screen.queryByRole("button", { name: "Add" })).not.toBeNull();
  await tab("Audio");
  expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
  await tab("Videos");
  await act(async () => {
    fireEvent.click(screen.getAllByRole("button", { name: "Options" })[0]);
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Delete stack (3)"));
  });
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(/^3 files/)).toBeTruthy();
  await press("Delete (3)", dialog);
  expect(trashed.map((ids) => [...ids].sort())).toEqual([["first", "fixed", "upscaled"]]);
});
