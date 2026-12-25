import { describe, it, expect } from "vitest";
import { deriveModalCheckStatusUrl } from "../src/server/comfy/preflight";
import { ComfyClient, ComfyTimeoutError, modalAuthHeaders, modalControlPlaneOrigin } from "../src/server/comfy/client";

describe("ComfyClient Auth & Configuration", () => {
  it.each(["null", "", "false", "0", "{}", "[]", "not JSON", '{"name":"x","type":"input"}'])(
    "rejects malformed successful upload response %j without waiting for cancellation",
    async (response) => {
      const fs = await import("fs/promises");
      const os = await import("os");
      const path = await import("path");
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), "comfy-upload-response-"));
      const source = path.join(directory, "reference.bin");
      await fs.writeFile(source, "fixture");
      const server = (await import("http")).createServer((req, res) => {
        req.resume();
        req.on("end", () => res.end(response));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const client = new ComfyClient(`http://127.0.0.1:${(server.address() as any).port}`);
        const upload = client.uploadImageFile(source, "reference.bin");
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Upload did not settle")), 1000);
        });
        await expect(Promise.race([upload, deadline])).rejects.toThrow("invalid response");
      } finally {
        clearTimeout(timer);
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await fs.rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("tells a ComfyUI that is slow to answer from one that is not there", async () => {
    const server = (await import("http")).createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new ComfyClient(`http://127.0.0.1:${(server.address() as any).port}`, { requestTimeoutMs: 50 });
    await expect(client.getHistory("p")).rejects.toBeInstanceOf(ComfyTimeoutError);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const refused = await client.getHistory("p").catch((error) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(refused).not.toBeInstanceOf(ComfyTimeoutError);
  });

  it("initializes without options and produces clean websocket URL", () => {
    const client = new ComfyClient("http://127.0.0.1:8188");
    const wsUrl = client.websocketUrl("client_123");
    expect(wsUrl).toBe("ws://127.0.0.1:8188/ws?clientId=client_123");
  });

  /*
    This previously asserted that the secret WAS in the query string, locking in
    the leak. A URL is written to every access log it passes through, and Modal
    does not read proxy-auth tokens from query parameters anyway — so the
    parameters bought nothing and cost the secret.
  */
  it("never puts Modal credentials in the websocket URL", () => {
    const client = new ComfyClient("https://workspace--valryn-studio-proxy.modal.run", {
      modalTokenId: "ak-test-id",
      modalTokenSecret: "as-test-secret",
    });
    const wsUrl = client.websocketUrl("client_456");
    expect(wsUrl).toBe("wss://workspace--valryn-studio-proxy.modal.run/ws?clientId=client_456");
    expect(wsUrl).not.toContain("ak-test-id");
    expect(wsUrl).not.toContain("as-test-secret");
  });

  it("carries Modal proxy auth into the socket handshake as headers, not as URL", () => {
    /*
      A proxied backend used to be refused a progress socket outright, on the
      belief that Modal rejects an authenticated upgrade. It does not — the
      handshake answers 101 when the credentials are headers. The thing that
      could not send headers was Node's global WebSocket, so every Modal job ran
      blind and the progress bar never moved until completion.

      Asserted through the handshake options rather than by reading the source,
      so deleting the header would fail this rather than pass it.
    */
    const proxied = new ComfyClient("https://workspace--valryn-studio-proxy.modal.run", {
      modalTokenId: "ak-test-id",
      modalTokenSecret: "as-test-secret",
    });

    const captured: Array<{ url: string; options: any }> = [];
    const socket = proxied.openProgressSocket("client_789", (url, options) => {
      captured.push({ url, options });
      return { on() {}, close() {} } as any;
    });
    expect(socket).toBeDefined();

    expect(captured).toHaveLength(1);
    expect(captured[0].options.headers).toEqual({
      "Modal-Key": "ak-test-id",
      "Modal-Secret": "as-test-secret",
    });
    expect(captured[0].url).toContain("wss://");
    expect(captured[0].url).not.toContain("as-test-secret");

    // A local backend sends no auth headers at all.
    const local: Array<any> = [];
    new ComfyClient("http://127.0.0.1:8188").openProgressSocket("c", (_url, options) => {
      local.push(options);
      return { on() {}, close() {} } as any;
    });
    expect(local[0].headers).toEqual({});
  });

  it("sends Modal proxy auth as the two headers Modal actually reads", () => {
    expect(modalAuthHeaders({ modalTokenId: "ak-test-id", modalTokenSecret: "as-test-secret" })).toEqual({
      "Modal-Key": "ak-test-id",
      "Modal-Secret": "as-test-secret",
    });

    // No invented Authorization scheme, and nothing at all without both halves.
    expect(modalAuthHeaders({ modalTokenId: "ak-test-id" })).toEqual({});
    expect(modalAuthHeaders()).toEqual({});
  });

  it("derives CPU check-status URL from Modal proxy URL", () => {
    const url = deriveModalCheckStatusUrl("https://example-ws--valryn-studio-proxy.modal.run");
    expect(url).toBe("https://example-ws--valryn-studio-job-control.modal.run/status");
  });

  it("never derives a control plane from a plain-HTTP Modal address, which would carry the keys in clear", () => {
    expect(modalControlPlaneOrigin("http://example-ws--valryn-studio-proxy.modal.run")).toBeNull();
    expect(modalControlPlaneOrigin("https://example-ws--valryn-studio-proxy.modal.run")).toBe(
      "https://example-ws--valryn-studio-job-control.modal.run",
    );
  });

  it("returns a non-Modal URL unchanged so the caller can tell there is no status endpoint", () => {
    const local = "http://127.0.0.1:8188";
    expect(deriveModalCheckStatusUrl(local)).toBe(local);
  });
});

describe("ComfyClient request encoding", () => {
  /*
    Modal's proxy rejects chunked transfer encoding outright:
      ValueError('chunked can not be set if "Transfer-Encoding: chunked" ...')
    Node omits Content-Length unless told, and then falls back to chunked — so
    every POST to Modal failed while every POST to a local ComfyUI succeeded.
    Assert the header the fix depends on, over a real socket.
  */
  it("sends Content-Length on POST rather than falling back to chunked", async () => {
    const http = await import("http");
    const seen: Record<string, string | string[] | undefined> = {};

    const server = http.createServer((req, res) => {
      Object.assign(seen, req.headers);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ prompt_id: "p1", number: 1 }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as any).port;

    try {
      const client = new ComfyClient(`http://127.0.0.1:${port}`);
      await client.queuePrompt({ "1": { class_type: "X", inputs: {} } }, "client-1");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }

    expect(seen["content-length"]).toBeDefined();
    expect(seen["transfer-encoding"]).toBeUndefined();
  });

  it("streams project-owned reference files as multipart without buffering the body", async () => {
    const fs = await import("fs/promises");
    const os = await import("os");
    const path = await import("path");
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "comfy-upload-"));
    const source = path.join(directory, "reference.bin");
    const payload = Buffer.alloc(256 * 1024, 7);
    await fs.writeFile(source, payload);
    let body = Buffer.alloc(0);
    let headers: Record<string, string | string[] | undefined> = {};
    const server = (await import("http")).createServer((req, res) => {
      headers = req.headers;
      req.on("data", (chunk) => {
        body = Buffer.concat([body, chunk]);
      });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ name: "reference.bin", subfolder: "valryn", type: "input" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const client = new ComfyClient(`http://127.0.0.1:${(server.address() as any).port}`);
      await client.uploadImageFile(source, "reference.bin");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(directory, { recursive: true, force: true });
    }
    expect(headers["content-length"]).toBeDefined();
    expect(headers["transfer-encoding"]).toBeUndefined();
    expect(body.includes(payload)).toBe(true);
  });

  it("frees memory through ComfyUI's own /free, models and cached outputs both", async () => {
    let seen: { method?: string; url?: string; body: string } = { body: "" };
    const server = (await import("http")).createServer((req, res) => {
      seen = { method: req.method, url: req.url, body: "" };
      req.on("data", (chunk) => {
        seen.body += chunk;
      });
      // ComfyUI answers /free with an empty 200.
      req.on("end", () => res.end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await new ComfyClient(`http://127.0.0.1:${(server.address() as any).port}`).freeMemory();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(seen).toMatchObject({ method: "POST", url: "/free" });
    expect(JSON.parse(seen.body)).toEqual({ unload_models: true, free_memory: true });
  });
});
