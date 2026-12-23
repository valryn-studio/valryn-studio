import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import yazl from "yazl";

/*
  Host packs: what Valryn installs for itself on this computer whatever the
  provider (Transcripts: whisper.cpp and its weights; Voice clean-up:
  DeepFilterNet). Covered here: where each program is looked for, that a release archive is unpacked only when its
  sha256 is the pinned one and only the files the manifest names leave it, and
  that the pack installs through the ordinary queue with no connection and
  without bringing a connection's packs along. The network is mocked.
*/

const installRoot = vi.hoisted(() => ({ value: process.cwd() }));
vi.mock("../src/server/install-root", () => ({ installRoot: () => installRoot.value }));
// The ops queue installs; nothing here drains the queue into a real download.
vi.mock("../src/server/models/installer", async (original) => ({
  ...(await original<typeof import("../src/server/models/installer")>()),
  startInstaller: async () => {},
}));

import { migrate } from "../src/server/db/migrate";
import { hostEntries, loadManifest, type ArchiveEntry, type BinaryEntry } from "../src/server/comfy/manifest";
import { WeightIntegrityError, downloadArchiveEntry, downloadEntry } from "../src/server/models/download";
import { deepFilterBinary } from "../src/server/media/deep-filter";
import { runOneDownload } from "../src/server/models/installer";
import { assertHostPackInstalled } from "../src/server/models/host";
import { cancelModelInstall, installModelPacks, listModelPacks } from "../src/server/ops/models";
import { listDownloads, nextQueuedDownload } from "../src/server/db/accessors/model-downloads";
import { whisperBinary, whisperMissing, whisperModels } from "../src/server/media/whisper";

const REPO = process.cwd();
const EXE = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
const FILTER = process.platform === "win32" ? "deep-filter.exe" : "deep-filter";
const saved = {
  whisper: process.env.VALRYN_WHISPER,
  models: process.env.VALRYN_WHISPER_MODELS,
  filter: process.env.VALRYN_DEEP_FILTER,
  path: process.env.PATH,
};
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-host-"));
  // The manifest is read from the install folder, so the scratch install gets the real one.
  cpSync(path.join(REPO, "config", "models.json"), path.join(scratch, "config", "models.json"), { recursive: true });
  installRoot.value = scratch;
  delete process.env.VALRYN_WHISPER;
  delete process.env.VALRYN_WHISPER_MODELS;
  delete process.env.VALRYN_DEEP_FILTER;
  process.env.PATH = "";
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(scratch, { recursive: true, force: true });
  for (const [name, value] of [
    ["VALRYN_WHISPER", saved.whisper],
    ["VALRYN_WHISPER_MODELS", saved.models],
    ["VALRYN_DEEP_FILTER", saved.filter],
    ["PATH", saved.path],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function touch(...parts: string[]): string {
  const file = path.join(...parts);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  return file;
}

describe("resolving whisper.cpp", () => {
  it("is missing when nothing names, bundles or holds it on PATH, and says which pack entries are", () => {
    expect(whisperBinary()).toBeNull();
    expect(whisperModels()).toBeNull();
    expect(whisperMissing()).toEqual(["whisper-cli", "whisper-large-v3-turbo", "whisper-vad-silero"]);
  });

  it("looks on PATH last, in the install folder before it, and takes VALRYN_WHISPER first, as given", () => {
    const onPath = touch(scratch, "elsewhere", EXE);
    process.env.PATH = path.join(scratch, "elsewhere");
    expect(whisperBinary()).toBe(onPath);

    const bundled = touch(scratch, "packs", "whisper", EXE);
    expect(whisperBinary()).toBe(bundled);

    // An override that does not exist is not quietly replaced by the bundled copy.
    process.env.VALRYN_WHISPER = path.join(scratch, "not-there", EXE);
    expect(whisperBinary()).toBe(process.env.VALRYN_WHISPER);
  });

  it("no longer looks in the per-user Programs folder", () => {
    const saved = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = path.join(scratch, "appdata");
    touch(scratch, "appdata", "Programs", "whisper", EXE);
    try {
      expect(whisperBinary()).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = saved;
    }
  });

  it("reads the weights from the install folder, by the file names config/models.json pins, or from VALRYN_WHISPER_MODELS", () => {
    const files = hostEntries("transcripts").flatMap((entry) => (entry.kind === "file" ? [entry.filename] : []));
    expect(files).toHaveLength(2);
    for (const name of files) touch(scratch, "packs", "whisper", "models", name);
    expect(whisperModels()).toEqual({
      model: path.join(scratch, "packs", "whisper", "models", files[0]),
      vad: path.join(scratch, "packs", "whisper", "models", files[1]),
    });
    expect(whisperMissing()).toEqual(["whisper-cli"]);

    process.env.VALRYN_WHISPER_MODELS = path.join(scratch, "other");
    expect(whisperModels()).toBeNull();
    for (const name of files) touch(scratch, "other", name);
    expect(whisperModels()?.model).toBe(path.join(scratch, "other", files[0]));
  });
});

describe("resolving DeepFilterNet", () => {
  it("is missing when nothing names, bundles or holds it on PATH", () => {
    expect(deepFilterBinary()).toBeNull();
  });

  it("looks on PATH last, in the install folder before it, and takes VALRYN_DEEP_FILTER first, as given", () => {
    const onPath = touch(scratch, "elsewhere", FILTER);
    process.env.PATH = path.join(scratch, "elsewhere");
    expect(deepFilterBinary()).toBe(onPath);

    const bundled = touch(scratch, "bundled", "deep-filter", FILTER);
    expect(deepFilterBinary()).toBe(bundled);

    process.env.VALRYN_DEEP_FILTER = path.join(scratch, "not-there", FILTER);
    expect(deepFilterBinary()).toBe(process.env.VALRYN_DEEP_FILTER);
  });

  it("no longer looks in the per-user Programs folder", () => {
    const before = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = path.join(scratch, "appdata");
    touch(scratch, "appdata", "Programs", "deep-filter", FILTER);
    try {
      expect(deepFilterBinary()).toBeNull();
    } finally {
      if (before === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = before;
    }
  });
});

describe("a release executable", () => {
  const body = Buffer.from("deep-filter, the program");
  const entry = (overrides: Partial<BinaryEntry> = {}): BinaryEntry => ({
    id: "deep-filter-win32-x64",
    pack: "voice",
    kind: "binary",
    filename: "deep-filter.exe",
    role: "Voice clean-up",
    type: "executable",
    directory: "bundled/deep-filter",
    repo: "Rikorose/DeepFilterNet",
    revision: "v0.0.0",
    repo_path: "deep-filter-0.0.0-x86_64-pc-windows-msvc.exe",
    size_bytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
    platform: "win32-x64",
    license: "MIT",
    license_type: "open",
    ...overrides,
  });

  it("is fetched from its pinned release and saved under its own name in the install folder", async () => {
    const urls = serve(body);
    expect(await downloadEntry(entry(), scratch)).toEqual({ skipped: false });
    expect(urls).toEqual([
      "https://github.com/Rikorose/DeepFilterNet/releases/download/v0.0.0/deep-filter-0.0.0-x86_64-pc-windows-msvc.exe",
    ]);
    expect(readdirSync(path.join(scratch, "bundled", "deep-filter"))).toEqual(["deep-filter.exe"]);
    // Verified in place: asked again, nothing is fetched.
    expect(await downloadEntry(entry(), scratch)).toEqual({ skipped: true });
    expect(urls).toHaveLength(1);
  });

  it("is refused and discarded when its sha256 is not the pinned one: no program is left to run", async () => {
    serve(body);
    await expect(downloadEntry(entry({ sha256: "0".repeat(64) }), scratch)).rejects.toBeInstanceOf(WeightIntegrityError);
    expect(readdirSync(path.join(scratch, "bundled", "deep-filter"))).toEqual([]);
  });

  it("is pinned per platform in config/models.json, and only this platform's build is offered", () => {
    const builds = loadManifest().host_models.filter((item) => item.pack === "voice");
    expect(builds.map((item) => item.kind === "binary" && item.platform).sort()).toEqual(["darwin-arm64", "win32-x64"]);
    const here = `${process.platform}-${process.arch}`;
    expect(hostEntries("voice").map((item) => item.id)).toEqual(
      builds.filter((item) => item.kind === "binary" && item.platform === here).map((item) => item.id),
    );
  });
});

/** A release zip like whisper.cpp's: everything under Release/, with files the manifest does not name. */
function releaseZip(): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from("the recognizer"), "Release/whisper-cli.exe");
  zip.addBuffer(Buffer.from("a library ".repeat(400)), "Release/whisper.dll");
  zip.addBuffer(Buffer.from("cpu"), "Release/ggml-cpu-x64.dll", { compress: false });
  zip.addBuffer(Buffer.from("not asked for"), "Release/whisper-server.exe");
  zip.addBuffer(Buffer.from("not asked for"), "Release/SDL2.dll");
  zip.end();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function archiveEntry(body: Buffer, overrides: Partial<ArchiveEntry> = {}): ArchiveEntry {
  return {
    id: "whisper-cli",
    pack: "transcripts",
    kind: "archive",
    role: "Recognizer",
    type: "executable",
    directory: "packs/whisper",
    repo: "ggml-org/whisper.cpp",
    revision: "b0000",
    repo_path: "whisper-bin-x64.zip",
    size_bytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
    key_file: "whisper-cli.exe",
    files: ["whisper.dll", "ggml*", "whisper-cli.exe"],
    platform: "win32-x64",
    license: "MIT",
    license_type: "open",
    ...overrides,
  };
}

function serve(body: Buffer) {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      urls.push(String(input));
      return new Response(new Uint8Array(body), { status: 200, headers: { "content-length": String(body.length) } });
    }),
  );
  return urls;
}

describe("a release archive", () => {
  it("is fetched from its pinned release and unpacked to the files the manifest names, flat, and nothing else", async () => {
    const body = await releaseZip();
    const urls = serve(body);
    expect(await downloadArchiveEntry(archiveEntry(body), scratch)).toEqual({ skipped: false });
    expect(urls).toEqual(["https://github.com/ggml-org/whisper.cpp/releases/download/b0000/whisper-bin-x64.zip"]);
    expect(readdirSync(path.join(scratch, "packs", "whisper")).sort()).toEqual(["ggml-cpu-x64.dll", "whisper-cli.exe", "whisper.dll"]);
    if (process.platform === "win32") expect(whisperBinary()).toBe(path.join(scratch, "packs", "whisper", "whisper-cli.exe"));
    // Installed: asked again, nothing is fetched.
    expect(await downloadArchiveEntry(archiveEntry(body), scratch)).toEqual({ skipped: true });
    expect(urls).toHaveLength(1);
  });

  it("is refused and discarded when its sha256 is not the pinned one: nothing is unpacked", async () => {
    const body = await releaseZip();
    serve(body);
    const entry = archiveEntry(body, { sha256: "0".repeat(64) });
    await expect(downloadArchiveEntry(entry, scratch)).rejects.toBeInstanceOf(WeightIntegrityError);
    expect(existsSync(path.join(scratch, "packs", "whisper")) ? readdirSync(path.join(scratch, "packs", "whisper")) : []).toEqual([]);
  });

  it("pins every Transcripts file in config/models.json with a sha256, and the executable to this repository's release", () => {
    const manifest = loadManifest();
    expect(manifest.host_packs.map((pack) => pack.id)).toEqual(["transcripts", "voice", "faces", "comfyui"]);
    // A node is pinned by its commit instead, which fixes its content.
    for (const entry of manifest.host_models) {
      if (entry.kind === "node") expect(entry.revision).toMatch(/^[a-f0-9]{40}$/);
      // Packages are pinned by version on PyPI, which keeps their bytes: a version is never re-uploaded.
      else if (entry.kind === "pip") for (const pin of entry.packages) expect(pin).toMatch(/^[\w.-]+==[\w.+!-]+$/);
      else expect(entry.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    // A host pack is not a connection's pack: Modal never stages it and no connection is measured against it.
    for (const id of ["transcripts", "voice", "faces"]) {
      expect(manifest.packs.some((pack) => pack.id === id)).toBe(false);
      expect(manifest.models.some((model) => model.pack === id)).toBe(false);
    }
  });
});

describe("the Transcripts pack", () => {
  let db: Database.Database;
  const ctx = () => ({ db }) as never;
  const windows = process.platform === "win32" && process.arch === "x64";
  const expected = windows
    ? ["whisper-cli", "whisper-large-v3-turbo", "whisper-vad-silero"]
    : ["whisper-large-v3-turbo", "whisper-vad-silero"];

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
  });
  afterEach(() => db.close());

  it("installs to this computer with no connection, brings no other pack, and is listed like any pack", async () => {
    const before = await listModelPacks.run({}, ctx());
    const listed = before.packs.find((pack) => pack.id === "transcripts")!;
    expect(listed).toMatchObject({
      name: "Whisper transcripts",
      category: "finishing",
      host: true,
      available: true,
      installed: false,
      installed_count: 0,
      entry_count: expected.length,
    });
    expect(listed.entries.map((entry) => entry.id)).toEqual(expected);

    const result = await installModelPacks.run({ packs: ["transcripts"] }, ctx());
    expect(result).toMatchObject({ backend_id: "host", started: true, queued: expected, already_installed: [] });
    // Only its own entries: the required Video pack is a connection's, and is not queued with it.
    expect(listDownloads(undefined, db).map((row) => [row.model_id, row.backend_id, row.pack])).toEqual(
      expected.map((id) => [id, null, "transcripts"]),
    );
    // Asked twice, nothing is queued twice.
    expect(await installModelPacks.run({ packs: ["transcripts"] }, ctx())).toMatchObject({
      started: false,
      queued: [],
      already_queued: expected,
    });
    expect((await listModelPacks.run({}, ctx())).host_downloads).toBe(expected.length);

    // The installer runs a host row into the install folder, with no connection to ask for a models folder.
    const row = nextQueuedDownload(db)!;
    expect(row).toMatchObject({ model_id: expected[0], backend_id: null });
    const calls: Array<{ id: string; root: string }> = [];
    await runOneDownload(row, db, {
      download: async (entry, root) => {
        calls.push({ id: entry.id, root });
        return { skipped: false };
      },
    });
    expect(calls).toEqual([{ id: expected[0], root: scratch }]);
    expect(db.prepare("SELECT status, sha256_ok FROM model_downloads WHERE id = ?").get(row.id)).toEqual({ status: "done", sha256_ok: 1 });

    // Stop cancels what is left of the pack.
    expect(await cancelModelInstall.run({ pack: "transcripts" }, ctx())).toMatchObject({
      backend_id: "host",
      canceled: expected.length - 1,
    });
    expect((await listModelPacks.run({}, ctx())).host_downloads).toBe(0);
  });

  it("refuses work that needs it with the pack and files to install as missing_models, and passes once they are there", async () => {
    const refusal = await assertHostPackInstalled("transcripts").catch((error) => error);
    expect(refusal).toMatchObject({ status: 409 });
    expect(refusal.message).toContain('install_model_packs({packs: ["transcripts"]})');
    expect(refusal.message).not.toMatch(/LOCALAPPDATA|README/);
    expect(refusal.data.missing_models).toEqual([
      {
        backend_id: "host",
        backend_name: "This computer",
        models: expected.map((id) => expect.objectContaining({ id, pack: "transcripts", pack_name: "Whisper transcripts" })),
      },
    ]);

    touch(scratch, "packs", "whisper", EXE);
    for (const entry of hostEntries("transcripts"))
      if (entry.kind === "file") touch(scratch, ...entry.directory.split("/"), entry.filename);
    await expect(assertHostPackInstalled("transcripts")).resolves.toBeUndefined();
    expect((await listModelPacks.run({}, ctx())).packs.find((pack) => pack.id === "transcripts")).toMatchObject({ installed: true });
    // Nothing to fetch: installing again queues nothing.
    expect(await installModelPacks.run({ packs: ["transcripts"] }, ctx())).toMatchObject({ started: false, queued: [] });
  });
});

describe("the Voice clean-up pack", () => {
  let db: Database.Database;
  const ctx = () => ({ db }) as never;
  const builds = () => hostEntries("voice").map((entry) => entry.id);

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
  });
  afterEach(() => db.close());

  it("is listed and installed like Transcripts, alone, and reads installed once the program resolves", async () => {
    const listed = (await listModelPacks.run({}, ctx())).packs.find((pack) => pack.id === "voice")!;
    expect(listed).toMatchObject({
      name: "DeepFilterNet clean-up",
      category: "finishing",
      host: true,
      installed: builds().length === 0,
      entry_count: builds().length,
    });
    const result = await installModelPacks.run({ packs: ["voice"] }, ctx());
    expect(result).toMatchObject({ backend_id: "host", queued: builds() });
    expect(listDownloads(undefined, db).map((row) => [row.model_id, row.backend_id, row.pack])).toEqual(
      builds().map((id) => [id, null, "voice"]),
    );

    touch(scratch, "bundled", "deep-filter", FILTER);
    await expect(assertHostPackInstalled("voice")).resolves.toBeUndefined();
    expect((await listModelPacks.run({}, ctx())).packs.find((pack) => pack.id === "voice")).toMatchObject({ installed: true });
  });

  it("refuses work that needs it, naming the pack, while the program is nowhere", async () => {
    const refusal = await assertHostPackInstalled("voice").catch((error) => error);
    expect(refusal).toMatchObject({ status: 409 });
    if (builds().length) {
      expect(refusal.message).toContain('install_model_packs({packs: ["voice"]})');
      expect(refusal.data.missing_models[0]).toMatchObject({
        backend_id: "host",
        models: builds().map((id) => expect.objectContaining({ id, pack: "voice", pack_name: "DeepFilterNet clean-up" })),
      });
    } else {
      expect(refusal.message).toContain("VALRYN_DEEP_FILTER");
    }
  });
});
