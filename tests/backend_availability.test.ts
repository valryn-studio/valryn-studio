import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import http from "http";
import { AddressInfo } from "net";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import {
  checkAvailability,
  deriveModalJobControlEdgeUrl,
  inferContainerState,
  MODAL_SCALEDOWN_WINDOW_MS,
} from "../src/server/comfy/availability";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { POST: handleBackendTestPost } = await import("../app/api/backends/test/route");

let server: http.Server | undefined;

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
});

afterEach(async () => {
  vi.restoreAllMocks();
  db?.close();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

/** A stand-in edge that records exactly what reached it. */
async function edge(status: number): Promise<{ url: string; requests: http.IncomingHttpHeaders[] }> {
  const requests: http.IncomingHttpHeaders[] = [];
  server = http.createServer((req, res) => {
    requests.push(req.headers);
    res.statusCode = status;
    res.end();
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server!.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests };
}

describe("a Modal availability check never wakes a container", () => {
  it("checks the consolidated job-control edge when the proxy URL is stored", () => {
    expect(deriveModalJobControlEdgeUrl("https://workspace--valryn-studio-proxy.modal.run")).toBe(
      "https://workspace--valryn-studio-job-control.modal.run/",
    );
  });
  it("sends no credential header of any kind", async () => {
    const { url, requests } = await edge(403);
    const result = await checkAvailability({ kind: "modal", url }, null);

    expect(requests).toHaveLength(1);
    const sent = requests[0];
    for (const header of ["modal-key", "modal-secret", "authorization", "proxy-authorization", "cookie"]) {
      expect(sent[header], `${header} must never be sent`).toBeUndefined();
    }
    expect(result.free).toBe(true);
  });

  it("reads a rejection at the edge as deployed and guarded", async () => {
    for (const status of [401, 403]) {
      const { url } = await edge(status);
      const result = await checkAvailability({ kind: "modal", url }, null);
      expect(result).toMatchObject({ deployed: true, free: true, status });
      expect(result.reason).toBeUndefined();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it("reads 404 as nothing deployed, and says what to do about it", async () => {
    const { url } = await edge(404);
    const result = await checkAvailability({ kind: "modal", url }, null);
    expect(result.deployed).toBe(false);
    expect(result.container).toBe("stopped");
    expect(result.reason).toMatch(/deploy/i);
  });

  /*
    An endpoint that answers an unauthenticated request is not good news.

    It means proxy auth is off, so the check that is supposed to be free would
    reach a container — and so would anyone who found the URL.
  */
  it("treats an unauthenticated 200 as a warning, not a healthy backend", async () => {
    const { url } = await edge(200);
    const result = await checkAvailability({ kind: "modal", url }, null);
    expect(result.deployed).toBe(true);
    expect(result.reason).toMatch(/without authentication/i);
  });

  it("does not mistake a server error for a healthy or absent app", async () => {
    // 5xx is none of the three known answers; it must not fall into the 2xx
    // branch and be reported as deployed.
    const { url } = await edge(503);
    const result = await checkAvailability({ kind: "modal", url }, null);
    expect(result.deployed).toBe(false);
    expect(result.reason).toMatch(/Unexpected status 503/);
  });

  it("reports an unreachable endpoint without throwing", async () => {
    const result = await checkAvailability({ kind: "modal", url: "http://127.0.0.1:1" }, null);
    expect(result).toMatchObject({ deployed: false, container: "stopped", free: true });
    expect(result.reason).toBeTruthy();
  });

  it("answers before making any request when no endpoint is configured", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch");
    const result = await checkAvailability({ kind: "modal", url: "" }, null);
    expect(result).toMatchObject({ deployed: false, container: "unknown", free: true });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("container warmth is inferred, never probed", () => {
  const now = 1_000_000;

  it("calls a local backend active, because it is up or it is not", () => {
    expect(inferContainerState("local", null, now)).toBe("active");
    expect(inferContainerState("local", now - 10 * 60_000, now)).toBe("active");
  });

  it("treats a Modal backend with no recorded activity as stopped", () => {
    expect(inferContainerState("modal", null, now)).toBe("stopped");
  });

  /*
    The window has to match Modal's own scaledown, or the pill lies in one of
    two ways: too short and a warm container reads as cold, too long and a cold
    one reads as warm and the next job's boot looks like a hang.
  */
  it("holds active only inside the scaledown window", () => {
    const justInside = now - (MODAL_SCALEDOWN_WINDOW_MS - 1);
    const justOutside = now - MODAL_SCALEDOWN_WINDOW_MS;
    expect(inferContainerState("modal", justInside, now)).toBe("active");
    expect(inferContainerState("modal", justOutside, now)).toBe("stopped");
  });

  it("carries the inferred state onto a live check rather than asking", async () => {
    const { url, requests } = await edge(403);
    const warm = await checkAvailability({ kind: "modal", url }, Date.now());
    expect(warm.container).toBe("active");
    // Still one request, still no credentials: warmth changed nothing.
    expect(requests).toHaveLength(1);
    expect(requests[0]["modal-key"]).toBeUndefined();
  });
});

describe("POST /api/backends/test route", () => {
  it("FAL: answers with error when FAL API key is unconfigured", async () => {
    delete process.env.FAL_KEY;
    const req = new Request("http://localhost/api/backends/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "fal" }),
    });
    const res = await handleBackendTestPost(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.ok).toBe(false);
    expect(data.free).toBe(true);
    expect(data.error).toMatch(/FAL API key is not configured/);
  });

  it("FAL: a 401 returns 'Key rejected' and never calls storage.upload", async () => {
    const { setSetting } = await import("../src/server/db/accessors/settings");
    setSetting("fal_api_key", "test-fal-key", db);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes("pricing")) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response("OK", { status: 200 });
    });

    const req = new Request("http://localhost/api/backends/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "fal" }),
    });
    const res = await handleBackendTestPost(req);
    const data = await res.json();

    expect(data.ok).toBe(false);
    expect(data.error).toBe("Key rejected");
    // Assert it never called storage.upload
    for (const call of fetchSpy.mock.calls) {
      expect(String(call[0])).not.toMatch(/storage|upload/);
    }
  });

  it("Local: reports ComfyUI down as 'ComfyUI not running'", async () => {
    const { ComfyClient } = await import("../src/server/comfy/client");
    vi.spyOn(ComfyClient.prototype, "getSystemStats").mockRejectedValue(new Error("connect ECONNREFUSED"));

    const req = new Request("http://localhost/api/backends/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "local", url: "http://127.0.0.1:8188" }),
    });
    const res = await handleBackendTestPost(req);
    const data = await res.json();

    expect(data.ok).toBe(false);
    expect(data.error).toBe("ComfyUI not running");
  });

  it("Local: reports missing model file with file names", async () => {
    const { ComfyClient } = await import("../src/server/comfy/client");
    vi.spyOn(ComfyClient.prototype, "getSystemStats").mockResolvedValue({ devices: [] } as any);
    const info: Record<string, any> = {};
    for (const node of [
      "MiniMaxH3ReferenceToVideo",
      "MiniMaxH3ImageToVideo",
      "UNETLoader",
      "CLIPLoader",
      "VAELoader",
      "VAEDecode",
      "VAEDecodeAudio",
      "CreateVideo",
      "SaveVideo",
      "KSamplerSelect",
      "SamplerCustomAdvanced",
      "BasicScheduler",
      "BasicGuider",
      "RandomNoise",
    ]) {
      info[node] = { input: { required: {} } };
    }
    vi.spyOn(ComfyClient.prototype, "getObjectInfo").mockResolvedValue(info);

    const req = new Request("http://localhost/api/backends/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "local", url: "http://127.0.0.1:8188" }),
    });
    const res = await handleBackendTestPost(req);
    const data = await res.json();

    expect(data.ok).toBe(false);
    expect(data.error).toMatch(/Missing model files:/);
  });

  it("Local: reports Connected when ComfyUI is up and all nodes and models are present", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const { ComfyClient } = await import("../src/server/comfy/client");
    const models = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "config/models.json"), "utf-8")).models;
    const modelFilenames = models.map((m: any) => m.filename);

    vi.spyOn(ComfyClient.prototype, "getSystemStats").mockResolvedValue({ devices: [] } as any);
    const info: Record<string, any> = {
      UNETLoader: { input: { required: { unet_name: [modelFilenames] } } },
    };
    for (const node of [
      "MiniMaxH3ReferenceToVideo",
      "MiniMaxH3ImageToVideo",
      "CLIPLoader",
      "VAELoader",
      "VAEDecode",
      "VAEDecodeAudio",
      "CreateVideo",
      "SaveVideo",
      "KSamplerSelect",
      "SamplerCustomAdvanced",
      "BasicScheduler",
      "BasicGuider",
      "RandomNoise",
    ]) {
      info[node] = { input: { required: {} } };
    }
    vi.spyOn(ComfyClient.prototype, "getObjectInfo").mockResolvedValue(info);

    const req = new Request("http://localhost/api/backends/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "local", url: "http://127.0.0.1:8188" }),
    });
    const res = await handleBackendTestPost(req);
    const data = await res.json();

    expect(data.ok).toBe(true);
    expect(data.reachable).toBe(true);
  });

  it("Local: connects with only the required pack, which other packs check at dispatch", async () => {
    const { ComfyClient } = await import("../src/server/comfy/client");
    const { loadManifest } = await import("../src/server/comfy/manifest");
    const manifest = loadManifest();
    /*
      Installing Speech, Stills, References or the editor utilities is a choice,
      so a connection holding none of them is working, not broken. A job that
      needs one is refused at dispatch by assertGraphRunnable, naming the file.
    */
    const required = new Set(manifest.packs.filter((pack) => pack.required).map((pack) => pack.id));
    expect(manifest.packs.length).toBeGreaterThan(required.size);
    const pictureAndVideo = manifest.models
      .filter((model) => model.kind === "file" && required.has(model.pack))
      .map((model) => (model as { filename: string }).filename);
    expect(pictureAndVideo.length).toBeGreaterThan(0);

    vi.spyOn(ComfyClient.prototype, "getSystemStats").mockResolvedValue({ devices: [] } as any);
    const info: Record<string, any> = { UNETLoader: { input: { required: { unet_name: [pictureAndVideo] } } } };
    for (const node of [
      "MiniMaxH3ReferenceToVideo",
      "MiniMaxH3ImageToVideo",
      "CLIPLoader",
      "VAELoader",
      "VAEDecode",
      "VAEDecodeAudio",
      "CreateVideo",
      "SaveVideo",
      "KSamplerSelect",
      "SamplerCustomAdvanced",
      "BasicScheduler",
      "BasicGuider",
      "RandomNoise",
    ]) {
      info[node] = { input: { required: {} } };
    }
    vi.spyOn(ComfyClient.prototype, "getObjectInfo").mockResolvedValue(info);

    const res = await handleBackendTestPost(
      new Request("http://localhost/api/backends/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "local", url: "http://127.0.0.1:8188" }),
      }),
    );
    expect((await res.json()).ok).toBe(true);
  });

  it("Modal: calls no GPU endpoint, reports Volume missing weights and node verification age", async () => {
    const { setSetting } = await import("../src/server/db/accessors/settings");
    setSetting("modal_token_id", "wk-test", db);
    setSetting("modal_token_secret", "ws-test", db);
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('modal-default', 'Modal', 'modal', 'https://workspace--valryn-studio-proxy.modal.run', 0)",
    ).run();

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url: any) => {
      const urlStr = String(url);
      calledUrls.push(urlStr);
      if (urlStr.includes("valryn-studio-job-control.modal.run/status")) {
        return new Response(
          JSON.stringify({
            models: [
              { filename: "qwen_image_2.1_int8_convrot.safetensors", present: false },
              { filename: "minimax-h3.safetensors", present: true },
            ],
            boot_record: {
              recorded_at: "2026-09-13T18:00:00Z",
              nodes: ["UNETLoader"],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("OK", { status: 200 });
    });

    const availabilityMod = await import("../src/server/comfy/availability");
    vi.spyOn(availabilityMod, "checkAvailability").mockResolvedValue({
      deployed: true,
      container: "stopped",
      free: true,
    });

    const req = new Request("http://localhost/api/backends/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "modal" }),
    });
    const res = await handleBackendTestPost(req);
    const data = await res.json();

    expect(data.ok).toBe(false);
    expect(data.error).toMatch(/Missing model files:/);
    expect(data.nodes_verified).toBe(true);
    expect(data.nodes_verified_at).toBe("2026-09-13T18:00:00Z");

    // Proving test: assert that NO request was made to any GPU proxy endpoint
    for (const u of calledUrls) {
      expect(u).not.toContain("valryn-studio-proxy.modal.run");
      expect(u).toContain("job-control.modal.run/status");
    }
  });
});

describe("a connection's check result is never set without checking it", () => {
  it("tests the saved Local address, not an unsaved one in the request, before recording Connected", async () => {
    const { ComfyClient } = await import("../src/server/comfy/client");
    db.prepare("UPDATE backends SET url = 'http://127.0.0.1:9999', last_status = 'configured' WHERE id = 'local-default'").run();
    const probed: string[] = [];
    vi.spyOn(ComfyClient.prototype, "getSystemStats").mockImplementation(async function (this: any) {
      probed.push(this.url);
      throw new Error("connect ECONNREFUSED");
    });

    const res = await handleBackendTestPost(
      new Request("http://localhost/api/backends/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "local", url: "http://127.0.0.1:8188" }),
      }),
    );
    expect((await res.json()).ok).toBe(false);
    expect(probed.map((url) => url.replace(/\/+$/, ""))).toEqual(["http://127.0.0.1:9999"]);
    expect(db.prepare("SELECT last_status FROM backends WHERE id = 'local-default'").get()).toEqual({ last_status: "failed" });
  });

  it("refuses a client write of OpenRouter check state", async () => {
    const { PATCH } = await import("../app/api/settings/route");
    for (const key of ["openrouter_last_status", "openrouter_last_error", "openrouter_last_seen_at", "openrouter_last_test_level"]) {
      const res = await PATCH(
        new Request("http://localhost/api/settings", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ [key]: "connected" }),
        }),
      );
      expect(res.status).toBe(400);
    }
    expect(db.prepare("SELECT value FROM settings WHERE key = 'openrouter_last_status'").get()).toBeUndefined();
  });
});

describe("a Modal connection test names a wrong-kind credential", () => {
  /*
    Modal API tokens (ak-/as-) authenticate the CLI; only workspace proxy
    tokens (wk-/ws-) work on an HTTP endpoint. Both the deployment and the
    check-status endpoint answer the wrong pair with a bare 401, which reads
    identically to a typo, an undeployed app or an outage. This guard used to
    live in the models-preflight route, which nothing called.
  */
  it("diagnoses an API token from its prefix, before any request leaves", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('modal_token_id', ?)").run("ak-FakeTokenId0123456789A");
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('modal_token_secret', ?)").run("as-secret");

    const res = await handleBackendTestPost(
      new Request("http://localhost:3000/api/backends/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "modal", url: "https://x--valryn-studio-proxy.modal.run" }),
      }),
    );
    const body = await res.json();

    expect(body.ok).toBe(false);
    // The message must name the fix, not just the fault.
    expect(body.error).toMatch(/modal workspace proxy-tokens create/);
    // Diagnosed from the prefix alone — no request, and certainly no GPU wake.
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("a connection test never reports a credential", () => {
  it("redacts what a provider's error echoes, in the answer and in the stored status", async () => {
    const { ComfyClient } = await import("../src/server/comfy/client");
    const { listBackends, upsertBackend } = await import("../src/server/db/accessors/backends");
    upsertBackend({ id: "local-test", name: "Local", kind: "local", url: "http://127.0.0.1:65530", is_active: 1 } as any, db);
    vi.spyOn(ComfyClient.prototype, "getSystemStats").mockResolvedValue({} as any);
    vi.spyOn(ComfyClient.prototype, "getObjectInfo").mockRejectedValue(new Error("Upstream refused: token=sk-live-abcdefghijklmnop"));
    const response = await handleBackendTestPost(
      new Request("http://127.0.0.1:3000/api/backends/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ connection_id: "local-test" }),
      }),
    );
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain("[redacted]");
    expect(JSON.stringify(body)).not.toContain("abcdefghijklmnop");
    expect(listBackends(db).find((backend) => backend.id === "local-test")!.last_error).not.toContain("abcdefghijklmnop");
  });
});
