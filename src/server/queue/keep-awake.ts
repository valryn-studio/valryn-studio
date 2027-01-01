import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import type Database from "better-sqlite3";
import { deriveJobOperationalState } from "../providers/routing";
import { JOB_PROVIDER_SQL, laneOf, type QueueLane } from "./lanes";

/*
  Keep the computer awake while the queue has runnable or running work (local
  or cloud jobs, or model installs), letting the screen turn off. Paused jobs
  never hold it awake, and only the server that owns the queue holds it.

  Windows: a hidden PowerShell child calls SetThreadExecutionState(ES_CONTINUOUS
  | ES_SYSTEM_REQUIRED = 0x80000001 — without ES_DISPLAY_REQUIRED so the display
  still sleeps) and blocks on stdin. Closing stdin or Valryn exiting/crashing
  ends the child and Windows immediately restores normal sleep.

  macOS: `caffeinate -i -w <pid>` prevents idle system sleep (display still
  sleeps) and exits automatically if Valryn stops or crashes.
*/

const WIN_KEEP_AWAKE_SCRIPT =
  "Add-Type -Name Native -Namespace Valryn -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'; " +
  "$r = [Valryn.Native]::SetThreadExecutionState([uint32]2147483649); " +
  "if ($r -eq 0) { exit 1 }; " +
  '[Console]::Out.WriteLine("OK:$r"); [Console]::Out.Flush(); ' +
  "[Console]::In.ReadLine() | Out-Null";

export interface KeepAwakeCommand {
  file: string;
  args: string[];
}

export function keepAwakeCommand(platform: NodeJS.Platform = process.platform, pid = process.pid): KeepAwakeCommand | null {
  if (platform === "win32") {
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WIN_KEEP_AWAKE_SCRIPT],
    };
  }
  if (platform === "darwin") {
    return { file: "caffeinate", args: ["-i", "-w", String(pid)] };
  }
  return null;
}

export type KeepAwakeHandle = Pick<ChildProcess, "kill" | "stdin" | "unref" | "on">;
export type KeepAwakeSpawner = (file: string, args: string[], options: SpawnOptions) => KeepAwakeHandle;

const defaultSpawner: KeepAwakeSpawner = (file, args, options) => spawn(file, args, options);

const activeKeepAwakes = new Set<KeepAwake>();
let exitListenerRegistered = false;
function registerExitCleanup() {
  if (exitListenerRegistered) return;
  exitListenerRegistered = true;
  process.once("exit", () => {
    for (const instance of [...activeKeepAwakes]) instance.release();
  });
}

/** How long a failed helper waits before it is tried again while the same work goes on. */
export const KEEP_AWAKE_RETRY_MS = 60_000;

export class KeepAwake {
  private child: KeepAwakeHandle | null = null;
  /** When the helper last failed, so a tick does not start it again until KEEP_AWAKE_RETRY_MS later. New work starts afresh. */
  private failedAt: number | null = null;

  constructor(
    private readonly spawner: KeepAwakeSpawner = defaultSpawner,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly pid = process.pid,
  ) {}

  public isHeld(): boolean {
    return this.child !== null;
  }

  public acquire(): void {
    if (this.child || (this.failedAt !== null && Date.now() - this.failedAt < KEEP_AWAKE_RETRY_MS)) return;
    const cmd = keepAwakeCommand(this.platform, this.pid);
    if (!cmd) return;
    try {
      const child = this.spawner(cmd.file, cmd.args, {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.unref?.();
      child.on?.("exit", () => {
        if (this.child === child) {
          this.child = null;
          this.failedAt = Date.now();
          activeKeepAwakes.delete(this);
        }
      });
      child.on?.("error", () => {
        if (this.child === child) {
          this.child = null;
          this.failedAt = Date.now();
          activeKeepAwakes.delete(this);
        }
      });
      this.child = child;
      activeKeepAwakes.add(this);
      registerExitCleanup();
    } catch {
      this.child = null;
      this.failedAt = Date.now();
    }
  }

  public release(): void {
    const child = this.child;
    this.child = null;
    this.failedAt = null;
    activeKeepAwakes.delete(this);
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {}
    try {
      child.kill();
    } catch {}
  }

  public sync(active: boolean): void {
    if (active) this.acquire();
    else this.release();
  }
}

/**
 * Whether the queue has any active work that should keep the computer awake:
 * - any running job (local or cloud),
 * - any running or queued model install,
 * - any queued job that is able to run (not paused).
 */
export function hasActiveQueueWork(db: Database.Database, laneAvailable: (lane: QueueLane) => boolean = () => true): boolean {
  const runningJobs = (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'").get() as { n: number }).n;
  if (runningJobs > 0) return true;

  const activeInstalls = (
    db.prepare("SELECT COUNT(*) AS n FROM model_downloads WHERE status IN ('queued', 'running')").get() as { n: number }
  ).n;
  if (activeInstalls > 0) return true;

  const queued = db
    .prepare(
      `SELECT id, type, backend_id, ${JOB_PROVIDER_SQL} AS provider,
        CASE WHEN json_valid(params_json) THEN json_object('routing', json_extract(params_json, '$.routing')) ELSE '{}' END AS params_json
       FROM jobs WHERE status = 'queued'`,
    )
    .all() as Array<{ id: string; type: string; backend_id: string | null; provider: string | null; params_json: string }>;

  for (const job of queued) {
    if (!laneAvailable(laneOf(job.type, job.provider))) continue;
    const state = deriveJobOperationalState(job, db);
    if (!state.paused && state.ready) return true;
  }
  return false;
}
