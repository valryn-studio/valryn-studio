import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import type Database from "better-sqlite3";
import { getSetting, setSetting } from "../db/accessors/settings";

/*
  Topaz Video's Proteus upscaler (through the app's `ffmpeg` and its `tvai_up`
  filter) and Starlight Precise 2.6 detailer (through the app's `neuroserver`
  CLI in `--once` mode), on this computer's GPU with the user's own Topaz
  licence. Valryn installs nothing of Topaz's: the app must be installed and
  signed in, and its models downloaded. Proteus settings are the ones the Topaz
  app itself sends (read from its logged export commands), with auto parameter
  estimation; Valryn only names the size. Starlight 2.6 runs at the source's
  own resolution (sharpness 1) as a pre-upscale detail pass before Proteus or
  RTX VSR.
*/

/** Where the Topaz Video app installs on Windows, unless VALRYN_TOPAZ names the folder. */
/*
  Functions, not constants: the production build follows a path it can work out
  and would trace every file Topaz installed (some 70,000) for each module that
  reaches this one, which runs the build out of memory.
*/
const defaultAppDir = () => "C:\\Program Files\\Topaz Labs LLC\\Topaz Video";
/** Where it keeps its models, unless VALRYN_TOPAZ_MODELS names the folder. */
const defaultModelsDir = () => "C:\\ProgramData\\Topaz Labs LLC\\Topaz Video\\models";

/** Topaz's own ffmpeg, or null when the Topaz Video app is not installed. */
export function topazFfmpeg(): string | null {
  const dir = process.env.VALRYN_TOPAZ?.trim() || defaultAppDir();
  const file = path.join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  return fs.existsSync(file) ? file : null;
}

/** Topaz's neuroserver CLI (runs Starlight 2.6), or null when not installed. */
export function topazNeuroserver(): string | null {
  const dir = process.env.VALRYN_TOPAZ?.trim() || defaultAppDir();
  const file = path.join(dir, "neuroserver", process.platform === "win32" ? "neuroserver.exe" : "neuroserver");
  return fs.existsSync(file) ? file : null;
}

/** The environment Topaz's ffmpeg finds its models and licence through. */
export function topazEnv(): NodeJS.ProcessEnv {
  const models = topazModelsDir();
  return { ...process.env, TVAI_MODEL_DATA_DIR: models, TVAI_MODEL_DIR: models };
}

/** The environment Topaz's neuroserver finds its models (including slp26 blobs) through. */
export function topazNeuroserverEnv(): NodeJS.ProcessEnv {
  const models = topazModelsDir();
  return { ...topazEnv(), TOPAZ_MODEL_STORE: path.join(models, "models") };
}

/** The refusal when an upscale asks for Proteus and the Topaz Video app is not here. */
export const TOPAZ_MISSING =
  "Proteus needs the Topaz Video app installed and signed in on this computer (or VALRYN_TOPAZ naming its folder). Install it to upscale.";

/** The refusal when an upscale asks for Starlight 2.6 detail and neuroserver or its weights are not here. */
export const TOPAZ_STARLIGHT_MISSING =
  "Starlight 2.6 detail needs the Topaz Video app installed with Starlight 2.6 (slp26) downloaded in Topaz Video.";

/** Default sharpness for Starlight 2.6 (`slp-26`) detail runs. */
export const STARLIGHT_SHARPNESS = 1;

/**
 * Arguments for Topaz's neuroserver: Starlight Precise 2.6 (`slp-26`) running
 * at the segment's own resolution as a pre-upscale detail pass.
 */
export function starlightArgs(
  input: string,
  output: string,
  size: { width: number; height: number },
  fps: number,
  sharpness = STARLIGHT_SHARPNESS,
): string[] {
  return [
    "--once",
    "--input-path",
    input,
    "--output-path",
    output,
    "--input-width",
    String(size.width),
    "--input-height",
    String(size.height),
    "--input-frame-rate",
    String(fps),
    "--output-width",
    String(size.width),
    "--output-height",
    String(size.height),
    "--output-frame-rate",
    String(fps),
    "--filters",
    JSON.stringify([{ model: "slp-26", sharpness }]),
  ];
}

/**
 * Arguments for Topaz's ffmpeg: Proteus (prob-4) upscaling `input` to cover
 * `size`, silent, near-lossless HEVC on NVENC (Topaz's ffmpeg has no x264).
 * Proteus picks its own factor (2x or 4x) from the size; the caller fits the
 * result to the frame exactly.
 */
export function proteusArgs(input: string, output: string, size: { width: number; height: number }): string[] {
  const filter = `tvai_up=model=prob-4:scale=0:w=${size.width}:h=${size.height}:preblur=0:noise=0:details=0:halo=0:blur=0:compression=0:estimate=8:blend=0.2:device=0:vram=1:instances=1`;
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    input,
    "-an",
    "-vf",
    filter,
    "-c:v",
    "hevc_nvenc",
    "-preset",
    "p7",
    "-tune",
    "hq",
    "-rc",
    "constqp",
    "-qp",
    "12",
    "-pix_fmt",
    "yuv420p",
    output,
  ];
}

// Status and test ------------------------------------------------------------

/*
  Topaz is not a server like ComfyUI: Valryn runs the app's ffmpeg once per
  segment, so the app need not be open. What Settings can tell is whether the
  app is installed, whether Proteus is downloaded, whether the app is open (it
  then holds GPU memory of its own), and, from `testTopaz`, whether a short
  Proteus render passes with the user's licence on this GPU.
*/

/** The settings key the last test is kept under. */
const TOPAZ_TEST_KEY = "topaz_test";
/** The probe: a quarter second of test pattern at 432p, upscaled 2x. Big enough for Proteus's tiles; smaller frames crash its ffmpeg. */
const PROBE_SOURCE = "testsrc2=s=768x432:r=24:d=0.25";
const PROBE_SIZE = { width: 1536, height: 864 };
const PROBE_FRAMES = 6;
/** Model load dominates: about 6 s on an RTX 5080. */
const PROBE_TIMEOUT_MS = 120_000;

export interface TopazTest {
  status: "passed" | "failed";
  checked_at: string;
  ms: number;
  error: string | null;
}
export interface TopazStatus {
  installed: boolean;
  ffmpeg: string | null;
  /** Proteus (prob-4) is in the models folder. */
  proteus: boolean;
  /** Starlight 2.6 (neuroserver + slp26 weights) is installed and downloaded. */
  starlight: boolean;
  models_dir: string;
  /** The Topaz Video app is open; null where Valryn cannot tell (not Windows). */
  app_open: boolean | null;
  last_test: TopazTest | null;
}

/** A process the status and test run: its exit code (null when it could not start or timed out) and output. Replaced in tests. */
export type TopazRunner = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

const runProcess: TopazRunner = (file, args, env, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, args, { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exit = (error as { code?: unknown } | null)?.code;
      const code = !error ? 0 : typeof exit === "number" ? exit : null;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") + (code === null && error ? `\n${error.message}` : "") });
    });
  });

function topazModelsDir(): string {
  return process.env.VALRYN_TOPAZ_MODELS?.trim() || defaultModelsDir();
}

/** Whether the Topaz Video app is open, from the Windows task list. */
async function topazAppOpen(run: TopazRunner): Promise<boolean | null> {
  if (process.platform !== "win32") return null;
  const { code, stdout } = await run("tasklist", ["/FI", "IMAGENAME eq Topaz Video.exe", "/FO", "CSV", "/NH"], process.env, 10_000);
  return code === 0 ? stdout.includes('"Topaz Video.exe"') : null;
}

function readTest(db: Database.Database): TopazTest | null {
  try {
    return JSON.parse(getSetting(TOPAZ_TEST_KEY, db) ?? "null");
  } catch {
    return null;
  }
}

/** Whether Proteus (prob-4) has been downloaded into the Topaz models folder. */
export function proteusDownloaded(): boolean {
  return fs.existsSync(path.join(topazModelsDir(), "prob-4.json"));
}

/** Whether Starlight 2.6's weights (models/slp26, which neuroserver loads) are in the Topaz models folder. */
export function starlightDownloaded(): boolean {
  return fs.existsSync(path.join(topazModelsDir(), "models", "slp26"));
}

/** Whether Starlight 2.6 can run as a detail pass: neuroserver is installed and slp26 weights are downloaded. */
export function topazStarlightReady(): boolean {
  return topazNeuroserver() !== null && starlightDownloaded();
}

/** Whether Proteus can be sent work: the app's ffmpeg is installed and Proteus downloaded. A licence is only known by running it. */
export function topazReady(): boolean {
  return topazFfmpeg() !== null && proteusDownloaded();
}

/** What Settings shows for Topaz: read from the disk, the task list and the last test; renders nothing. */
export async function topazStatus(db: Database.Database, run: TopazRunner = runProcess): Promise<TopazStatus> {
  const ffmpeg = topazFfmpeg();
  const models = topazModelsDir();
  return {
    installed: ffmpeg !== null,
    ffmpeg,
    proteus: proteusDownloaded(),
    starlight: topazStarlightReady(),
    models_dir: models,
    app_open: await topazAppOpen(run),
    last_test: readTest(db),
  };
}

/** Topaz's ffmpeg prints its licence check on every run; the rest of stderr is the error. */
function topazError(stderr: string, code: number | null): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^\[AIE-RLM\]|^License|roam|^Is license/i.test(line));
  const tail = lines.slice(-3).join(" ");
  return tail || (code === null ? "Topaz did not finish in time." : `Topaz's ffmpeg stopped with exit code ${code}.`);
}

/**
 * Upscale a quarter second of test pattern with Proteus, exactly as an upscale
 * sends it, into a temporary file that is then removed, and record the result.
 * Free and on this computer; it uses the GPU for a few seconds.
 */
export async function testTopaz(db: Database.Database, run: TopazRunner = runProcess): Promise<TopazStatus> {
  const ffmpeg = topazFfmpeg();
  const started = Date.now();
  let result: TopazTest;
  if (!ffmpeg) {
    result = { status: "failed", checked_at: new Date().toISOString(), ms: 0, error: TOPAZ_MISSING };
  } else {
    const output = path.join(os.tmpdir(), `valryn-topaz-test-${process.pid}-${started}.mp4`);
    const args = proteusArgs(PROBE_SOURCE, output, PROBE_SIZE);
    args.splice(args.indexOf("-i"), 0, "-f", "lavfi");
    args.splice(args.length - 1, 0, "-frames:v", String(PROBE_FRAMES));
    try {
      const { code, stderr } = await run(ffmpeg, args, topazEnv(), PROBE_TIMEOUT_MS);
      const wrote = (fs.statSync(output, { throwIfNoEntry: false })?.size ?? 0) > 0;
      const ok = code === 0 && wrote;
      result = {
        status: ok ? "passed" : "failed",
        checked_at: new Date().toISOString(),
        ms: Date.now() - started,
        error: ok ? null : code === 0 ? "Topaz wrote no video." : topazError(stderr, code),
      };
    } finally {
      fs.rmSync(output, { force: true });
    }
  }
  setSetting(TOPAZ_TEST_KEY, JSON.stringify(result), db);
  return topazStatus(db, run);
}
