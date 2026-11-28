// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AudioView } from "../components/assets/AudioView";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

test("audio filters are one tab group, like Images: kinds, then Unassigned with a stable total", async () => {
  const requests: string[] = [];
  global.fetch = vi.fn(async (url: any) => {
    const href = String(url);
    requests.push(href);
    const kind = new URL(href, "http://localhost").searchParams.get("audioKind");
    // A kind's counts cover that kind only; the Unassigned total must not follow them.
    const counts = kind ? { all: 1, assigned: 1, unassigned: 0 } : { all: 2, assigned: 1, unassigned: 1 };
    return new Response(JSON.stringify({ audio: [], total: 0, counts }), { status: 200 });
  }) as any;
  render(React.createElement(QueryClientProvider, { client: new QueryClient() },
    React.createElement(AudioView, { projectId: "audio-tabs", onRefresh: () => {} })));

  const group = screen.getByRole("group", { name: "Audio filter" });
  expect([...group.querySelectorAll("button")].map((button) => button.textContent)).toEqual(
    ["All", "Speech", "Voices", "Music", "SFX", "Unassigned (0)"]);
  expect(await screen.findByRole("button", { name: "Unassigned (1)" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Assigned/ })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Music" }));
  await waitFor(() => expect(requests.at(-1)).toContain("audioKind=music"));
  expect(requests.at(-1)).toContain("filter=all");
  expect(screen.getByRole("button", { name: "Unassigned (1)" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Unassigned (1)" }));
  await waitFor(() => expect(requests.at(-1)).toMatch(/filter=unassigned&audioKind=&/));
});

test("audio pages by number like the other libraries, and each card names its kind and length", async () => {
  const requests: string[] = [];
  global.fetch = vi.fn(async (url: any) => {
    const href = String(url);
    requests.push(href);
    const offset = Number(new URL(href, "http://localhost").searchParams.get("offset"));
    const audio = [{ id: `a${offset}`, name: `Track ${offset}`, file_path: `/project-media/p/a${offset}.wav`, audio_kind: "music", duration_s: 12.5, created_at: "2026-01-01" }];
    return new Response(JSON.stringify({ audio, total: 60, counts: { all: 60, assigned: 0, unassigned: 60 } }), { status: 200 });
  }) as any;
  render(React.createElement(QueryClientProvider, { client: new QueryClient() },
    React.createElement(AudioView, { projectId: "audio-pages", onRefresh: () => {} })));

  expect(await screen.findByText("Music · 12.5 s")).toBeTruthy();
  expect(requests.at(-1)).toContain("limit=24&offset=0");
  const pager = screen.getByRole("navigation", { name: "Pages" });
  fireEvent.click(pager.querySelector('[aria-label="Page 3"]')!);
  await waitFor(() => expect(requests.at(-1)).toContain("limit=24&offset=48"));
  expect(await screen.findByText("Track 48")).toBeTruthy();
  expect(screen.queryByText(/Load more/)).toBeNull();
});
