import { spawn as spawnChild, type ChildProcess, type SpawnOptions } from "node:child_process";
import { execFile } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, promises as fsp } from "node:fs";
import path from "node:path";
import { logWarn } from "../logs";
import { hostEntries, type NodeEntry, type PortableEntry } from "./manifest";
import { resolveInstallDir } from "../media/install-paths";
import { hostEntryInstalled } from "../models/download";
import { hostRoot } from "../models/host";
import { runProgram } from "../models/unpack";

/*
  The ComfyUI Valryn installs for itself: the `comfyui` host pack, ComfyUI's
  portable build for NVIDIA on Windows with the custom nodes Valryn's speech and
  sound graphs load, all pinned in `config/models.json`.

  Valryn starts and stops it; nothing starts it automatically. It listens on
  loopback only, and the process is recorded in `data/comfyui.json` so a
  restarted Valryn still knows which ComfyUI it started and can stop it. A
  recorded id counts only while that process runs the bundled Python: Windows
  reuses ids, and after a reboot the record can name anyone's process. A
  ComfyUI already answering on the port that Valryn did not start is the
  user's own: it is reported, never stopped, and a second one is never started.
*/

/** The port the bundled ComfyUI listens on: ComfyUI's own default. */
export const BUNDLED_PORT = 8188;

/** What the bundled ComfyUI is doing, as status reports it. */
export type BundledState = "not_installed" | "stopped" | "starting" | "running" | "other";

export interface BundledDeps {
  /** The install folder the pack lives under; `hostRoot()` unless a test gives one. */
  root?: string;
  /** Where the process record and log go; `data/` unless a test gives one. */
  dataDir?: string;
  port?: number;
  spawn?: (program: string, args: string[], options: SpawnOptions) => Pick<ChildProcess, "pid" | "unref" | "once">;
  /** Whether a ComfyUI answers at this URL. */
  probe?: (url: string) => Promise<boolean>;
  /** Whether this process id is alive and running this Python. */
  owns?: (pid: number, python: string) => Promise<boolean>;
  /** End a process and its children. */
  kill?: (pid: number) => Promise<void>;
}

interface Record_ {
  pid: number;
  port: number;
  started_at: string;
}

export interface BundledPaths {
  /** The portable build's own folder (`ComfyUI_windows_portable`). */
  home: string;
  python: string;
  main: string;
  /** ComfyUI's `models/` folder, which a Local connection points at to install weights. */
  modelsDir: string;
}

function portableEntry(): PortableEntry | null {
  const entry = hostEntries("comfyui").find((item) => item.kind === "portable");
  return entry?.kind === "portable" ? entry : null;
}

/** Where the bundled ComfyUI lives, or null on a platform the pack has no build for. */
export function bundledPaths(root = hostRoot()): BundledPaths | null {
  const entry = portableEntry();
  if (!entry) return null;
  const python = path.resolve(resolveInstallDir(entry.directory, root), entry.key_file);
  // The key file is `<home>/python_embeded/python.exe`.
  const home = path.dirname(path.dirname(python));
  return { home, python, main: path.join(home, "ComfyUI", "main.py"), modelsDir: path.join(home, "ComfyUI", "models") };
}

function dataFolder(deps: BundledDeps): string {
  return deps.dataDir ?? path.resolve(process.cwd(), "data");
}

function recordPath(deps: BundledDeps): string {
  return path.join(dataFolder(deps), "comfyui.json");
}

/** The bundled ComfyUI's console output, appended across runs. */
export function bundledLogPath(deps: BundledDeps = {}): string {
  return path.join(dataFolder(deps), "comfyui.log");
}

async function readRecord(deps: BundledDeps): Promise<Record_ | null> {
  try {
    const parsed = JSON.parse(await fsp.readFile(recordPath(deps), "utf8")) as Record_;
    return Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function defaultProbe(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(1500) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

/** The program a process runs, or null when it is gone or cannot be read: not ours, so never stopped. */
function processImage(pid: number): Promise<string | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    execFile(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`],
      { windowsHide: true, timeout: 10_000 },
      (error, stdout) => resolve(error ? null : stdout.trim() || null),
    );
  });
}

async function defaultOwns(pid: number, python: string): Promise<boolean> {
  const image = await processImage(pid);
  return image !== null && path.resolve(image).toLowerCase() === path.resolve(python).toLowerCase();
}

async function defaultKill(pid: number): Promise<void> {
  if (process.platform === "win32") {
    // /T takes ComfyUI's own child processes with it.
    await runProgram(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      cwd: process.cwd(),
    });
    return;
  }
  process.kill(pid, "SIGTERM");
}

export interface BundledStatus {
  /** Whether this platform has a build to install at all. */
  available: boolean;
  installed: boolean;
  /** What installing the pack downloads, program and nodes together. */
  size_bytes: number;
  /** Each pinned custom node, and whether it is in place at its commit. */
  nodes: Array<{ id: string; repo: string; installed: boolean }>;
  state: BundledState;
  url: string;
  pid: number | null;
  models_dir: string | null;
  log: string;
}

/** What the bundled ComfyUI is and is doing. Reads the disk and probes loopback; starts nothing. */
export async function bundledStatus(deps: BundledDeps = {}): Promise<BundledStatus> {
  const root = deps.root ?? hostRoot();
  const port = deps.port ?? BUNDLED_PORT;
  const url = `http://127.0.0.1:${port}`;
  const paths = bundledPaths(root);
  const nodes = await Promise.all(
    hostEntries("comfyui")
      .filter((entry): entry is NodeEntry => entry.kind === "node")
      .map(async (entry) => ({
        id: entry.id,
        repo: entry.repo,
        installed: await hostEntryInstalled(entry, root),
      })),
  );
  const installed = Boolean(paths && existsSync(paths.python) && existsSync(paths.main));
  const record = await readRecord(deps);
  const ours = record && paths && (await (deps.owns ?? defaultOwns)(record.pid, paths.python)) ? record : null;
  const answers = await (deps.probe ?? defaultProbe)(url);
  const state: BundledState = answers ? (ours ? "running" : "other") : ours ? "starting" : installed ? "stopped" : "not_installed";
  return {
    available: Boolean(paths),
    installed,
    nodes,
    state,
    url,
    size_bytes: hostEntries("comfyui").reduce((sum, entry) => sum + entry.size_bytes, 0),
    pid: ours?.pid ?? null,
    models_dir: installed && paths ? paths.modelsDir : null,
    log: bundledLogPath(deps),
  };
}

/** A refusal with the HTTP status an op reports it under. */
export class BundledError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "BundledError";
  }
}

/**
 * Start the bundled ComfyUI on loopback. Returns at once; status reads
 * `starting` until it answers. Starting one that is already running or
 * starting returns its status unchanged.
 */
export async function startBundled(deps: BundledDeps = {}): Promise<BundledStatus> {
  const status = await bundledStatus(deps);
  if (status.state === "running" || status.state === "starting") return status;
  if (status.state === "other") {
    throw new BundledError(409, `A ComfyUI that Valryn did not start already answers at ${status.url}. Use that one, or stop it first.`);
  }
  if (!status.installed) {
    throw new BundledError(
      409,
      'The bundled ComfyUI is not installed. Install the ComfyUI pack under Settings › Providers › Local (install_model_packs({packs: ["comfyui"]})).',
    );
  }
  const paths = bundledPaths(deps.root ?? hostRoot())!;
  const port = deps.port ?? BUNDLED_PORT;
  mkdirSync(dataFolder(deps), { recursive: true });
  const log = openSync(bundledLogPath(deps), "a");
  let child;
  try {
    child = (deps.spawn ?? spawnChild)(
      paths.python,
      [
        "-s",
        path.join("ComfyUI", "main.py"),
        "--windows-standalone-build",
        "--listen",
        "127.0.0.1",
        "--port",
        String(port),
        "--disable-auto-launch",
      ],
      // Detached, so a Valryn restart leaves it running; the record lets the next Valryn stop it.
      { cwd: paths.home, detached: true, windowsHide: true, stdio: ["ignore", log, log] },
    );
  } finally {
    closeSync(log);
  }
  // A process that cannot start reports it as an event; unheard, that event ends the server.
  child.once("error", (error) => logWarn("comfy", "The bundled ComfyUI did not start", (error as Error).message));
  if (!child.pid) throw new BundledError(500, "The bundled ComfyUI did not start.");
  child.unref();
  await fsp.writeFile(recordPath(deps), JSON.stringify({ pid: child.pid, port, started_at: new Date().toISOString() }));
  return bundledStatus(deps);
}

/** Stop the bundled ComfyUI Valryn started. A ComfyUI it did not start is refused, never stopped. */
export async function stopBundled(deps: BundledDeps = {}): Promise<BundledStatus> {
  const status = await bundledStatus(deps);
  if (status.state === "other") {
    throw new BundledError(409, `The ComfyUI at ${status.url} was not started by Valryn, so Valryn leaves it running.`);
  }
  if (status.pid) await (deps.kill ?? defaultKill)(status.pid);
  await fsp.rm(recordPath(deps), { force: true });
  return { ...(await bundledStatus(deps)), state: status.installed ? "stopped" : "not_installed", pid: null };
}
