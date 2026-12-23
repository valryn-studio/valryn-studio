import { it, expect, vi, beforeEach } from "vitest";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile }));

import { POST } from "../app/api/folder-picker/route";

beforeEach(() => {
  execFile.mockReset();
  execFile.mockImplementation(
    (_cmd: string, _args: string[], _opts: unknown, done: (e: Error | null, r: { stdout: string; stderr: string }) => void) =>
      done(null, { stdout: "D:\\Films\n", stderr: "" }),
  );
});

const picker = (headers: Record<string, string>) => new Request("http://localhost:3000/api/folder-picker", { method: "POST", headers });

it("opens for the app page when Next reports a different loopback name than the browser uses", async () => {
  // `next dev --hostname 127.0.0.1` hands routes a localhost request.url; the Host header is what the browser used.
  const response = await POST(picker({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }));
  expect(response.status).not.toBe(403);
  if (process.platform === "win32" || process.platform === "darwin") expect(await response.json()).toEqual({ path: "D:\\Films" });
});

it("refuses callers without the app page origin or from another origin", async () => {
  for (const headers of <Record<string, string>[]>[
    { host: "127.0.0.1:3000" },
    { host: "127.0.0.1:3000", origin: "https://untrusted.example" },
    { host: "evil.example", origin: "http://evil.example" },
  ]) {
    expect((await POST(picker(headers))).status).toBe(403);
  }
  expect(execFile).not.toHaveBeenCalled();
});
