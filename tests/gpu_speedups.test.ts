import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/*
  The GPU speed-ups of two host packs (`gpu` in config/models.json):
  whisper.cpp's CUDA build in Transcripts, and onnxruntime's CUDA build for the
  face tools, installed with pip into a folder of its own. Covered here: they
  are offered only on a machine with an NVIDIA GPU, never required, installed
  without touching the Python that installs them, and used when there with the
  CPU kept as the fallback. Programs are faked; nothing is downloaded.
*/

const installRoot = vi.hoisted(() => ({ value: process.cwd() }));
vi.mock("../src/server/install-root", () => ({ installRoot: () => installRoot.value }));

/** What the faked execFile does with a program, or null to run it for real. */
const fakeExec = vi.hoisted(() => ({
  handle: null as null | ((program: string, args: string[]) => { stdout?: string; stderr?: string; error?: Error }),
  calls: [] as string[],
}));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const execFile = (program: string, args: string[], options: unknown, callback?: (error: Error | null, result?: unknown) => void) => {
    const done = typeof options === "function" ? (options as typeof callback) : callback;
    if (!fakeExec.handle) return (real.execFile as unknown as (...a: unknown[]) => unknown)(program, args, options, callback);
    fakeExec.calls.push(program);
    const outcome = fakeExec.handle(program, args);
    queueMicrotask(() =>
      outcome.error ? done!(outcome.error) : done!(null, { stdout: outcome.stdout ?? "", stderr: outcome.stderr ?? "" }),
    );
    return {} as never;
  };
  return { ...real, default: { ...real, execFile }, execFile };
});

import { hostEntries, loadManifest, type PipEntry } from "../src/server/comfy/manifest";
import { WeightIntegrityError, hostEntryInstalled, installPipEntry } from "../src/server/models/download";
import { assertHostPackInstalled, missingHostEntries } from "../src/server/models/host";
import { resetWhisperGpu, transcribeLocally, whisperGpuBinary, whisperMissing } from "../src/server/media/whisper";
import { faceGpuLib, runFaceTool } from "../src/server/media/face-tools";

const REPO = process.cwd();
const WINDOWS_X64 = process.platform === "win32" && process.arch === "x64";
const EXE = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
const saved = {
  gpu: process.env.VALRYN_HOST_GPU,
  whisper: process.env.VALRYN_WHISPER,
  models: process.env.VALRYN_WHISPER_MODELS,
  path: process.env.PATH,
};
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-gpu-"));
  cpSync(path.join(REPO, "config", "models.json"), path.join(scratch, "config", "models.json"), { recursive: true });
  installRoot.value = scratch;
  delete process.env.VALRYN_WHISPER;
  delete process.env.VALRYN_WHISPER_MODELS;
  process.env.PATH = "";
  fakeExec.handle = null;
  fakeExec.calls = [];
  resetWhisperGpu();
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
  for (const [name, value] of [
    ["VALRYN_HOST_GPU", saved.gpu],
    ["VALRYN_WHISPER", saved.whisper],
    ["VALRYN_WHISPER_MODELS", saved.models],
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

/** whisper.cpp's CPU build and its weights, installed in the scratch install folder. */
function installCpuWhisper(): string {
  for (const entry of hostEntries("transcripts")) if (entry.kind === "file") touch(scratch, ...entry.directory.split("/"), entry.filename);
  return touch(scratch, "packs", "whisper", EXE);
}

const speedUps = (pack: string) =>
  hostEntries(pack)
    .filter((entry) => "gpu" in entry && entry.gpu)
    .map((entry) => entry.id);

describe("the GPU speed-ups in config/models.json", () => {
  it("are offered only on a machine with an NVIDIA GPU", () => {
    process.env.VALRYN_HOST_GPU = "none";
    expect(speedUps("transcripts")).toEqual([]);
    expect(speedUps("faces")).toEqual([]);
    process.env.VALRYN_HOST_GPU = "nvidia";
    expect(speedUps("transcripts")).toEqual(WINDOWS_X64 ? ["whisper-cli-cuda"] : []);
    expect(speedUps("faces")).toEqual(WINDOWS_X64 ? ["face-gpu-runtime"] : []);
  });

  it("pin what they install: the CUDA build by its sha256, the GPU runtime by each package's version", () => {
    const manifest = loadManifest();
    const cuda = manifest.host_models.find((entry) => entry.id === "whisper-cli-cuda")!;
    expect(cuda).toMatchObject({
      kind: "archive",
      gpu: "nvidia",
      repo: "ggml-org/whisper.cpp",
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    // The same release as the CPU build, so both run the same whisper.cpp.
    expect(cuda.revision).toBe(manifest.host_models.find((entry) => entry.id === "whisper-cli")!.revision);
    const runtime = manifest.host_models.find((entry) => entry.id === "face-gpu-runtime") as PipEntry;
    expect(runtime).toMatchObject({ kind: "pip", gpu: "nvidia", python: "faces" });
    expect(runtime.packages[0]).toMatch(/^onnxruntime-gpu==/);
  });

  it.runIf(WINDOWS_X64)("are offered but never required: a pack without its speed-up still runs", async () => {
    process.env.VALRYN_HOST_GPU = "nvidia";
    installCpuWhisper();
    expect(whisperMissing()).toEqual([]);
    await expect(assertHostPackInstalled("transcripts")).resolves.toBeUndefined();
    expect((await missingHostEntries("transcripts")).map((entry) => entry.id)).toEqual(["whisper-cli-cuda"]);

    // A weight counts by its exact size; the file is extended to it without writing anything.
    for (const entry of hostEntries("faces"))
      if (entry.kind === "file") truncateSync(touch(scratch, ...entry.directory.split("/"), entry.filename), entry.size_bytes);
    await expect(assertHostPackInstalled("faces")).resolves.toBeUndefined();
    expect((await missingHostEntries("faces")).map((entry) => entry.id)).toEqual(["face-gpu-runtime"]);
  });
});

describe("installing a pip entry", () => {
  const entry = (): PipEntry => ({ ...(loadManifest().host_models.find((item) => item.id === "face-gpu-runtime") as PipEntry) });
  const target = () => path.join(scratch, "packs", "faces", "gpu");

  it("installs every pin with no dependencies and no builds into a staging folder, then puts it in place with its marker", async () => {
    const pip = entry();
    const calls: string[][] = [];
    const run = async (program: string, args: string[]) => {
      calls.push([program, ...args]);
      touch(args[args.indexOf("--target") + 1], ...pip.key_file.split("/"));
    };
    await expect(installPipEntry(pip, scratch, { python: async () => "py", run })).resolves.toEqual({ skipped: false });
    expect(calls).toEqual([
      [
        "py",
        "-I",
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "--no-input",
        "--no-deps",
        "--only-binary=:all:",
        "--target",
        `${target()}.part`,
        ...pip.packages,
      ],
    ]);
    expect(existsSync(path.join(target(), ...pip.key_file.split("/")))).toBe(true);
    expect(existsSync(`${target()}.part`)).toBe(false);
    expect(await hostEntryInstalled(pip, scratch)).toBe(true);
    // Installed again with nothing run.
    await expect(installPipEntry(pip, scratch, { python: async () => "py", run })).resolves.toEqual({ skipped: true });
    expect(calls).toHaveLength(1);
    // A changed pin reads as not installed, so it installs again.
    expect(await hostEntryInstalled({ ...pip, packages: [...pip.packages.slice(1), "onnxruntime-gpu==9.9.9"] }, scratch)).toBe(false);
  });

  it("leaves nothing behind when pip fails or installs without the key file", async () => {
    const pip = entry();
    await expect(
      installPipEntry(pip, scratch, {
        python: async () => "py",
        run: async () => {
          throw new Error("pip failed");
        },
      }),
    ).rejects.toThrow("pip failed");
    expect(existsSync(target())).toBe(false);
    expect(existsSync(`${target()}.part`)).toBe(false);
    await expect(installPipEntry(pip, scratch, { python: async () => "py", run: async () => {} })).rejects.toBeInstanceOf(
      WeightIntegrityError,
    );
    expect(existsSync(target())).toBe(false);
  });

  it("refuses a folder Valryn did not install, and an install with no Python to run pip", async () => {
    const pip = entry();
    const own = touch(target(), "mine.txt");
    await expect(installPipEntry(pip, scratch, { python: async () => "py", run: async () => {} })).rejects.toThrow(
      /not installed by Valryn/,
    );
    expect(existsSync(own)).toBe(true);
    rmSync(target(), { recursive: true });
    await expect(installPipEntry(pip, scratch, { python: async () => null, run: async () => {} })).rejects.toThrow(/Python/);
  });
});

describe.runIf(WINDOWS_X64)("transcribing on the GPU", () => {
  const cudaExe = () => path.join(scratch, "packs", "whisper", "cuda", "whisper-cli.exe");

  beforeEach(() => {
    process.env.VALRYN_HOST_GPU = "nvidia";
  });

  /** Fake ffmpeg and whisper-cli: the program named `fails` exits with an error; any other whisper writes one segment. */
  function fakePrograms(fails: string | null) {
    fakeExec.handle = (program, args) => {
      if (program === fails) return { error: new Error("CUDA error: no kernel image is available") };
      const output = args[args.indexOf("-of") + 1];
      if (args.includes("-of"))
        writeFileSync(
          `${output}.json`,
          JSON.stringify({
            result: { language: "en" },
            transcription: [{ offsets: { from: 0, to: 1000 }, text: ` heard by ${path.basename(path.dirname(program))}` }],
          }),
        );
      else writeFileSync(args.at(-1)!, "");
      return {};
    };
  }

  it("is used when installed, unless VALRYN_WHISPER names the user's own program", () => {
    installCpuWhisper();
    expect(whisperGpuBinary()).toBeNull();
    touch(cudaExe());
    expect(whisperGpuBinary()).toBe(cudaExe());
    process.env.VALRYN_WHISPER = path.join(scratch, "mine", EXE);
    expect(whisperGpuBinary()).toBeNull();
    delete process.env.VALRYN_WHISPER;
    process.env.VALRYN_HOST_GPU = "none";
    expect(whisperGpuBinary()).toBeNull();
  });

  it("runs on the CUDA build, and only on it, when it works", async () => {
    const cpu = installCpuWhisper();
    touch(cudaExe());
    fakePrograms(null);
    const heard = await transcribeLocally(touch(scratch, "take.wav"));
    expect(heard.segments[0].text).toBe(" heard by cuda");
    expect(fakeExec.calls.filter((program) => program === cpu)).toEqual([]);
  });

  it("falls back to the CPU build when the CUDA build fails, and keeps to the CPU build from then on", async () => {
    const cpu = installCpuWhisper();
    touch(cudaExe());
    fakePrograms(cudaExe());
    const heard = await transcribeLocally(touch(scratch, "take.wav"));
    expect(heard.segments[0].text).toBe(" heard by whisper");
    expect(fakeExec.calls.filter((program) => program.endsWith(EXE))).toEqual([cudaExe(), cpu]);
    expect(whisperGpuBinary()).toBeNull();
    fakeExec.calls = [];
    await transcribeLocally(touch(scratch, "take.wav"));
    expect(fakeExec.calls.filter((program) => program.endsWith(EXE))).toEqual([cpu]);
  });
});

describe.runIf(WINDOWS_X64)("the face tools on the GPU", () => {
  beforeEach(() => {
    process.env.VALRYN_HOST_GPU = "nvidia";
  });

  /** Run a face tool whose "script" writes the GPU folder it was given. */
  async function gpuLibSeen(): Promise<string> {
    const work = mkdtempSync(path.join(scratch, "work-"));
    const seen = path.join(work, "seen.txt");
    await runFaceTool({
      python: process.execPath,
      command: "measure",
      job: {},
      work,
      args: () => ["-e", `require("fs").writeFileSync(${JSON.stringify(seen)}, process.env.VALRYN_FACES_GPU_LIB ?? "")`],
    });
    return readFileSync(seen, "utf8");
  }

  it("names the GPU runtime's folder to the script when it is installed, and nothing otherwise", async () => {
    expect(faceGpuLib()).toBeNull();
    expect(await gpuLibSeen()).toBe("");
    const runtime = loadManifest().host_models.find((item) => item.id === "face-gpu-runtime") as PipEntry;
    touch(scratch, ...runtime.directory.split("/"), ...runtime.key_file.split("/"));
    expect(faceGpuLib()).toBe(path.join(scratch, ...runtime.directory.split("/")));
    expect(await gpuLibSeen()).toBe(path.join(scratch, ...runtime.directory.split("/")));
    process.env.VALRYN_HOST_GPU = "none";
    expect(await gpuLibSeen()).toBe("");
  });
});
