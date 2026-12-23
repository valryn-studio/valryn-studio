import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { promises as fsp, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrate } from "../src/server/db/migrate";
import { listModelPacks } from "../src/server/ops/models";
import { ComfyClient } from "../src/server/comfy/client";
import { bundledPins, clearRuntimeCache, customNodeModule, localRuntime, modalPins, modalRuntime } from "../src/server/comfy/runtime";
import { installRoot } from "../src/server/install-root";

/*
  Which ComfyUI a connection runs and which custom nodes it has, beside the
  weights. The rule these guard is the project's honesty rule: a measured
  value, a pinned value and an unknown are three different things, and an
  unmeasured node is never reported missing.
*/

const OBJECT_INFO = {
  KSampler: { python_module: "nodes" },
  SaveVideo: { python_module: "comfy_extras.nodes_video" },
  MMAudioModelLoader: { python_module: "custom_nodes.ComfyUI-MMAudio" },
  MMAudioSampler: { python_module: "custom_nodes.ComfyUI-MMAudio" },
  SomethingElse: { python_module: "custom_nodes.ComfyUI-Extra.nodes" },
};

function stubComfy(version = "0.40.0") {
  const stats = vi.spyOn(ComfyClient.prototype, "getSystemStats").mockResolvedValue({ system: { comfyui_version: version } } as never);
  const info = vi.spyOn(ComfyClient.prototype, "getObjectInfo").mockResolvedValue(OBJECT_INFO as never);
  return { stats, info };
}

beforeEach(() => clearRuntimeCache());
afterEach(() => vi.restoreAllMocks());

describe("customNodeModule", () => {
  it("names the custom_nodes folder a node class came from, and nothing for ComfyUI's own", () => {
    expect(customNodeModule({ python_module: "custom_nodes.ComfyUI-MMAudio" })).toBe("ComfyUI-MMAudio");
    expect(customNodeModule({ python_module: "custom_nodes.ComfyUI-Extra.nodes" })).toBe("ComfyUI-Extra");
    expect(customNodeModule({ python_module: "comfy_extras.nodes_video" })).toBeNull();
    expect(customNodeModule({ python_module: "nodes" })).toBeNull();
    expect(customNodeModule({})).toBeNull();
  });
});

describe("local runtime", () => {
  it("reports the version and loaded nodes it measured, with the bundled pins beside them", async () => {
    stubComfy();
    const pins = bundledPins();
    const runtime = await localRuntime(new ComfyClient("http://127.0.0.1:8188"), { key: "a", bundled: true });
    expect(runtime.source).toBe("live");
    expect(runtime.nodes_measured).toBe(true);
    expect(runtime.measured_at).not.toBeNull();
    expect(runtime.version).toMatchObject({ measured: "0.40.0", pinned: pins.version, pinned_by: pins.version ? "bundle" : null });
    // Every pinned node is listed, measured present or measured absent.
    for (const pin of pins.nodes) {
      const row = runtime.nodes.find((node) => node.name === pin.name)!;
      expect(row.pinned_revision).toBe(pin.pinned_revision);
      expect(row.installed).toBe(pin.name === "ComfyUI-MMAudio");
    }
    // A node Valryn does not pin is still listed as loaded, unpinned.
    expect(runtime.nodes.find((node) => node.name === "ComfyUI-Extra")).toEqual({
      name: "ComfyUI-Extra",
      repo: null,
      pinned_revision: null,
      installed: true,
    });
  });

  it("claims no pin for a ComfyUI the user installed", async () => {
    stubComfy();
    const runtime = await localRuntime(new ComfyClient("http://127.0.0.1:8188"), { key: "a", bundled: false });
    expect(runtime.version).toEqual({ measured: "0.40.0", pinned: null, pinned_commit: null, pinned_by: null });
    expect(runtime.nodes.every((node) => node.pinned_revision === null)).toBe(true);
  });

  it("reports unknown, not missing, when ComfyUI does not answer", async () => {
    vi.spyOn(ComfyClient.prototype, "getSystemStats").mockRejectedValue(new Error("ECONNREFUSED"));
    vi.spyOn(ComfyClient.prototype, "getObjectInfo").mockRejectedValue(new Error("ECONNREFUSED"));
    const runtime = await localRuntime(new ComfyClient("http://127.0.0.1:8188"), { key: "a", bundled: true });
    expect(runtime.source).toBe("none");
    expect(runtime.nodes_measured).toBe(false);
    expect(runtime.version.measured).toBeNull();
    expect(runtime.nodes.every((node) => node.installed === null)).toBe(true);
  });

  it("keeps a measurement for a minute per address, so polling does not rebuild /object_info", async () => {
    const { info } = stubComfy();
    let now = 1_000_000;
    const client = new ComfyClient("http://127.0.0.1:8188");
    await localRuntime(client, { key: "a", bundled: true, now: () => now });
    now += 30_000;
    await localRuntime(client, { key: "a", bundled: true, now: () => now });
    expect(info).toHaveBeenCalledTimes(1);
    await localRuntime(client, { key: "b", bundled: true, now: () => now });
    expect(info).toHaveBeenCalledTimes(2);
    now += 31_000;
    await localRuntime(client, { key: "a", bundled: true, now: () => now });
    expect(info).toHaveBeenCalledTimes(3);
  });
});

describe("Modal runtime", () => {
  it("reads the pins from the deployment's own config.py", () => {
    const text = readFileSync(path.join(installRoot(), "modal", "valryn_h3", "config.py"), "utf-8");
    const commit = /^COMFY_COMMIT = "([0-9a-f]+)"/m.exec(text)![1];
    const pins = modalPins()!;
    expect(pins.commit).toBe(commit);
    expect(pins.nodes.length).toBeGreaterThan(0);
    for (const node of pins.nodes) {
      expect(node.repo).toMatch(/^[^/]+\/[^/]+$/);
      expect(node.pinned_revision).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it("pairs each node repository with its commit and is null without the file", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "valryn-runtime-"));
    try {
      const file = path.join(dir, "config.py");
      await fsp.writeFile(
        file,
        [
          'COMFY_COMMIT = "abc1234def5678"',
          'FOO_NODE_REPO = "https://github.com/someone/ComfyUI-Foo"',
          'FOO_NODE_COMMIT = "1111111111111111111111111111111111111111"',
        ].join("\n"),
      );
      expect(modalPins(file)).toEqual({
        commit: "abc1234def5678",
        nodes: [{ name: "ComfyUI-Foo", repo: "someone/ComfyUI-Foo", pinned_revision: "1111111111111111111111111111111111111111" }],
      });
      expect(modalPins(path.join(dir, "missing.py"))).toBeNull();
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("quotes the boot record's version with its time, and never measures node packages from it", () => {
    const pins = { commit: "de0125d9aefc", nodes: [{ name: "ComfyUI-Foo", repo: "a/ComfyUI-Foo", pinned_revision: "1".repeat(40) }] };
    const recorded = modalRuntime({ comfyui_version: "0.39.1", nodes_verified_at: "2026-11-01T10:00:00Z" }, pins);
    expect(recorded).toMatchObject({
      source: "boot_record",
      measured_at: "2026-11-01T10:00:00Z",
      nodes_measured: false,
      version: { measured: "0.39.1", pinned: null, pinned_commit: "de0125d9aefc", pinned_by: "deployment" },
    });
    expect(recorded.nodes[0].installed).toBeNull();

    const none = modalRuntime(null, pins);
    expect(none).toMatchObject({ source: "none", measured_at: null, version: { measured: null, pinned_commit: "de0125d9aefc" } });
  });
});

describe("list_model_packs runtime", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
    vi.spyOn(ComfyClient.prototype, "listModelFolders").mockRejectedValue(new Error("ComfyUI not running"));
  });
  afterEach(() => db.close());
  const ctx = () => ({ db }) as never;

  it("gives a local connection what its ComfyUI reports", async () => {
    stubComfy("0.40.0");
    db.prepare("UPDATE backends SET models_dir = NULL WHERE kind = 'local'").run();
    const report = await listModelPacks.run({}, ctx());
    expect(report.runtime).toMatchObject({ source: "live", version: { measured: "0.40.0" } });
  });

  it("gives Modal the version its status service's boot record carries, from the one status call", async () => {
    db.prepare("UPDATE backends SET is_active = 0").run();
    db.prepare(
      "INSERT INTO backends (id, name, kind, url, is_active) VALUES ('m', 'Modal', 'modal', 'https://example-ws--valryn-studio-proxy.modal.run', 1)",
    ).run();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
      (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            models: [],
            boot_record: { recorded_at: "2026-11-01T10:00:00Z", comfyui_version: "0.39.1", nodes: ["KSampler"] },
          }),
          { status: 200 },
        )) as never,
    );
    const objectInfo = vi.spyOn(ComfyClient.prototype, "getObjectInfo");
    const report = await listModelPacks.run({}, ctx());
    expect(report.runtime).toMatchObject({
      source: "boot_record",
      measured_at: "2026-11-01T10:00:00Z",
      version: { measured: "0.39.1", pinned_by: "deployment" },
    });
    // Only the CPU status endpoint was asked; the GPU endpoint never was.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toMatch(/\/status$/);
    expect(objectInfo).not.toHaveBeenCalled();
  });
});
