// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ImagesView } from "../components/assets/ImagesView";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("images open any numbered page directly, and the card size sets the page and starts again at one", async () => {
  // A long library is pages to jump between, not a grid to scroll to its end.
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener() {}
      close() {}
      onmessage = null;
      onerror = null;
    },
  );
  // The browser's storage, where the card size is remembered.
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const href = new URL(String(url), "http://localhost");
      if (!href.pathname.endsWith("/images")) return new Response(JSON.stringify({}), { status: 200 });
      const [limit, offset] = [Number(href.searchParams.get("limit")), Number(href.searchParams.get("offset"))];
      asked.push(`${offset}+${limit}`);
      const images = Array.from({ length: Math.max(0, Math.min(limit, 130 - offset)) }, (_, index) => ({
        id: `image-${offset + index}`,
        asset_id: null,
        role: "view",
        name: `Still ${offset + index + 1}`,
        label: null,
        file_path: `/project-media/paging/unassigned/images/${offset + index}.png`,
        created_at: "2026-01-01T00:00:00Z",
      }));
      return new Response(
        JSON.stringify({ images, total: 130, counts: { all: 130, unassigned: 130, character: 0, location: 0, object: 0, storyboard: 0 } }),
        { status: 200 },
      );
    }),
  );

  render(
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      React.createElement(ImagesView, { projectId: "paging", allAssets: [], onRefresh: () => {} } as any),
    ),
  );

  await screen.findByText("Still 1");
  expect(asked).toEqual(["0+24"]);
  // The last page is offered at once, beside the first and the ones near the current page.
  await act(async () => screen.getByRole("button", { name: "Page 6" }).click());
  await screen.findByText("Still 121");
  expect(asked.at(-1)).toBe("120+24");
  expect(screen.queryByText("Still 1")).toBeNull();

  await act(async () => screen.getByRole("button", { name: "Small cards" }).click());
  await waitFor(() => expect(asked.at(-1)).toBe("0+60"));
  expect(await screen.findByRole("button", { name: "Page 3" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Page 4" })).toBeNull();
  expect(stored.get("valryn.mediaDensity")).toBe("small");
});
