import { afterEach, vi } from "vitest";

/*
  No test sends anything to the user's Recycle Bin. Deleting now reaches real
  files (test project folders hold real media), so the OS Trash is replaced for
  every suite by plain removal. A suite that needs different behaviour mocks it
  itself; system_trash.test.ts imports the real module on purpose.
*/
vi.mock("../src/server/media/system-trash", async () => {
  const fs = await import("node:fs");
  return {
    moveManyToSystemTrash: (paths: string[]) => {
      for (const p of paths) fs.rmSync(p, { recursive: true, force: true });
      return paths.filter((p) => fs.existsSync(p));
    },
  };
});

/*
  No test reaches a live service. A fetch to anywhere but this machine fails
  loudly unless the test mocked it (vi.stubGlobal / vi.spyOn replace this one).
  Without it, the install tests quietly streamed real weights from Hugging Face.
*/
const loopbackOnlyFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(href, "http://localhost");
  // Loopback is a test's own server, except the ports the user's own services listen on: this
  // machine's ComfyUI (8188) and the Valryn app itself (3000) are live, and a test reaching them
  // queried a real render server.
  const ownServer = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !["8188", "3000", ""].includes(url.port);
  if (!ownServer) {
    throw new Error(`A test tried to reach ${url.origin} without mocking fetch. Tests never call live services.`);
  }
  return loopbackOnlyFetch(input, init);
}) as typeof fetch;

/*
  The same rule for Node's own transports. The ComfyUI and Modal clients and
  the progress socket call `http.request` / `https.request` directly, never
  fetch, and the seeded local connection is this machine's real ComfyUI: a
  worker test that forgot to mock its client reached it without failing.
*/
import http from "node:http";
import https from "node:https";

function liveTarget(scheme: string, args: unknown[]): string | null {
  const first = args[0];
  const second = typeof args[1] === "object" && args[1] !== null ? args[1] as Record<string, unknown> : {};
  let hostname: string;
  let port: string;
  if (typeof first === "string" || first instanceof URL) {
    const url = new URL(String(first));
    hostname = url.hostname;
    port = String(second.port ?? url.port);
  } else {
    const options = (first ?? {}) as Record<string, unknown>;
    hostname = String(options.hostname ?? options.host ?? "localhost").replace(/:\d+$/, "");
    port = String(options.port ?? "");
  }
  const ownServer = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname) && !["8188", "3000", ""].includes(port);
  return ownServer ? null : `${scheme}://${hostname}${port ? `:${port}` : ""}`;
}

for (const [scheme, transport] of [["http", http], ["https", https]] as const) {
  for (const method of ["request", "get"] as const) {
    const original = transport[method].bind(transport) as (...args: unknown[]) => http.ClientRequest;
    (transport as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      const target = liveTarget(scheme, args);
      if (target) throw new Error(`A test tried to reach ${target} without mocking its client. Tests never call live services.`);
      return original(...args);
    };
  }
}

/*
  A browser test starts with nothing remembered. Views keep choices (Canvas
  zoom, card size) in localStorage, and one test's choice opened the next
  test's view already zoomed.
*/
afterEach(() => {
  try { globalThis.localStorage?.clear(); } catch { /* a node environment has no storage */ }
});

/*
  The app's queue worker polls every 1.5 s once anything creates it. A suite
  that mocks its tick restores the mock after each test, so the next poll ran
  for real against a database the test had just closed. No test relies on the
  poll (each ticks what it needs), so it stops after every test, once the tick
  under way has finished.
*/
afterEach(async () => {
  const worker = (globalThis as { __valrynQueueWorker?: { stopPolling(): void; whenIdle(): Promise<void> } }).__valrynQueueWorker;
  if (!worker) return;
  worker.stopPolling();
  await worker.whenIdle();
});
