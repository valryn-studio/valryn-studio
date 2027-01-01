// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { UpdateRow, type UpdateStatus } from "../components/settings/UpdateRow";

/*
  The version row in Settings: what it asks the server, and that an answer
  from before a click never replaces the click's own.
*/
const base: UpdateStatus = {
  version: "0.4.5",
  install: "portable",
  latest: { version: "0.5.0", url: "https://github.com/x", size_bytes: 420_000_000, newer: true },
  state: "idle",
  ready_version: null,
  bytes_done: 0,
  bytes_total: 0,
  error: null,
  server_pid: 1,
};
const answer = (result: object) => Response.json({ ok: true, result });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("opening Settings reads the status without asking GitHub", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => answer({ ...base, latest: null }));
  vi.stubGlobal("fetch", fetch);
  render(<UpdateRow />);
  await screen.findByText("Check for updates");
  expect(fetch.mock.calls.map(([, init]) => init.body)).toEqual(["{}"]);
  fireEvent.click(screen.getByText("Check for updates"));
  await vi.waitFor(() => expect(fetch.mock.calls.at(-1)![1].body).toBe('{"check":true}'));
});

test("a slow status from before a click does not undo what the click showed", async () => {
  const slow: Array<(response: Response) => void> = [];
  let reads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.endsWith("download_update"))
        return Promise.resolve(answer({ ...base, state: "downloading", bytes_done: 41, bytes_total: 100 }));
      return reads++ === 0 ? Promise.resolve(answer(base)) : new Promise<Response>((resolve) => slow.push(resolve));
    }),
  );
  render(<UpdateRow />);
  await screen.findByText(/^Download \(/);
  fireEvent.click(screen.getByText(/^Download \(/));
  await screen.findByText(/Downloading 0\.5\.0, 41%/);
  await vi.waitFor(() => expect(slow).toHaveLength(1), { timeout: 3000 });
  fireEvent.click(screen.getByText("Cancel"));
  await act(async () => {});
  // The poll's answer, read before the cancel landed, says the update is finished.
  await act(async () => slow[0](answer({ ...base, state: "ready", ready_version: "0.5.0" })));
  expect(screen.queryByText("Restart now")).toBeNull();
});

test("a source checkout is offered the release page, not a download", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer({ ...base, install: "source" })),
  );
  render(<UpdateRow />);
  expect((await screen.findByText("0.5.0 available")).getAttribute("href")).toBe("https://github.com/x");
  expect(screen.queryByText(/^Download/)).toBeNull();
});

test("What's new link stays visible while available, downloading, ready, and once after restarting into a new version", async () => {
  localStorage.clear();
  for (const variant of [
    { ...base, whats_new_url: "https://github.com/valryn-studio/valryn-studio/releases/tag/v0.5.0" },
    { ...base, state: "downloading" as const, bytes_done: 10, bytes_total: 100, whats_new_url: "https://github.com/x" },
    { ...base, state: "ready" as const, ready_version: "0.5.0", whats_new_url: "https://github.com/x" },
  ]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(variant)),
    );
    const { unmount } = render(<UpdateRow />);
    expect((await screen.findByText("What's new")).getAttribute("href")).toBe(variant.whats_new_url);
    unmount();
  }

  // Post-restart: shown once, then hidden after closing Settings (unmount marks it seen).
  const postRestart: UpdateStatus = {
    ...base,
    version: "0.5.0",
    latest: null,
    just_updated: true,
    whats_new_url: "https://github.com/valryn-studio/valryn-studio/releases/tag/v0.5.0",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer(postRestart)),
  );
  const first = render(<UpdateRow />);
  expect((await screen.findByText("What's new")).getAttribute("href")).toBe(postRestart.whats_new_url);
  first.unmount();

  render(<UpdateRow />);
  await screen.findByText("Valryn Studio 0.5.0");
  expect(screen.queryByText("What's new")).toBeNull();
});

test("auto-check switch toggles auto_check_updates via /api/settings", async () => {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/settings" && init?.method === "PATCH") return Response.json({ ok: true });
    return answer({ ...base, auto_check: true });
  });
  vi.stubGlobal("fetch", fetch);
  render(<UpdateRow />);
  const box = (await screen.findByLabelText("Check for updates automatically")) as HTMLInputElement;
  expect(box.checked).toBe(true);
  fireEvent.click(box);
  await vi.waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({ method: "PATCH", body: '{"auto_check_updates":"false"}' }),
    ),
  );
});

test("Report a problem link passes bundled_comfy so bundled installs report Local ComfyUI (Bundled)", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer({ ...base, provider: "local", bundled_comfy: true })),
  );
  render(<UpdateRow />);
  const link = (await screen.findByText("Report a problem")) as HTMLAnchorElement;
  expect(new URL(link.href).searchParams.get("provider")).toBe("Local ComfyUI (Bundled)");
});
