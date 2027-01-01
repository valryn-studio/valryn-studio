// @vitest-environment happy-dom
import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { UpdateStatus } from "../components/settings/UpdateRow";

vi.mock("../components/workspace/ProviderDropdown", () => ({
  ProviderDropdown: () => null,
}));
vi.mock("../components/ui/queue-notifications", () => ({
  useQueueMonitor: () => {},
}));

import { StudioControls } from "../components/ui/StudioControls";

const base: UpdateStatus = {
  version: "0.4.5",
  install: "portable",
  latest: null,
  checked_at: null,
  auto_check: true,
  state: "idle",
  ready_version: null,
  bytes_done: 0,
  bytes_total: 0,
  error: null,
  server_pid: 1,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("Settings update dot appears without reload after the startup check finishes", async () => {
  vi.useFakeTimers();
  let status: UpdateStatus = { ...base, checked_at: null, latest: null };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ok: true, result: status })),
  );

  render(<StudioControls onOpenSettings={() => {}} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByTestId("update-dot")).toBeNull();

  // Startup GitHub check finishes a couple seconds later on the server.
  status = {
    ...base,
    checked_at: "2027-01-01T12:00:02.000Z",
    latest: { version: "0.5.0", url: "https://github.com/x", size_bytes: 100, newer: true },
  };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(screen.queryByTestId("update-dot")).not.toBeNull();
});

test("Settings update dot appears without reload after a later daily check finds an update", async () => {
  vi.useFakeTimers();
  let status: UpdateStatus = {
    ...base,
    checked_at: "2027-01-01T12:00:00.000Z",
    latest: { version: "0.4.5", url: "https://github.com/x", size_bytes: 100, newer: false },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ok: true, result: status })),
  );

  render(<StudioControls onOpenSettings={() => {}} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByTestId("update-dot")).toBeNull();

  // Later daily check discovers a newer release while the tab stays open.
  status = {
    ...base,
    checked_at: "2027-01-02T12:00:00.000Z",
    latest: { version: "0.5.0", url: "https://github.com/x", size_bytes: 100, newer: true },
  };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  });
  expect(screen.queryByTestId("update-dot")).not.toBeNull();
});
