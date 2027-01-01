import { existsSync, promises as fsp, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";
import { isNewer, PROTECTED, readJson, RELAUNCH, stage, UPDATE_DIR } from "../../../scripts/apply-update.mjs";
import { bundledPaths } from "../comfy/bundled";
import { getBackendByKind } from "../db/accessors/backends";
import { getSetting, setSetting } from "../db/accessors/settings";
import { getRememberedProvider } from "../providers/routing";
import { opError } from "../errors";
import { installRoot } from "../install-root";
import { logError, logInfo } from "../logs";
import { fetchInto, sha256Of, WeightIntegrityError } from "../models/download";
import { runProgram, unpackArchive, type RunProgram } from "../models/unpack";

/*
  Updating a portable install from Settings.

  The server checks GitHub at startup and at most once a day while running
  (on by default, switchable in Settings, silent when offline), and never
  downloads or installs without a click. When asked to download, it fetches
  the newest GitHub release into `.update/`, checks it against the size and
  sha256 GitHub lists for it, unpacks it there and tries its Node and native
  modules. The swap itself runs in `start.bat`, with the server stopped
  (scripts/apply-update.mjs). A source checkout can check, and is never
  written to.
*/

export const RELEASE_REPO = "valryn-studio/valryn-studio";
const LATEST_URL = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
/** At most one automatic GitHub release check per day while running. */
export const AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const AUTO_CHECK_KEY = "auto_check_updates";
const LAST_STARTED_VERSION_KEY = "last_started_version";
const releaseUrl = (version: string) => `https://github.com/${RELEASE_REPO}/releases/tag/v${version}`;
/** A release is about 420 MB; anything past this is not one. */
const MAX_ZIP_BYTES = 2 * 1024 ** 3;
/** What a release takes on disk beside its zip, as a multiple of the zip, with room to spare. */
const UNPACKED_RATIO = 3;
/** Time for the answer to reach the page before the server exits. */
const EXIT_DELAY_MS = 500;

const releaseSchema = z.object({
  tag_name: z.string().regex(/^v\d+\.\d+\.\d+$/),
  html_url: z.string().startsWith(`https://github.com/${RELEASE_REPO}/releases/`),
  published_at: z.string().nullable(),
  draft: z.literal(false),
  prerelease: z.literal(false),
  assets: z.array(z.object({ name: z.string(), size: z.number(), digest: z.string().nullish(), browser_download_url: z.string() })),
});

export interface LatestRelease {
  version: string;
  url: string;
  published_at: string | null;
  /** The portable zip, or null when the release has none that can be checked. */
  zip: { name: string; url: string; size_bytes: number; sha256: string } | null;
}

interface UpdaterState {
  latest: LatestRelease | null;
  checkedAt: string | null;
  phase: "idle" | "downloading" | "preparing";
  bytesDone: number;
  bytesTotal: number;
  error: string | null;
  controller: AbortController | null;
  restarting: boolean;
  justUpdated: boolean;
  versionRecorded: boolean;
  autoTimer: ReturnType<typeof setInterval> | null;
}

/** Shared by every route bundle and hot reload of this process. */
const holder = globalThis as unknown as { __valrynUpdater?: UpdaterState };
function state(): UpdaterState {
  return (holder.__valrynUpdater ??= {
    latest: null,
    checkedAt: null,
    phase: "idle",
    bytesDone: 0,
    bytesTotal: 0,
    error: null,
    controller: null,
    restarting: false,
    justUpdated: false,
    versionRecorded: false,
    autoTimer: null,
  });
}

/** For tests: forget what this process checked and downloaded. */
export function resetUpdater(): void {
  if (holder.__valrynUpdater?.autoTimer) clearInterval(holder.__valrynUpdater.autoTimer);
  delete holder.__valrynUpdater;
}

/** Whether automatic update checks are enabled (on by default). */
export function autoCheckEnabled(db: Database.Database): boolean {
  return getSetting(AUTO_CHECK_KEY, db) !== "false";
}

/** Record the version this process started on, noting if it is newer than the previous run. */
export function recordStartedVersion(db: Database.Database, root = installRoot()): void {
  const current = state();
  if (current.versionRecorded) return;
  current.versionRecorded = true;
  const version = installedVersion(root);
  if (version === "unknown") return;
  const previous = getSetting(LAST_STARTED_VERSION_KEY, db);
  if (previous && isNewer(version, previous)) current.justUpdated = true;
  if (previous !== version) setSetting(LAST_STARTED_VERSION_KEY, version, db);
}

/**
 * Run an automatic GitHub check if enabled and at least AUTO_CHECK_INTERVAL_MS
 * has elapsed since the last check. Silent when offline; never downloads.
 */
export async function maybeAutoCheck(db: Database.Database, deps: UpdaterDeps = {}, now = Date.now()): Promise<boolean> {
  recordStartedVersion(db, rootOf(deps));
  if (!autoCheckEnabled(db)) return false;
  const current = state();
  if (current.checkedAt && now - Date.parse(current.checkedAt) < AUTO_CHECK_INTERVAL_MS) return false;
  try {
    await checkLatest();
    return true;
  } catch {
    // Offline or GitHub unreachable: stay silent on background checks.
    return false;
  }
}

/** Start the startup + daily update check loop once per server process. */
export function startAutoUpdateCheck(db: Database.Database, deps: UpdaterDeps = {}): void {
  const current = state();
  if (current.autoTimer) return;
  void maybeAutoCheck(db, deps);
  current.autoTimer = setInterval(() => {
    void maybeAutoCheck(db, deps);
  }, AUTO_CHECK_INTERVAL_MS);
  current.autoTimer.unref?.();
}

export interface UpdaterDeps {
  root?: string;
  run?: RunProgram;
  exit?: (code: number) => void;
  freeBytes?: (dir: string) => Promise<number>;
}

const rootOf = (deps: UpdaterDeps) => deps.root ?? installRoot();
const inUpdate = (root: string, ...parts: string[]) => path.join(root, UPDATE_DIR, ...parts);

/** The installed version: the release's own record, else the checkout's package.json. */
export function installedVersion(root = installRoot()): string {
  return String(readJson(path.join(root, "VERSION.json"))?.version ?? readJson(path.join(root, "package.json"))?.version ?? "unknown");
}

/** A folder made by unzipping a release. A checkout, even one holding a VERSION.json, is updated with git. */
export function isPortable(root = installRoot()): boolean {
  return (
    existsSync(path.join(root, "VERSION.json")) &&
    existsSync(path.join(root, "bundled", "node", "node.exe")) &&
    !existsSync(path.join(root, ".git"))
  );
}

/** Work a restart would cut off. */
export function activeWork(db: Database.Database): { jobs: number; installs: number } {
  const count = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE status IN ('queued', 'running')`).get() as { n: number }).n;
  return { jobs: count("jobs"), installs: count("model_downloads") };
}

/** Safe OS/architecture/RAM summary for bug reports: never includes username, hostname or paths. */
export function safeSystemSummary(): string {
  const osName = process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : process.platform;
  const ramGb = Math.max(1, Math.round(os.totalmem() / 1024 ** 3));
  return `${osName} ${os.release()} (${os.arch()}), ${ramGb} GB RAM`;
}

/** Whether the configured Local backend points at Valryn's bundled ComfyUI models folder (disk/DB only, no network). */
export function isUsingBundledComfy(db: Database.Database): boolean {
  const local = getBackendByKind("local", db);
  const bundled = bundledPaths();
  if (!local?.models_dir || !bundled?.modelsDir) return false;
  return path.resolve(local.models_dir).toLowerCase() === path.resolve(bundled.modelsDir).toLowerCase();
}

export function updateStatus(deps: UpdaterDeps = {}, db?: Database.Database) {
  const root = rootOf(deps);
  if (db) recordStartedVersion(db, root);
  const current = state();
  const version = installedVersion(root);
  const ready = readJson(inUpdate(root, "ready.json")) as { version: string } | null;
  const failed = readJson(inUpdate(root, "failed.json")) as { version: string | null; error: string } | null;
  const { latest } = current;
  const derivedState = current.restarting
    ? ("restarting" as const)
    : current.phase !== "idle"
      ? current.phase
      : ready
        ? ("ready" as const)
        : "idle";
  const newer = latest ? isNewer(latest.version, version) : false;
  const whatsNewUrl =
    newer || derivedState === "downloading" || derivedState === "preparing" || derivedState === "ready"
      ? (latest?.url ?? (ready ? releaseUrl(ready.version) : null))
      : current.justUpdated && version !== "unknown"
        ? releaseUrl(version)
        : null;
  return {
    version,
    /** Portable installs update themselves; a source checkout updates with git. */
    install: isPortable(root) ? ("portable" as const) : ("source" as const),
    latest: latest && {
      version: latest.version,
      url: latest.url,
      published_at: latest.published_at,
      size_bytes: latest.zip?.size_bytes ?? null,
      newer,
    },
    checked_at: current.checkedAt,
    state: derivedState,
    ready_version: ready?.version ?? null,
    bytes_done: current.bytesDone,
    bytes_total: current.bytesTotal,
    error: current.error ?? failed?.error ?? null,
    /** Automatic check at startup and at most once a day (on by default). */
    auto_check: db ? autoCheckEnabled(db) : true,
    /** True when this process started on a newer version than the previous run. */
    just_updated: current.justUpdated,
    /** Release notes link while an update is available, downloading, ready, or once after restarting into a new version. */
    whats_new_url: whatsNewUrl,
    /** Safe OS/arch/RAM summary for pre-filling bug reports (no username, hostname or paths). */
    system: safeSystemSummary(),
    /** Selected provider kind for pre-filling bug reports. */
    provider: db ? (getRememberedProvider(db)?.provider ?? null) : null,
    /** Whether the Local ComfyUI connection uses Valryn's bundled ComfyUI install. */
    bundled_comfy: db ? isUsingBundledComfy(db) : false,
    /** Changes when Valryn restarts, so a page knows to reload. */
    server_pid: process.pid,
  };
}

/** Ask GitHub for the newest release. */
export async function checkLatest(): Promise<LatestRelease> {
  // Stamp when the check started so a 24 h timer does not fire just under AUTO_CHECK_INTERVAL_MS and skip a day.
  const checkedAt = new Date().toISOString();
  let body: unknown;
  try {
    const response = await fetch(LATEST_URL, {
      headers: { accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = await response.json();
  } catch (error) {
    throw opError(502, `Could not read the latest release from GitHub: ${(error as Error).message}.`);
  }
  const parsed = releaseSchema.safeParse(body);
  if (!parsed.success) throw opError(502, "GitHub's answer does not describe a Valryn release.");
  const release = parsed.data;
  const version = release.tag_name.slice(1);
  const zip = release.assets.find(
    (asset) =>
      new RegExp(`^Valryn_Studio_${version.replaceAll(".", "\\.")}_[0-9a-f]+_win-x64\\.zip$`).test(asset.name) &&
      asset.browser_download_url === `https://github.com/${RELEASE_REPO}/releases/download/${release.tag_name}/${asset.name}` &&
      asset.size > 0 &&
      asset.size <= MAX_ZIP_BYTES &&
      /^sha256:[0-9a-f]{64}$/.test(asset.digest ?? ""),
  );
  const latest: LatestRelease = {
    version,
    url: release.html_url,
    published_at: release.published_at,
    zip: zip ? { name: zip.name, url: zip.browser_download_url, size_bytes: zip.size, sha256: zip.digest!.slice("sha256:".length) } : null,
  };
  Object.assign(state(), { latest, checkedAt, error: null });
  return latest;
}

async function defaultFreeBytes(dir: string): Promise<number> {
  const stats = await fsp.statfs(dir);
  return stats.bavail * stats.bsize;
}

/** Download, check and unpack a release, leaving it ready for `start.bat`. */
async function prepare(release: LatestRelease, root: string, deps: UpdaterDeps, signal: AbortSignal): Promise<void> {
  const zip = release.zip!;
  const current = state();
  const run = deps.run ?? runProgram;
  await fsp.mkdir(inUpdate(root), { recursive: true });
  // Another release's partial zip cannot be continued.
  for (const name of readdirSync(inUpdate(root))) {
    if (name.endsWith(".part") && name !== `${zip.name}.part`) await fsp.rm(inUpdate(root, name), { force: true });
  }
  const archive = inUpdate(root, zip.name);
  const part = `${archive}.part`;
  await fetchInto(zip.url, archive, zip.size_bytes, {
    signal,
    what: "update",
    onProgress: (done) => {
      current.bytesDone = done;
    },
  });

  current.phase = "preparing";
  if ((await sha256Of(part)) !== zip.sha256) {
    await fsp.rm(part, { force: true });
    throw new WeightIntegrityError("The download does not match the sha256 GitHub lists for it, so it was discarded. Try again.");
  }
  signal.throwIfAborted();
  const next = inUpdate(root, "new");
  await fsp.rm(next, { recursive: true, force: true });
  await fsp.mkdir(next);
  try {
    // bsdtar refuses absolute members and ones that climb out with `..` (models/unpack.ts).
    await unpackArchive(part, next, 1, signal, run);
    const entries = await fsp.readdir(next);
    const misplaced = entries.filter((name) => PROTECTED.includes(name.toLowerCase()));
    if (misplaced.length) throw new Error(`The release holds ${misplaced.join(", ")}, which belongs to the user.`);
    if (installedVersion(next) !== release.version) throw new Error("The release is not the version it was published as.");
    // It must run on this computer before anything is replaced.
    await run(
      path.join(next, "bundled", "node", "node.exe"),
      ["-e", 'new (require("better-sqlite3"))(":memory:").close(); require("sharp");'],
      { cwd: next, signal },
    );
    signal.throwIfAborted();
    stage(root);
  } catch (error) {
    await fsp.rm(next, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
  await fsp.rm(part, { force: true });
}

/** Resolves when the running download ends; for tests. */
let running: Promise<void> = Promise.resolve();
export const updateSettled = () => running;

/** Start downloading the newest release in the background. Asking again while it runs changes nothing. */
export async function startDownload(deps: UpdaterDeps = {}): Promise<void> {
  const root = rootOf(deps);
  if (!isPortable(root))
    throw opError(409, "This is a source checkout, not a portable install. Update it with git pull, then run start.bat.");
  const current = state();
  if (current.phase !== "idle" || current.restarting) return;
  // Taken before the first await, so two clicks cannot both start one.
  current.phase = "downloading";
  current.error = null;
  const controller = new AbortController();
  current.controller = controller;
  current.bytesDone = 0;
  let release: LatestRelease;
  try {
    release = await checkLatest();
    const version = installedVersion(root);
    if (!isNewer(release.version, version)) throw opError(409, `Valryn Studio ${version} is the latest version.`);
    if (!release.zip)
      throw opError(409, `Valryn Studio ${release.version} has no Windows download that can be checked. See ${release.url}.`);
    const ready = readJson(inUpdate(root, "ready.json")) as { version: string } | null;
    if (ready?.version === release.version) {
      current.phase = "idle";
      current.controller = null;
      return;
    }
    const needed = release.zip.size_bytes * (1 + UNPACKED_RATIO);
    const free = await (deps.freeBytes ?? defaultFreeBytes)(root);
    if (free < needed)
      throw opError(
        409,
        `The update needs ${(needed / 1024 ** 3).toFixed(1)} GB free on this drive; ${(free / 1024 ** 3).toFixed(1)} GB is free.`,
      );
    await discardReady(root);
  } catch (error) {
    current.phase = "idle";
    current.controller = null;
    throw error;
  }
  current.bytesTotal = release.zip.size_bytes;
  running = prepare(release, root, deps, controller.signal)
    .then(() => void logInfo("update", `Valryn Studio ${release.version} is ready to install`))
    .catch((error: Error) => {
      if (controller.signal.aborted) return;
      current.error = error.message;
      logError("update", "The update was not downloaded", error.message);
    })
    .finally(() => {
      current.phase = "idle";
      current.controller = null;
    });
}

async function discardReady(root: string): Promise<void> {
  // The marker goes first: without it, start.bat installs nothing.
  for (const name of ["ready.json", "failed.json", "new", "node.exe", "apply.mjs"]) {
    await fsp.rm(inUpdate(root, name), { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Stop a download, or discard one that is ready. A stopped download keeps its bytes for the next try. */
export async function cancelDownload(deps: UpdaterDeps = {}): Promise<void> {
  const current = state();
  if (current.restarting) throw opError(409, "Valryn is restarting to install the update.");
  current.error = null;
  if (current.controller) {
    current.controller.abort(new Error("Update canceled."));
    await running;
  }
  await discardReady(rootOf(deps));
}

function assertIdle(db: Database.Database): void {
  const { jobs, installs } = activeWork(db);
  if (!jobs && !installs) return;
  const parts = [
    ...(jobs ? [`${jobs} queued or running job${jobs === 1 ? "" : "s"}`] : []),
    ...(installs ? [`${installs} model install${installs === 1 ? "" : "s"}`] : []),
  ];
  throw opError(409, `Valryn has ${parts.join(" and ")}. Let them finish or cancel them, or close Valryn and start it again to install.`, {
    active_jobs: jobs,
    active_installs: installs,
  });
}

/** Stop the server so `start.bat` installs what is ready and starts it. */
export function installUpdate(db: Database.Database, deps: UpdaterDeps = {}): { version: string } {
  const root = rootOf(deps);
  const current = state();
  const ready = readJson(inUpdate(root, "ready.json")) as { version: string } | null;
  if (!ready || current.phase !== "idle") throw opError(409, "No update is ready to install. Download it first.");
  assertIdle(db);
  if (process.env.VALRYN_LAUNCHER !== "1") throw opError(409, `Close Valryn and run start.bat: it installs ${ready.version} as it starts.`);
  if (current.restarting) return ready;
  current.restarting = true;
  current.error = null;
  setTimeout(() => {
    try {
      // Checked again with nothing in between: work queued since the click keeps the server up.
      assertIdle(db);
    } catch (error) {
      current.restarting = false;
      current.error = (error as Error).message;
      return;
    }
    (deps.exit ?? process.exit)(RELAUNCH);
  }, EXIT_DELAY_MS);
  return ready;
}
