import { describe, it, expect, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WeightIntegrityError,
  downloadFileEntry,
  downloadFolderEntry,
  entryInstalled,
  filterRepoFiles,
  matchesPattern,
  resolveWeightPath,
} from "../src/server/models/download";
import type { FileEntry, FolderEntry } from "../src/server/comfy/manifest";

/**
 * The local weights downloader writes into someone's ComfyUI folder, resumes a
 * part file across restarts, and is the only thing standing between a truncated
 * 19.5 GB transfer and a checkpoint that fails deep inside a paid render. These
 * tests cover the cases that produce a wrong file rather than an error.
 */

const BODY = Buffer.from("weights-weights-weights", "utf8");
const SHA = createHash("sha256").update(BODY).digest("hex");

function fileEntry(overrides: Partial<FileEntry> = {}): FileEntry {
  return {
    id: "test-weight",
    pack: "video",
    kind: "file",
    role: "Test",
    type: "diffusion",
    directory: "diffusion_models",
    filename: "test.safetensors",
    repo: "Org/Repo",
    revision: "a".repeat(40),
    repo_path: "diffusion_models/test.safetensors",
    size_bytes: BODY.length,
    sha256: SHA,
    license: "MIT",
    license_type: "open",
    ...overrides,
  } as FileEntry;
}

let temps: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "valryn-weights-"));
  temps.push(dir);
  return dir;
}

/** A fetch that serves `body`, honouring Range, and records every request. */
function serve(body: Buffer, options: { ignoreRange?: boolean; status?: number } = {}) {
  const calls: Array<{ url: string; range: string | null }> = [];
  const stub = vi.fn(async (input: any, init?: any) => {
    const url = String(input);
    const range = (init?.headers?.range as string | undefined) ?? null;
    calls.push({ url, range });
    if (options.status && options.status !== 200) {
      return new Response(null, { status: options.status });
    }
    const match = range && !options.ignoreRange ? /^bytes=(\d+)-$/.exec(range) : null;
    const from = match ? Number(match[1]) : 0;
    const slice = body.subarray(from);
    return new Response(new Uint8Array(slice), {
      status: match ? 206 : 200,
      headers: { "content-length": String(slice.length) },
    });
  });
  vi.stubGlobal("fetch", stub);
  return calls;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of temps) await fsp.rm(dir, { recursive: true, force: true });
  temps = [];
});

describe("weight path containment", () => {
  it("refuses a manifest directory that would escape the models folder", () => {
    const root = path.join(os.tmpdir(), "models");
    expect(() => resolveWeightPath(root, "../../etc", "passwd")).toThrow(/outside the models folder/);
    expect(() => resolveWeightPath(root, "diffusion_models", "ok.safetensors")).not.toThrow();
  });

  it("keeps a nested manifest directory inside the folder", () => {
    const root = path.join(os.tmpdir(), "models");
    const target = resolveWeightPath(root, "mmaudio/nvidia/bigvgan_v2_44khz_128band_512x", "config.json");
    expect(path.relative(root, target).startsWith("..")).toBe(false);
  });
});

describe("downloadFileEntry", () => {
  it("writes the weight and verifies its hash before moving it into place", async () => {
    const dir = await tempDir();
    serve(BODY);
    const entry = fileEntry();

    const seen: number[] = [];
    const result = await downloadFileEntry(entry, dir, { onProgress: (done) => seen.push(done) });

    expect(result.skipped).toBe(false);
    const installed = path.join(dir, "diffusion_models", "test.safetensors");
    expect(await fsp.readFile(installed)).toEqual(BODY);
    // No part file is left behind.
    await expect(fsp.stat(`${installed}.part`)).rejects.toThrow();
    expect(seen.at(-1)).toBe(BODY.length);
    expect(await entryInstalled(entry, dir)).toBe(true);
  });

  it("skips a weight already installed and verified, without a request", async () => {
    const dir = await tempDir();
    const calls = serve(BODY);
    const entry = fileEntry();
    await downloadFileEntry(entry, dir);
    const first = calls.length;

    const again = await downloadFileEntry(entry, dir);
    expect(again.skipped).toBe(true);
    // Adding a pack later must not re-fetch what is already there.
    expect(calls.length).toBe(first);
  });

  /*
    The whole point of the part file. Without a Range request an interrupted
    19.5 GB transfer costs the entire 19.5 GB again.
  */
  it("resumes a part file with a Range request instead of starting over", async () => {
    const dir = await tempDir();
    const calls = serve(BODY);
    const target = path.join(dir, "diffusion_models", "test.safetensors");
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(`${target}.part`, BODY.subarray(0, 8));

    await downloadFileEntry(fileEntry(), dir);

    expect(calls).toHaveLength(1);
    expect(calls[0].range).toBe("bytes=8-");
    expect(await fsp.readFile(target)).toEqual(BODY);
  });

  /*
    A server that ignores Range answers 200 with the whole body. Appending that
    to existing bytes produces a file of the right length made of the wrong
    bytes, which the hash then rejects — but only if the hash is checked, so
    the restart is what keeps this from depending on that.
  */
  it("restarts when a server ignores the Range request", async () => {
    const dir = await tempDir();
    serve(BODY, { ignoreRange: true });
    const target = path.join(dir, "diffusion_models", "test.safetensors");
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(`${target}.part`, BODY.subarray(0, 8));

    await downloadFileEntry(fileEntry(), dir);
    expect(await fsp.readFile(target)).toEqual(BODY);
  });

  it("discards a part file longer than the manifest says the weight is", async () => {
    const dir = await tempDir();
    const calls = serve(BODY);
    const target = path.join(dir, "diffusion_models", "test.safetensors");
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(`${target}.part`, Buffer.concat([BODY, Buffer.from("extra")]));

    await downloadFileEntry(fileEntry(), dir);
    // Not a prefix of the real file, so resuming from it is impossible.
    expect(calls[0].range).toBeNull();
    expect(await fsp.readFile(target)).toEqual(BODY);
  });

  /*
    This is the failure the empty sha256 fields used to allow: a download that
    half-completes becomes a corrupt weight that fails deep inside a paid GPU
    call. It must never reach a name ComfyUI will list.
  */
  it("discards a weight whose hash does not match and installs nothing", async () => {
    const dir = await tempDir();
    serve(Buffer.from("tampered-weights-tamper", "utf8")); // same length, different bytes
    const entry = fileEntry();

    await expect(downloadFileEntry(entry, dir)).rejects.toThrow(WeightIntegrityError);

    const target = path.join(dir, "diffusion_models", "test.safetensors");
    await expect(fsp.stat(target)).rejects.toThrow();
    // The part file goes too: it has the right length and the wrong bytes, so
    // leaving it would make the next attempt resume straight into the failure.
    await expect(fsp.stat(`${target}.part`)).rejects.toThrow();
    expect(await entryInstalled(entry, dir)).toBe(false);
  });

  it("refuses before writing when upstream offers a different length", async () => {
    const dir = await tempDir();
    serve(Buffer.from("short", "utf8"));

    await expect(downloadFileEntry(fileEntry(), dir)).rejects.toThrow(/pinned revision may have been replaced/);
    const target = path.join(dir, "diffusion_models", "test.safetensors");
    await expect(fsp.stat(target)).rejects.toThrow();
  });

  it("reports an HTTP failure rather than installing an empty file", async () => {
    const dir = await tempDir();
    serve(BODY, { status: 404 });
    await expect(downloadFileEntry(fileEntry(), dir)).rejects.toThrow(/HTTP 404/);
  });

  it("stops when the caller aborts", async () => {
    const dir = await tempDir();
    serve(BODY);
    const controller = new AbortController();
    controller.abort();
    await expect(downloadFileEntry(fileEntry(), dir, { signal: controller.signal })).rejects.toThrow();
  });

  /*
    A dead connection sends nothing and never errors. Without a limit it held
    the one-at-a-time installer until a restart.
  */
  it("fails a transfer that stops sending, keeping what arrived for a resume", async () => {
    const dir = await tempDir();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(BODY.subarray(0, 5)));
              },
            }),
            { status: 200, headers: { "content-length": String(BODY.length) } },
          ),
      ),
    );

    await expect(downloadFileEntry(fileEntry(), dir, { stallMs: 50 })).rejects.toThrow(/sent nothing/);
    const part = path.join(dir, "diffusion_models", "test.safetensors.part");
    expect((await fsp.stat(part)).size).toBe(5);
  });
});

describe("folder entries", () => {
  const folder = (overrides: Partial<FolderEntry> = {}): FolderEntry =>
    ({
      id: "bigvgan-44khz",
      pack: "sfx",
      kind: "folder",
      role: "Vocoder",
      type: "vocoder",
      directory: "mmaudio/nvidia/bigvgan",
      repo: "nvidia/bigvgan",
      revision: "b".repeat(40),
      key_file: "bigvgan_generator.pt",
      allow: ["bigvgan_generator.pt", "config.json"],
      size_bytes: 1024,
      license: "MIT",
      license_type: "open",
      sha256: null,
      ...overrides,
    }) as FolderEntry;

  it("matches the manifest's prefix patterns and nothing else", () => {
    expect(matchesPattern("speech_tokenizer/*", "speech_tokenizer/model.safetensors")).toBe(true);
    expect(matchesPattern("speech_tokenizer/*", "tokenizer/model.safetensors")).toBe(false);
    expect(matchesPattern("config.json", "config.json")).toBe(true);
    expect(matchesPattern("config.json", "other_config.json")).toBe(false);
  });

  it("keeps the download to the allow-list, dropping optimizer state", () => {
    const files = [
      { path: "bigvgan_generator.pt" },
      { path: "config.json" },
      { path: "bigvgan_discriminator_optimizer.pt" },
      { path: "bigvgan_generator_3msteps.pt" },
    ];
    expect(filterRepoFiles(folder(), files).map((f) => f.path)).toEqual(["bigvgan_generator.pt", "config.json"]);
  });

  /*
    Qwen3-TTS loads `<model>/speech_tokenizer/` and its node also keeps the
    standalone tokenizer folder, byte-identical: the bundled copy is linked
    from the standalone one, never fetched a second time, and fetched when the
    standalone copy differs.
  */
  describe("links", () => {
    const tokenizer = Buffer.alloc(2 * 1024 * 1024, 3);
    const tokenizerSha = createHash("sha256").update(tokenizer).digest("hex");
    const weight = Buffer.alloc(2 * 1024 * 1024, 9);
    const tts = () =>
      folder({
        id: "qwen3-tts-12hz-1.7b-base",
        directory: "qwen-tts/Base",
        allow: undefined,
        key_file: "model.safetensors",
        links: { "speech_tokenizer/": "qwen-tts/Tokenizer/" },
      });
    function serveTts(fetched: string[]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: any) => {
          const url = String(input);
          if (url.includes("/api/models/")) {
            return new Response(
              JSON.stringify([
                {
                  type: "file",
                  path: "speech_tokenizer/model.safetensors",
                  size: tokenizer.length,
                  oid: "x",
                  lfs: { oid: tokenizerSha, size: tokenizer.length },
                },
                { type: "file", path: "model.safetensors", size: weight.length },
              ]),
              { status: 200 },
            );
          }
          fetched.push(url.split("/resolve/")[1].split("/").slice(1).join("/"));
          const body = url.includes("speech_tokenizer") ? tokenizer : weight;
          return new Response(new Uint8Array(body), { status: 200, headers: { "content-length": String(body.length) } });
        }),
      );
    }

    it("hard-links a bundled file the standalone entry already holds", async () => {
      const dir = await tempDir();
      await fsp.mkdir(path.join(dir, "qwen-tts/Tokenizer"), { recursive: true });
      await fsp.writeFile(path.join(dir, "qwen-tts/Tokenizer/model.safetensors"), tokenizer);
      const fetched: string[] = [];
      serveTts(fetched);

      await downloadFolderEntry(tts(), dir);

      expect(fetched).toEqual(["model.safetensors"]);
      const linked = await fsp.stat(path.join(dir, "qwen-tts/Base/speech_tokenizer/model.safetensors"));
      const source = await fsp.stat(path.join(dir, "qwen-tts/Tokenizer/model.safetensors"));
      expect(linked.ino).toBe(source.ino);
      expect(linked.nlink).toBe(2);
    });

    it("fetches the bundled file when the standalone copy differs or is missing", async () => {
      const dir = await tempDir();
      await fsp.mkdir(path.join(dir, "qwen-tts/Tokenizer"), { recursive: true });
      await fsp.writeFile(path.join(dir, "qwen-tts/Tokenizer/model.safetensors"), Buffer.alloc(tokenizer.length, 4));
      const fetched: string[] = [];
      serveTts(fetched);

      await downloadFolderEntry(tts(), dir);

      expect(fetched).toEqual(["speech_tokenizer/model.safetensors", "model.safetensors"]);
      expect((await fsp.stat(path.join(dir, "qwen-tts/Base/speech_tokenizer/model.safetensors"))).nlink).toBe(1);
    });
  });

  /*
    The key file proves the folder is complete, so it has to land last: a
    staging interrupted midway must read as absent and be restaged, not hand a
    custom node a folder missing the weight it loads.
  */
  it("fetches the key file last so an interrupted folder reads as absent", async () => {
    const dir = await tempDir();
    const key = Buffer.alloc(2 * 1024 * 1024, 7);
    const config = Buffer.from("{}", "utf8");
    const order: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        if (url.includes("/api/models/")) {
          return new Response(
            JSON.stringify([
              { type: "file", path: "config.json", size: config.length },
              { type: "file", path: "bigvgan_generator.pt", size: key.length },
              { type: "file", path: "bigvgan_discriminator_optimizer.pt", size: 999 },
            ]),
            { status: 200 },
          );
        }
        const name = url.split("/").pop()!;
        order.push(name);
        const body = name === "config.json" ? config : key;
        return new Response(new Uint8Array(body), { status: 200, headers: { "content-length": String(body.length) } });
      }),
    );

    await downloadFolderEntry(folder(), dir);

    expect(order).toEqual(["config.json", "bigvgan_generator.pt"]);
    expect(order).not.toContain("bigvgan_discriminator_optimizer.pt");
    expect(await entryInstalled(folder(), dir)).toBe(true);
  });

  it("writes an empty file the revision lists instead of failing on it", async () => {
    const dir = await tempDir();
    const key = Buffer.alloc(2 * 1024 * 1024, 7);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        if (String(input).includes("/api/models/")) {
          return new Response(
            JSON.stringify([
              { type: "file", path: "config.json", size: 0 },
              { type: "file", path: "bigvgan_generator.pt", size: key.length },
            ]),
            { status: 200 },
          );
        }
        return new Response(new Uint8Array(key), { status: 200, headers: { "content-length": String(key.length) } });
      }),
    );

    await downloadFolderEntry(folder(), dir);
    expect((await fsp.stat(path.join(dir, "mmaudio/nvidia/bigvgan/config.json"))).size).toBe(0);
    expect(await entryInstalled(folder(), dir)).toBe(true);
  });

  it("discards a folder file whose bytes do not match the hash its revision lists", async () => {
    const dir = await tempDir();
    const key = Buffer.alloc(2 * 1024 * 1024, 7);
    const config = Buffer.from("{}", "utf8");
    const blob = createHash("sha1")
      .update(`blob ${config.length}`)
      .update(Buffer.from([0]))
      .update(config)
      .digest("hex");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        if (url.includes("/api/models/")) {
          return new Response(
            JSON.stringify([
              { type: "file", path: "config.json", size: config.length, oid: blob },
              { type: "file", path: "bigvgan_generator.pt", size: key.length, oid: "x", lfs: { oid: "0".repeat(64), size: key.length } },
            ]),
            { status: 200 },
          );
        }
        const body = url.endsWith("config.json") ? config : key;
        return new Response(new Uint8Array(body), { status: 200, headers: { "content-length": String(body.length) } });
      }),
    );

    await expect(downloadFolderEntry(folder(), dir)).rejects.toBeInstanceOf(WeightIntegrityError);
    // The small file matched its git blob id and landed; the weight did not, and nothing claims the folder complete.
    expect((await fsp.stat(path.join(dir, "mmaudio/nvidia/bigvgan/config.json"))).size).toBe(config.length);
    expect(await entryInstalled(folder(), dir)).toBe(false);
    await expect(fsp.stat(path.join(dir, "mmaudio/nvidia/bigvgan/bigvgan_generator.pt.part"))).rejects.toThrow();
  });

  it("refuses a revision whose tree has no key file", async () => {
    const dir = await tempDir();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify([{ type: "file", path: "config.json", size: 2 }]), { status: 200 })),
    );
    await expect(downloadFolderEntry(folder(), dir)).rejects.toThrow(/could never be proven complete/);
  });

  it("reports a revision that no longer exists", async () => {
    const dir = await tempDir();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    await expect(downloadFolderEntry(folder(), dir)).rejects.toThrow(/Could not list/);
  });
});
