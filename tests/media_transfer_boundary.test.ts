import { beforeEach, afterEach, it, expect, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { downloadToFile } from "../src/server/media/download";
import { parseMultipart } from "../src/server/media/multipart";
import { withUploadRequestPolicy, withRequestPolicy } from "../src/server/request-policy";

let directory: string;
beforeEach(async () => {
  directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sprint-transfer-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.promises.rm(directory, { recursive: true, force: true });
});

it("streams downloads, rejects declared and chunked overages, and removes partial files", async () => {
  const destination = path.join(directory, "media.bin");
  const fetcher = vi.spyOn(globalThis, "fetch");
  fetcher.mockResolvedValueOnce(new Response("abcd"));
  await downloadToFile("https://provider.example/file", destination, { maxBytes: 4 });
  expect(await fs.promises.readFile(destination, "utf8")).toBe("abcd");
  for (const response of [new Response("abcde"), new Response("x", { headers: { "content-length": "5" } })]) {
    fetcher.mockResolvedValueOnce(response);
    await expect(downloadToFile("https://provider.example/file", destination, { maxBytes: 4 })).rejects.toThrow(/limit/);
    expect(await fs.promises.readdir(directory)).toEqual(["media.bin"]);
    expect(await fs.promises.readFile(destination, "utf8")).toBe("abcd");
  }
});

it("rejects redirect downgrades and never forwards credentials across origins", async () => {
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(null, { status: 302, headers: { location: "http://other.example/private" } }));
  await expect(downloadToFile("https://provider.example/file", path.join(directory, "out"))).rejects.toThrow(/downgrade/);
  expect(fetcher).toHaveBeenCalledTimes(1);
  fetcher.mockReset().mockResolvedValue(new Response(null, { status: 302, headers: { location: "https://other.example/private" } }));
  await expect(
    downloadToFile("https://provider.example/file", path.join(directory, "out"), { headers: { Authorization: "private" } }),
  ).rejects.toThrow(/origin/);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("settles stalled and aborted HTTP bodies and cleans temporary output", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-length": "100" });
    res.write("partial");
    if (req.url === "/broken") setTimeout(() => res.destroy(), 10);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await expect(downloadToFile(url + "/stalled", path.join(directory, "a"), { allowHttp: true, timeoutMs: 80 })).rejects.toThrow();
    await expect(downloadToFile(url + "/broken", path.join(directory, "b"), { allowHttp: true })).rejects.toThrow();
    const controller = new AbortController();
    const pending = downloadToFile(url + "/stalled", path.join(directory, "c"), { allowHttp: true, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow();
    expect(await fs.promises.readdir(directory)).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/*
  The body is serialized once, then replayed as fixed bytes.

  Handing `new Request` a FormData makes undici generate the multipart body from
  a live producer. Two of these cases abort the parse deliberately, and undici
  kept enqueuing into a stream that had already closed - an unhandled "Invalid
  state: ReadableStream is already closed" that failed no assertion but made the
  run exit non-zero, intermittently. Freezing the bytes tests exactly the same
  payload against a real socket's shape, without a generator to race.
*/
async function multipartRequest(form: FormData): Promise<Request> {
  const serialized = new Response(form);
  const body = await serialized.arrayBuffer();
  return new Request("http://localhost/upload", {
    method: "POST",
    headers: { "Content-Type": serialized.headers.get("content-type")! },
    body,
  });
}

it("parses disk-backed multipart files and rejects excess files and bytes", async () => {
  const form = new FormData();
  form.set("shotId", "shot");
  form.set("file", new File(["test"], "sample.wav", { type: "audio/wav" }));
  const upload = await parseMultipart(await multipartRequest(form), 8);
  try {
    expect(upload.get("shotId")).toBe("shot");
    expect(await (upload.get("file") as File).text()).toBe("test");
  } finally {
    await upload.dispose();
  }
  await expect(parseMultipart(await multipartRequest(form), 3)).rejects.toThrow(/limit/);
  form.append("file", new File(["x"], "second.wav"));
  await expect(parseMultipart(await multipartRequest(form), 8)).rejects.toThrow(/files/);
});

it("enforces the browser boundary before an upload handler consumes a body", async () => {
  const handler = vi.fn(async () => Response.json({ ok: true }));
  const secure = withUploadRequestPolicy(handler);
  expect(
    (await secure(new Request("http://localhost/api/projects/p/videos", { headers: { Origin: "https://evil.example" } }), {})).status,
  ).toBe(403);
  expect(handler).not.toHaveBeenCalled();
});

it("keeps JSON content-type validation on non-upload handlers", async () => {
  const handler = vi.fn(async () => Response.json({ ok: true }));
  const secure = withRequestPolicy(handler);
  const response = await secure(new Request("http://localhost/api/projects/p/videos", { method: "POST", body: "{}" }), {});
  expect(response.status).toBe(415);
  expect(handler).not.toHaveBeenCalled();
});
