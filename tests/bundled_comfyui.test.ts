import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import yazl from "yazl";

/*
  The bundled ComfyUI (the `comfyui` host pack): its portable build is unpacked
  only when its sha256 is the pinned one and never over a folder Valryn did not
  put there; each custom node is unpacked at its pinned commit and its pip steps
  run with the bundled Python, its marker written only once they pass; Valryn
  starts it on loopback and stops only the one it started; and `all` never
  installs it. The network, pip and the process are mocked; unpacking uses
  Windows' own bsdtar, so those cases run on Windows only.
*/

const installRoot = vi.hoisted(() => ({ value: process.cwd() }));
vi.mock("../src/server/install-root", () => ({ installRoot: () => installRoot.value }));
vi.mock("../src/server/models/installer", async (original) => ({
  ...(await original<typeof import("../src/server/models/installer")>()),
  startInstaller: async () => {},
}));

import { migrate } from "../src/server/db/migrate";
import { hostEntries, loadManifest, nodeArchiveUrl, type NodeEntry, type PortableEntry } from "../src/server/comfy/manifest";
import {
  NODE_MARKER,
  WeightIntegrityError,
  downloadPortableEntry,
  hostEntryInstalled,
  installNodeEntry,
  nodeMarker,
} from "../src/server/models/download";
import { bundledPaths, bundledStatus, startBundled, stopBundled, type BundledDeps } from "../src/server/comfy/bundled";
import { installModelPacks } from "../src/server/ops/models";
import { listDownloads } from "../src/server/db/accessors/model-downloads";

const REPO = process.cwd();
const windows = process.platform === "win32" && process.arch === "x64";
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-bundled-"));
  cpSync(path.join(REPO, "config", "models.json"), path.join(scratch, "config", "models.json"), { recursive: true });
  installRoot.value = scratch;
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(scratch, { recursive: true, force: true });
});

function zipOf(files: Record<string, string>): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const [name, body] of Object.entries(files)) zip.addBuffer(Buffer.from(body), name);
  zip.end();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function serve(body: Buffer, length = true) {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      urls.push(String(input));
      return new Response(new Uint8Array(body), { status: 200, headers: length ? { "content-length": String(body.length) } : {} });
    }),
  );
  return urls;
}

function touch(...parts: string[]): string {
  const file = path.join(...parts);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  return file;
}

const PORTABLE_FILES = {
  "ComfyUI_windows_portable/python_embeded/python.exe": "python",
  "ComfyUI_windows_portable/ComfyUI/main.py": "print('comfy')",
  "ComfyUI_windows_portable/ComfyUI/models/checkpoints/put_checkpoints_here": "",
};

function portableEntry(body: Buffer, overrides: Partial<PortableEntry> = {}): PortableEntry {
  return {
    id: "comfyui-portable-win32-x64",
    pack: "comfyui",
    kind: "portable",
    role: "Program",
    type: "program",
    directory: "packs/comfyui",
    repo: "Comfy-Org/ComfyUI",
    revision: "v0.0.0",
    repo_path: "portable.zip",
    size_bytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
    key_file: "ComfyUI_windows_portable/python_embeded/python.exe",
    platform: "win32-x64",
    license: "GPL-3.0",
    license_type: "open",
    ...overrides,
  };
}

describe("the comfyui pack in config/models.json", () => {
  it("is installed only on request, and pins ComfyUI's portable build by sha256 and each node by commit", () => {
    const manifest = loadManifest();
    expect(manifest.host_packs.find((pack) => pack.id === "comfyui")?.on_request).toBe(true);
    const entries = manifest.host_models.filter((entry) => entry.pack === "comfyui");
    const portable = entries.filter((entry) => entry.kind === "portable");
    expect(portable).toHaveLength(1);
    const nodes = entries.filter((entry): entry is NodeEntry => entry.kind === "node");
    expect(nodes.map((node) => node.repo).sort()).toEqual([
      "Comfy-Org/Nvidia_RTX_Nodes_ComfyUI",
      "PedroMarinhoDev/ComfyUI-Drama3",
      "flybirdxx/ComfyUI-Qwen-TTS",
      "phazei/ComfyUI-HunyuanVideo-Foley",
      "saganaki22/ComfyUI-Breeze-TTS-2",
    ]);
    for (const node of nodes) {
      expect(node.needs).toBe(portable[0].id);
      // Inside the bundled ComfyUI's own custom_nodes, where it loads them from.
      expect(node.directory.startsWith(`${portable[0].directory}/ComfyUI_windows_portable/ComfyUI/custom_nodes/`)).toBe(true);
      expect(nodeArchiveUrl(node)).toBe(`https://codeload.github.com/${node.repo}/zip/${node.revision}`);
    }
    // The speech node breaks on transformers 5, so its pin travels with it.
    expect(nodes.find((node) => node.repo.endsWith("Qwen-TTS"))!.pip.flat()).toContain("transformers==4.57.3");
    // What each node imports beyond ComfyUI's own packages travels with it too.
    // The portable build has none of these, so a ComfyUI that already had them
    // from another install proves nothing.
    const installs = (repo: string) =>
      nodes
        .find((node) => node.repo === repo)!
        .pip.flat()
        .map((arg) => arg.split("==")[0]);
    expect(installs("phazei/ComfyUI-HunyuanVideo-Foley")).toEqual(expect.arrayContaining(["diffusers", "timm", "omegaconf", "loguru"]));
    expect(installs("flybirdxx/ComfyUI-Qwen-TTS")).toEqual(
      expect.arrayContaining(["qwen-tts", "librosa", "soundfile", "sox", "onnxruntime", "accelerate"]),
    );
    expect(installs("saganaki22/ComfyUI-Breeze-TTS-2")).toEqual(expect.arrayContaining(["accelerate", "soundfile"]));
  });
});

describe.skipIf(!windows)("installing the portable build", () => {
  it("unpacks a verified archive whole and leaves no archive or staging folder behind", async () => {
    const body = await zipOf(PORTABLE_FILES);
    serve(body);
    const entry = portableEntry(body);
    expect(await hostEntryInstalled(entry, scratch)).toBe(false);
    expect(await downloadPortableEntry(entry, scratch)).toEqual({ skipped: false });
    expect(readFileSync(path.join(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "main.py"), "utf8")).toBe(
      "print('comfy')",
    );
    expect(readdirSync(path.join(scratch, "packs", "comfyui"))).toEqual(["ComfyUI_windows_portable"]);
    expect(await hostEntryInstalled(entry, scratch)).toBe(true);
    // Installed, so asking again fetches nothing.
    const urls = serve(body);
    expect(await downloadPortableEntry(entry, scratch)).toEqual({ skipped: true });
    expect(urls).toEqual([]);
  });

  it("unpacks nothing from an archive whose sha256 is not the pinned one", async () => {
    const body = await zipOf(PORTABLE_FILES);
    serve(body);
    await expect(downloadPortableEntry(portableEntry(body, { sha256: "0".repeat(64) }), scratch)).rejects.toBeInstanceOf(
      WeightIntegrityError,
    );
    expect(readdirSync(path.join(scratch, "packs", "comfyui"))).toEqual([]);
  });

  it("never overwrites a folder in the way that it did not put there", async () => {
    const body = await zipOf(PORTABLE_FILES);
    serve(body);
    const mine = touch(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "my-notes.txt");
    await expect(downloadPortableEntry(portableEntry(body), scratch)).rejects.toThrow(/already there/);
    expect(existsSync(mine)).toBe(true);
    expect(existsSync(path.join(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "main.py"))).toBe(false);
  });

  it("upgrades an older portable install when its pin changes, preserves models, user data, and custom_nodes, invalidates Valryn node markers, and trashes the previous install", async () => {
    const v1Body = await zipOf({ ...PORTABLE_FILES, "ComfyUI_windows_portable/ComfyUI/main.py": "print('v1')" });
    serve(v1Body);
    const v1 = portableEntry(v1Body, { revision: "v0.40.0" });
    expect(await downloadPortableEntry(v1, scratch)).toEqual({ skipped: false });
    const weight = touch(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "models", "checkpoints", "my.safetensors");
    const prefs = touch(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "user", "default", "comfy.settings.json");
    const userNode = touch(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "custom_nodes", "MyOwnNode", "__init__.py");
    const valrynNodeMarker = touch(
      scratch,
      "packs",
      "comfyui",
      "ComfyUI_windows_portable",
      "ComfyUI",
      "custom_nodes",
      "ComfyUI-Qwen-TTS",
      NODE_MARKER,
    );
    writeFileSync(valrynNodeMarker, "abc123\n");

    const v2Body = await zipOf({ ...PORTABLE_FILES, "ComfyUI_windows_portable/ComfyUI/main.py": "print('v2')" });
    const v2 = portableEntry(v2Body, { revision: "v0.49.0" });
    expect(await hostEntryInstalled(v2, scratch)).toBe(false);
    serve(v2Body);
    const trashed: string[] = [];
    expect(
      await downloadPortableEntry(v2, scratch, {
        trash: (paths) => {
          trashed.push(...paths);
          return [];
        },
      }),
    ).toEqual({ skipped: false });
    expect(await hostEntryInstalled(v2, scratch)).toBe(true);
    expect(readFileSync(path.join(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "main.py"), "utf8")).toBe(
      "print('v2')",
    );
    expect(existsSync(weight)).toBe(true);
    expect(existsSync(prefs)).toBe(true);
    // Both user custom_nodes and Valryn custom_nodes are preserved; Valryn's node marker is invalidated for pip reinstall.
    expect(existsSync(userNode)).toBe(true);
    expect(readFileSync(valrynNodeMarker, "utf8").trim()).toBe("portable-upgrade");
    // The old runtime was sent to OS Trash, never permanently unlinked.
    expect(trashed).toHaveLength(1);
    expect(existsSync(path.join(trashed[0], "ComfyUI", "main.py"))).toBe(true);
  });

  it("restores the old install with all models and custom_nodes intact if the swap rename fails", async () => {
    const v1Body = await zipOf({ ...PORTABLE_FILES, "ComfyUI_windows_portable/ComfyUI/main.py": "print('v1')" });
    serve(v1Body);
    const v1 = portableEntry(v1Body, { revision: "v0.40.0" });
    expect(await downloadPortableEntry(v1, scratch)).toEqual({ skipped: false });
    const weight = touch(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "models", "checkpoints", "huge.safetensors");
    const userNode = touch(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "custom_nodes", "MyOwnNode", "__init__.py");

    const v2Body = await zipOf({ ...PORTABLE_FILES, "ComfyUI_windows_portable/ComfyUI/main.py": "print('v2')" });
    const v2 = portableEntry(v2Body, { revision: "v0.49.0" });
    serve(v2Body);

    // Simulate Windows Defender locking the freshly unpacked folder on the second rename (newDir -> oldDir).
    let renames = 0;
    await expect(
      downloadPortableEntry(v2, scratch, {
        rename: async (from, to) => {
          renames += 1;
          if (renames === 2) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
          await import("node:fs/promises").then((fs) => fs.rename(from, to));
        },
      }),
    ).rejects.toThrow(/EBUSY/);

    // Old install, models, and custom_nodes must all be 100% intact.
    expect(readFileSync(path.join(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "ComfyUI", "main.py"), "utf8")).toBe(
      "print('v1')",
    );
    expect(existsSync(weight)).toBe(true);
    expect(existsSync(userNode)).toBe(true);
  });
});

describe.skipIf(!windows)("installing a custom node", () => {
  const node = () =>
    hostEntries("comfyui").find((entry): entry is NodeEntry => entry.kind === "node" && entry.repo === "flybirdxx/ComfyUI-Qwen-TTS")!;
  const python = () => path.join(scratch, "packs", "comfyui", "ComfyUI_windows_portable", "python_embeded", "python.exe");
  /** The decoder file the manifest patches, as the pinned commit has it around the patched text. */
  const decoder = (entry: NodeEntry, eol = "\n") =>
    entry.patches
      .map((patch) => `# before\n${patch.find}\n# after\n`)
      .join("")
      .replace(/\n/g, eol);
  const nodeZip = (
    entry: NodeEntry,
    files: Record<string, string> = Object.fromEntries(entry.patches.map((patch) => [patch.file, decoder(entry)])),
  ) =>
    zipOf({
      [`ComfyUI-Qwen-TTS-${entry.revision}/__init__.py`]: "NODE_CLASS_MAPPINGS = {}",
      [`ComfyUI-Qwen-TTS-${entry.revision}/nodes/speak.py`]: "pass",
      ...Object.fromEntries(Object.entries(files).map(([name, text]) => [`ComfyUI-Qwen-TTS-${entry.revision}/${name}`, text])),
    });

  it("unpacks the pinned commit into custom_nodes, runs each pip step with the bundled Python, then writes its marker", async () => {
    const entry = node();
    touch(python());
    // GitHub sends no length for a commit's zip.
    const urls = serve(await nodeZip(entry), false);
    const runs: Array<{ program: string; args: string[]; cwd: string }> = [];
    const result = await installNodeEntry(entry, scratch, {
      run: async (program, args, { cwd }) => {
        runs.push({ program, args, cwd });
      },
    });
    expect(result).toEqual({ skipped: false });
    expect(urls).toEqual([nodeArchiveUrl(entry)]);
    const target = path.join(scratch, ...entry.directory.split("/"));
    // The commit's own top folder is stripped.
    expect(readFileSync(path.join(target, "nodes", "speak.py"), "utf8")).toBe("pass");
    expect(runs).toEqual(entry.pip.map((args) => ({ program: python(), args: ["-s", "-m", "pip", ...args], cwd: target })));
    expect(readFileSync(path.join(target, NODE_MARKER), "utf8").trim()).toBe(nodeMarker(entry));
    expect(await hostEntryInstalled(entry, scratch)).toBe(true);
    expect(existsSync(`${target}.zip.part`)).toBe(false);
  });

  it("patches the Qwen3-TTS decoder's chunk seam, keeping the file's own line endings", async () => {
    const entry = node();
    // The vendored decoder's trim on both ends and its 25-code left context are what clicked at every 24 s seam.
    expect(entry.patches.map((patch) => patch.replace).join("")).toContain("left_context_size=150");
    expect(entry.patches.map((patch) => patch.replace).join("")).toContain("self.left_pad = 0");
    for (const eol of ["\n", "\r\n"]) {
      rmSync(path.join(scratch, "packs", "comfyui"), { recursive: true, force: true });
      touch(python());
      serve(await nodeZip(entry, Object.fromEntries(entry.patches.map((patch) => [patch.file, decoder(entry, eol)]))), false);
      await installNodeEntry(entry, scratch, { run: async () => {} });
      const text = readFileSync(path.join(scratch, ...entry.directory.split("/"), entry.patches[0].file), "utf8");
      for (const patch of entry.patches) {
        expect(text).toContain(patch.replace.replace(/\n/g, eol));
        expect(text).not.toContain(patch.find.replace(/\n/g, eol));
      }
      expect(text.includes("\r\n")).toBe(eol === "\r\n");
    }
  });

  it("refuses a commit its patch no longer matches, writing no marker", async () => {
    const entry = node();
    touch(python());
    serve(await nodeZip(entry, { [entry.patches[0].file]: "def chunked_decode(self, codes):\n" }), false);
    await expect(installNodeEntry(entry, scratch, { run: async () => {} })).rejects.toBeInstanceOf(WeightIntegrityError);
    expect(await hostEntryInstalled(entry, scratch)).toBe(false);
  });

  it("reads a node installed before its patches as missing, so it is installed again with them", async () => {
    const entry = node();
    touch(scratch, ...entry.directory.split("/"), "__init__.py");
    writeFileSync(path.join(scratch, ...entry.directory.split("/"), NODE_MARKER), `${entry.revision}\n`);
    expect(await hostEntryInstalled(entry, scratch)).toBe(false);
  });

  it("writes no marker when a pip step fails, so the node reads as missing and is installed again", async () => {
    const entry = node();
    touch(python());
    serve(await nodeZip(entry), false);
    await expect(
      installNodeEntry(entry, scratch, {
        run: async () => {
          throw new Error("pip exited with 1");
        },
      }),
    ).rejects.toThrow("pip exited with 1");
    expect(await hostEntryInstalled(entry, scratch)).toBe(false);
    // Its own half-installed copy is replaced on the next try, not refused as the user's.
    writeFileSync(path.join(scratch, ...entry.directory.split("/"), NODE_MARKER), "an older commit\n");
    serve(await nodeZip(entry), false);
    await installNodeEntry(entry, scratch, { run: async () => {} });
    expect(await hostEntryInstalled(entry, scratch)).toBe(true);
  });

  it("refuses before fetching when the bundled ComfyUI is not installed, or the folder is the user's own", async () => {
    const entry = node();
    const urls = serve(await nodeZip(entry), false);
    await expect(installNodeEntry(entry, scratch, { run: async () => {} })).rejects.toThrow(/Install the ComfyUI pack first/);
    touch(python());
    const theirs = touch(scratch, ...entry.directory.split("/"), "__init__.py");
    await expect(installNodeEntry(entry, scratch, { run: async () => {} })).rejects.toThrow(/not installed by Valryn/);
    expect(readFileSync(theirs, "utf8")).toBe("x");
    expect(urls).toEqual([]);
  });
});

describe.skipIf(!windows)("starting and stopping it", () => {
  let data: string;
  let alive: Set<number>;
  let answering: boolean;
  let spawned: Array<{ program: string; args: string[]; cwd?: string }>;
  let killed: number[];
  const deps = (): BundledDeps => ({
    root: scratch,
    dataDir: data,
    port: 18188,
    spawn: (program, args, options) => {
      spawned.push({ program, args, cwd: options.cwd as string });
      alive.add(4242);
      return { pid: 4242, unref: () => {}, once: () => {} } as never;
    },
    probe: async () => answering,
    owns: async (pid) => alive.has(pid),
    kill: async (pid) => {
      killed.push(pid);
      alive.delete(pid);
      answering = false;
    },
  });

  beforeEach(() => {
    data = path.join(scratch, "data");
    alive = new Set();
    answering = false;
    spawned = [];
    killed = [];
  });

  it("a recorded id running another program is not ours: it starts a new one and stops nothing", async () => {
    const paths = bundledPaths(scratch)!;
    touch(paths.python);
    touch(paths.main);
    mkdirSync(data, { recursive: true });
    writeFileSync(path.join(data, "comfyui.json"), JSON.stringify({ pid: 777, port: 18188, started_at: "2026-11-01T00:00:00.000Z" }));
    const reused: BundledDeps = {
      ...deps(),
      owns: async (pid, python) => {
        expect(python).toBe(paths.python);
        return false;
      },
    };
    expect(await bundledStatus(reused)).toMatchObject({ state: "stopped", pid: null });
    await stopBundled(reused);
    expect(killed).toEqual([]);
    answering = true;
    expect((await bundledStatus(reused)).state).toBe("other");
    await expect(stopBundled(reused)).rejects.toThrow(/not started by Valryn/);
    expect(killed).toEqual([]);
  });

  it("a process that cannot start is reported, and its error event does not end the server", async () => {
    const paths = bundledPaths(scratch)!;
    touch(paths.python);
    touch(paths.main);
    const child = new EventEmitter() as EventEmitter & { pid?: number; unref: () => void };
    child.unref = () => {};
    await expect(startBundled({ ...deps(), spawn: () => child as never })).rejects.toThrow(/did not start/);
    expect(() => child.emit("error", new Error("spawn EPERM"))).not.toThrow();
  });

  it("refuses to start before it is installed", async () => {
    expect((await bundledStatus(deps())).state).toBe("not_installed");
    await expect(startBundled(deps())).rejects.toThrow(/not installed/);
    expect(spawned).toEqual([]);
  });

  it("starts on loopback with its own Python, reads starting then running, and stops the process it started", async () => {
    const paths = bundledPaths(scratch)!;
    touch(paths.python);
    touch(paths.main);
    expect((await bundledStatus(deps())).state).toBe("stopped");

    const started = await startBundled(deps());
    expect(started).toMatchObject({ state: "starting", pid: 4242, url: "http://127.0.0.1:18188", models_dir: paths.modelsDir });
    expect(spawned).toEqual([
      {
        program: paths.python,
        args: [
          "-s",
          path.join("ComfyUI", "main.py"),
          "--windows-standalone-build",
          "--listen",
          "127.0.0.1",
          "--port",
          "18188",
          "--disable-auto-launch",
        ],
        cwd: paths.home,
      },
    ]);
    // Starting again while it starts does not start a second one.
    await startBundled(deps());
    expect(spawned).toHaveLength(1);

    answering = true;
    expect((await bundledStatus(deps())).state).toBe("running");
    expect(await stopBundled(deps())).toMatchObject({ state: "stopped", pid: null });
    expect(killed).toEqual([4242]);
    expect(existsSync(path.join(data, "comfyui.json"))).toBe(false);
  });

  it("leaves a ComfyUI it did not start alone: no second one started, and it is never stopped", async () => {
    const paths = bundledPaths(scratch)!;
    touch(paths.python);
    touch(paths.main);
    answering = true;
    expect((await bundledStatus(deps())).state).toBe("other");
    await expect(startBundled(deps())).rejects.toThrow(/did not start/);
    await expect(stopBundled(deps())).rejects.toThrow(/not started by Valryn/);
    expect(spawned).toEqual([]);
    expect(killed).toEqual([]);
  });
});

describe("install_model_packs", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
    db.prepare(
      `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at, models_dir)
      VALUES ('test-local', 'Local', 'local', 'http://127.0.0.1:8188', 0, 'connected', datetime('now'), ?)`,
    ).run(path.join(scratch, "models"));
  });
  afterEach(() => db.close());

  it("leaves the comfyui pack out of all: true, and installs it when named", async () => {
    await installModelPacks.run({ all: true, backend_id: "test-local" }, { db } as never);
    const packs = new Set(listDownloads(undefined, db).map((row) => row.pack));
    expect(packs.has("transcripts")).toBe(true);
    expect(packs.has("comfyui")).toBe(false);

    const named = await installModelPacks.run({ packs: ["comfyui"] }, { db } as never);
    expect(named).toMatchObject({ backend_id: "host", queued: hostEntries("comfyui").map((entry) => entry.id) });
  });
});
