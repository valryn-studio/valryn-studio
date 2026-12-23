import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { AUK_ENHANCE_INSTRUCTION, AUK_LOADER, AUK_SAMPLING, aukWeightPaths } from "../comfy/graphs/auk";
import { installRoot } from "../install-root";

/*
  AuK as a process of its own, on the Python its ComfyUI runs: loaded once for
  a job, every piece enhanced, and gone with all its memory when it exits.
  Through ComfyUI its nodes keep the engine (about 15 GB of RAM) until ComfyUI
  itself exits, which unloading models does not change, so a job on this
  computer runs here and ComfyUI's route is kept for a connection whose Python
  cannot be found here (a ComfyUI on another machine).

  `scripts/auk-enhance.py` runs AuK's own models with the graph's settings
  (`graphs/auk.ts`) and gives the same sound, but loads the encoder and the DiT
  straight to the GPU one after the other, where AuK's `cpu_offload` keeps both
  in RAM. No ComfyUI is needed.
*/

const run = promisify(execFile);

/** AuK's Python, when it is not where ComfyUI keeps its own beside `models_dir`. */
const PYTHON_ENV = "VALRYN_AUK_PYTHON";

/** Whether a Python has AuK installed, without loading it. */
async function hasAuk(python: string): Promise<boolean> {
  try {
    await run(python, ["-I", "-c", 'import importlib.util, sys; sys.exit(0 if importlib.util.find_spec("auk") else 1)'], {
      timeout: 30_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function isThisComputer(url: string): boolean {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * The Python to run AuK on for a Local connection: `VALRYN_AUK_PYTHON`, else
 * the one beside its ComfyUI (the portable build's `python_embeded`, or a
 * `.venv` or `venv`), when AuK is installed in it. Null when the ComfyUI is on
 * another machine, names no models folder, or its Python has no AuK.
 */
export async function aukPython(
  backend: { url: string; models_dir?: string | null } | null | undefined,
  probe: (python: string) => Promise<boolean> = hasAuk,
): Promise<string | null> {
  if (!backend?.models_dir || !isThisComputer(backend.url)) return null;
  const comfy = path.dirname(path.resolve(backend.models_dir));
  const venv = (name: string) => path.join(comfy, name, ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
  const configured = process.env[PYTHON_ENV]?.trim();
  const candidates = configured ? [configured] : [path.join(comfy, "..", "python_embeded", "python.exe"), venv(".venv"), venv("venv")];
  for (const python of candidates) {
    if (fs.existsSync(python) && (await probe(python))) return python;
  }
  return null;
}

export interface AukPiece {
  input: string;
  output: string;
  seconds: number;
}

/** What the process reads: the graph's device, precision and sampler settings, and the pieces. */
export function aukJob(modelsDir: string, pieces: AukPiece[]) {
  const { checkpoint, encoder } = aukWeightPaths(modelsDir);
  return {
    checkpoint,
    encoder,
    config: path.join(path.dirname(checkpoint), "config.yaml"),
    device: AUK_LOADER.device,
    dtype: AUK_LOADER.dtype,
    ...AUK_SAMPLING,
    instruction: AUK_ENHANCE_INSTRUCTION,
    pieces,
  };
}

/** Enhance every piece in one process; `onPiece` counts them as they finish. Canceling kills it. */
export function enhanceWithAuk(options: {
  python: string;
  modelsDir: string;
  pieces: AukPiece[];
  work: string;
  signal?: AbortSignal;
  onPiece?: (done: number) => void;
  /** For tests: what to run in place of the script. */
  args?: (job: string) => string[];
}): Promise<void> {
  const job = path.join(options.work, "auk.json");
  fs.writeFileSync(job, JSON.stringify(aukJob(options.modelsDir, options.pieces)));
  const args = options.args?.(job) ?? ["-I", path.join(installRoot(), "scripts", "auk-enhance.py"), job];
  return new Promise((resolve, reject) => {
    const child = spawn(options.python, args, {
      signal: options.signal,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      // Its weights are on disk; nothing is fetched.
      env: { ...process.env, HF_HUB_OFFLINE: "1", PYTHONIOENCODING: "utf-8" },
    });
    let out = "",
      errors = "",
      done = 0;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
      const lines = out.split(/\r?\n/);
      out = lines.pop() ?? "";
      for (const line of lines) if (/^piece \d+$/.test(line)) options.onPiece?.(++done);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      errors = (errors + chunk).slice(-8000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("Canceled."));
      const missing = options.pieces.find((piece) => !fs.existsSync(piece.output));
      if (code === 0 && !missing) return resolve();
      const last = errors.trim().split(/\r?\n/).pop();
      reject(new Error(code === 0 ? "AuK saved no audio." : `AuK stopped (exit ${code}): ${last || "no message"}`));
    });
  });
}
