import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { hostEntries } from "../comfy/manifest";
import { getDb } from "../db/connection";
import { installRoot } from "../install-root";
import { packFile, resolveInstallDir } from "./install-paths";

/*
  The face tools (face_check, face_fix) as a process of their own:
  `scripts/faces.py` on the Python Local's ComfyUI runs (the portable build's
  `python_embeded`, as AuK), with the Faces pack's ONNX models. It needs
  numpy, OpenCV and onnxruntime, which every ComfyUI Python has; nothing is
  installed into it. It is not a ComfyUI graph: no official template does
  this, and no custom node is needed.

  On a machine with an NVIDIA GPU the pack's `face-gpu-runtime` puts
  onnxruntime's CUDA build and NVIDIA's libraries in their own folder
  (`packs/faces/gpu`, installed by that same Python with `pip --target`); the
  script puts the folder first on its path when it is there
  (`VALRYN_FACES_GPU_LIB`), and runs on the CPU otherwise. About 9 to 10
  times faster on an RTX 5080, with the same results.
*/

const run = promisify(execFile);

/** The face tools' Python, when it is not the one beside Local's ComfyUI. */
const PYTHON_ENV = "VALRYN_FACES_PYTHON";
export const FACES_PACK = "faces";

/** The folder the Faces pack's models install to. */
export function faceModelsDir(): string {
  const entry = hostEntries(FACES_PACK)[0];
  return entry && entry.kind === "file" ? resolveInstallDir(entry.directory) : packFile("faces", "models");
}

async function canRun(python: string): Promise<boolean> {
  try {
    await run(python, ["-I", "-c", "import numpy, cv2, onnxruntime"], { timeout: 60_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The Python to run the face tools on: `VALRYN_FACES_PYTHON`, else the one
 * beside Local's ComfyUI (from its models folder: `python_embeded`, `.venv`
 * or `venv`), when it has numpy, OpenCV and onnxruntime. Null otherwise.
 */
export async function facesPython(
  backend: { models_dir?: string | null } | null | undefined,
  probe: (python: string) => Promise<boolean> = canRun,
): Promise<string | null> {
  const configured = process.env[PYTHON_ENV]?.trim();
  const candidates: string[] = configured ? [configured] : [];
  if (!configured && backend?.models_dir) {
    const comfy = path.dirname(path.resolve(backend.models_dir));
    const venv = (name: string) =>
      path.join(comfy, name, ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
    candidates.push(path.join(comfy, "..", "python_embeded", "python.exe"), venv(".venv"), venv("venv"));
  }
  for (const python of candidates) if (fs.existsSync(python) && (await probe(python))) return python;
  return null;
}

/** The face tools' Python, found from Local's connection in the database (for the installer, which has no job). */
export async function localFacesPython(probe: (python: string) => Promise<boolean> = canRun): Promise<string | null> {
  const local = getDb().prepare("SELECT models_dir FROM backends WHERE kind = 'local' ORDER BY is_active DESC LIMIT 1").get() as
    { models_dir: string | null } | undefined;
  return facesPython(local ?? null, probe);
}

/** The folder of the GPU runtime, when it is installed and this machine has the GPU it is for; null otherwise. */
export function faceGpuLib(): string | null {
  const entry = hostEntries(FACES_PACK).find((item) => item.kind === "pip");
  if (!entry || entry.kind !== "pip") return null;
  const folder = resolveInstallDir(entry.directory);
  return fs.existsSync(path.join(folder, entry.key_file)) ? folder : null;
}

export const FACES_PYTHON_MISSING = `The face tools run on the Python beside Local's ComfyUI (numpy, OpenCV and onnxruntime), which was not found on this computer. Set up Local under Settings › Providers, or name a Python with ${PYTHON_ENV}.`;

/**
 * Run one `faces.py` command on a job file in `work`; `onProgress` gets its
 * progress lines. Canceling kills it.
 */
export function runFaceTool(options: {
  python: string;
  command: "measure" | "fix" | "composite" | "contact";
  job: Record<string, unknown>;
  work: string;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
  /** For tests: what to run in place of the script. */
  args?: (jobFile: string) => string[];
}): Promise<void> {
  const jobFile = path.join(options.work, `${options.command}-${Date.now()}.json`);
  fs.writeFileSync(jobFile, JSON.stringify(options.job));
  const args = options.args?.(jobFile) ?? ["-I", path.join(installRoot(), "scripts", "faces.py"), options.command, jobFile];
  return new Promise((resolve, reject) => {
    const child = spawn(options.python, args, {
      signal: options.signal,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONIOENCODING: "utf-8", ...(faceGpuLib() ? { VALRYN_FACES_GPU_LIB: faceGpuLib()! } : {}) },
    });
    let out = "",
      errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
      const lines = out.split(/\r?\n/);
      out = lines.pop() ?? "";
      for (const line of lines) {
        const match = /^progress ([0-9.]+)$/.exec(line);
        if (match) options.onProgress?.(Number(match[1]));
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      errors = (errors + chunk).slice(-8000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("Canceled."));
      if (code === 0) return resolve();
      const last = errors.trim().split(/\r?\n/).pop();
      reject(new Error(`The face tool stopped (${options.command}, exit ${code}): ${last || "no message"}`));
    });
  });
}
