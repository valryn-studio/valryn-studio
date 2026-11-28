// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MediaBin } from "../components/workspace/editor/MediaBin";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

test("the editor's bin pages a large library instead of stopping at the first answer", async () => {
  const requests: string[] = [];
  global.fetch = vi.fn(async (url: any) => {
    const href = String(url);
    requests.push(href);
    const offset = Number(new URL(href, "http://localhost").searchParams.get("offset"));
    const videos = [{ id: `v${offset}`, name: `Take ${offset}`, file_path: `/project-media/p/shots/v${offset}.mp4`, duration_s: 4 }];
    return new Response(JSON.stringify({ videos, total: 152, counts: { all: 152, assigned: 152, unassigned: 0 } }), { status: 200 });
  }) as any;
  render(React.createElement(MediaBin, { projectId: "p", onAdd: () => {}, onMotion: async () => {}, captions: null }));

  expect(await screen.findByText("Take 0")).toBeTruthy();
  expect(requests.at(-1)).toContain("limit=100&offset=0");
  expect(screen.getByText("1–100 of 152")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Page 2" }));
  await waitFor(() => expect(requests.at(-1)).toContain("limit=100&offset=100"));
  expect(await screen.findByText("Take 100")).toBeTruthy();
  // Rows have no card size to choose.
  expect(screen.queryByRole("group", { name: "Card size" })).toBeNull();
});
