import { spawn } from "child_process";
import fs from "fs";
import path from "path";

/**
 * Drive the Modal CLI from the app.
 *
 * This is the sidecar seam. Modal has no REST API for deploying an app or for
 * minting a proxy token — both go through the Python SDK — so anything the
 * desktop build wants to do on the user's behalf has to run Python. Today that
 * is the venv in /modal; a packaged build would need a frozen interpreter.
 *
 * Kept deliberately small: run one command, return its output. Policy stays in
 * the route.
 */
function findPython(): string | null {
  const root = path.resolve(process.cwd(), "modal", ".venv");
  const candidates = [path.join(root, "Scripts", "python.exe"), path.join(root, "bin", "python")];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

export interface ModalCliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

/**
 * Run one command. `readyWhen`, for a `modal run --detach`: that CLI streams
 * the run's logs until the function ends (a full staging takes many minutes),
 * but the run is Modal's from the moment it prints its URL, and `--detach`
 * keeps it going once the client leaves. So a match on its output answers
 * started and ends the client; the run carries on. Exported for tests.
 */
export function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  timeoutError: string,
  envOverrides: Record<string, string | undefined> = {},
  readyWhen?: RegExp,
): Promise<ModalCliResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: path.resolve(process.cwd(), "modal"),
      // Modal's CLI renders box-drawing characters; on a Windows console read as
      // cp1252 that throws a charmap encoding error partway through the command.
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
        ...envOverrides,
      },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: ModalCliResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, stdout, stderr, error: timeoutError });
    }, timeoutMs);

    const ready = () => {
      if (!readyWhen || settled || !readyWhen.test(`${stdout}\n${stderr}`)) return;
      finish({ ok: true, stdout, stderr });
      child.kill();
    };
    child.stdout.on("data", (d) => {
      stdout += d.toString();
      ready();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
      ready();
    });
    child.on("error", (err) => {
      finish({ ok: false, stdout, stderr, error: err.message });
    });
    child.on("close", (code) => {
      finish({ ok: code === 0, stdout, stderr, error: code === 0 ? undefined : stderr.trim() });
    });
  });
}

function isBrokenPythonLauncher(result: ModalCliResult): boolean {
  const detail = `${result.error ?? ""}\n${result.stderr}`.toLowerCase();
  return (
    detail.includes("unable to create process using") ||
    detail.includes("no python at") ||
    detail.includes("python executable not found") ||
    /enoent|cannot find the file/.test(detail)
  );
}

async function runPython(args: string[], timeoutMs: number, timeoutError: string, readyWhen?: RegExp): Promise<ModalCliResult> {
  const python = findPython();
  if (python) {
    const first = await runProcess(python, args, timeoutMs, timeoutError, {}, readyWhen);
    if (first.ok || !isBrokenPythonLauncher(first)) return first;
  }

  // A venv launcher can remain on disk after its base Python installation is
  // removed. uv owns this environment, so let it recreate the interpreter and
  // dependencies rather than treating the dead launcher as proof of health.
  const uv = process.env.UV_EXECUTABLE || "uv";
  const modalRoot = path.resolve(process.cwd(), "modal");
  const recovered = await runProcess(
    uv,
    ["run", "--project", modalRoot, "python", ...args],
    timeoutMs,
    timeoutError,
    {
      // Desktop hosts and managed coding sessions may deny the server access to
      // uv's AppData cache. Keep recovery self-contained beside the venv, where
      // the application already has write permission.
      UV_CACHE_DIR: process.env.UV_CACHE_DIR || path.join(modalRoot, ".uv-cache"),
      UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR || path.join(modalRoot, ".uv-python"),
      UV_PROJECT_ENVIRONMENT: process.env.UV_PROJECT_ENVIRONMENT || path.join(modalRoot, ".uv-venv"),
      UV_MANAGED_PYTHON: process.env.UV_MANAGED_PYTHON || "1",
    },
    readyWhen,
  );
  if (recovered.ok) return recovered;

  const detail = recovered.error || recovered.stderr.trim();
  return {
    ...recovered,
    error: `The Modal Python environment could not be repaired automatically. Run modal/install.bat, then try again.${detail ? ` (${detail})` : ""}`,
  };
}

export function runModalCli(args: string[], timeoutMs = 120_000, readyWhen?: RegExp): Promise<ModalCliResult> {
  return runPython(["-m", "modal", ...args], timeoutMs, `modal ${args[0]} timed out`, readyWhen);
}

/** What `modal run` prints once the run exists on Modal: its dashboard URL. */
export const MODAL_RUN_STARTED = /View run at https:\/\/modal\.com\//;

export function runModalPython(code: string, timeoutMs = 15_000): Promise<ModalCliResult> {
  return runPython(["-c", code], timeoutMs, "Python script execution timed out");
}
