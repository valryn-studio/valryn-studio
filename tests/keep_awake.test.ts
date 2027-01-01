import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { spawn as realSpawn } from "node:child_process";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";
import { upsertBackend } from "../src/server/db/accessors/backends";
import {
  hasActiveQueueWork,
  KEEP_AWAKE_RETRY_MS,
  KeepAwake,
  keepAwakeCommand,
  type KeepAwakeSpawner,
} from "../src/server/queue/keep-awake";

let db: Database.Database;
const PROJECT = "p-awake";

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, 'Awake', '2026-01-01')").run(
    PROJECT,
    "D:/awake",
  );
  upsertBackend(
    {
      id: "local-default",
      name: "Local",
      kind: "local",
      url: "http://127.0.0.1:8188",
      is_active: 1,
      last_status: "connected",
      last_error: null,
      last_test_level: null,
      models_dir: null,
    },
    db,
  );
});

afterEach(() => db.close());

test("keepAwakeCommand uses [uint32]2147483649 (ES_CONTINUOUS|ES_SYSTEM_REQUIRED, screen sleeps) on Windows and caffeinate -i -w on macOS", () => {
  const win = keepAwakeCommand("win32", 1234)!;
  expect(win.file).toBe("powershell.exe");
  expect(win.args.join(" ")).toContain("[uint32]2147483649");
  expect(win.args.join(" ")).not.toContain("0x80000002"); // never ES_DISPLAY_REQUIRED

  const mac = keepAwakeCommand("darwin", 5678)!;
  expect(mac).toEqual({ file: "caffeinate", args: ["-i", "-w", "5678"] });

  expect(keepAwakeCommand("linux", 1)).toBeNull();
});

test.runIf(process.platform === "win32")(
  "Windows keep-awake helper actually sets thread execution state and exits cleanly on stdin close",
  async () => {
    const cmd = keepAwakeCommand("win32")!;
    const child = realSpawn(cmd.file, cmd.args, { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const ready = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      child.stdout.on("data", () => {
        if (/OK:\d+/.test(stdout)) {
          clearTimeout(timer);
          resolve(true);
        }
      });
      child.on("exit", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    expect(stderr).toBe("");
    expect(ready).toBe(true);
    const prevState = Number(/OK:(\d+)/.exec(stdout)?.[1] ?? 0);
    expect(prevState).toBeGreaterThan(0);
    // Closing stdin ends the helper cleanly with code 0.
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code));
      child.stdin.end();
    });
    expect(exitCode).toBe(0);
  },
  15_000,
);

test("KeepAwake does not respawn the helper on every tick after it fails", () => {
  let onExit: ((code: number | null) => void) | undefined;
  const spawn = vi.fn<KeepAwakeSpawner>(() => {
    return {
      kill: vi.fn(),
      stdin: { end: vi.fn() } as any,
      unref: vi.fn(),
      on: (event: string, cb: any) => {
        if (event === "exit") onExit = cb;
      },
    } as any;
  });
  const ka = new KeepAwake(spawn, "win32", 99);
  ka.sync(true);
  expect(spawn).toHaveBeenCalledTimes(1);
  // Simulate helper crashing with exit code 1.
  onExit?.(1);
  expect(ka.isHeld()).toBe(false);
  // Subsequent ticks must NOT respawn it.
  ka.sync(true);
  ka.sync(true);
  expect(spawn).toHaveBeenCalledTimes(1);
});

test("KeepAwake tries again after a failure: at once for new work, after a wait for the same work", () => {
  vi.useFakeTimers();
  try {
    const exits: Array<() => void> = [];
    const spawn = vi.fn<KeepAwakeSpawner>(
      () =>
        ({
          kill: vi.fn(),
          stdin: { end: vi.fn() },
          unref: vi.fn(),
          on: (event: string, cb: () => void) => event === "exit" && exits.push(cb),
        }) as any,
    );
    const ka = new KeepAwake(spawn, "win32", 99);
    ka.sync(true);
    exits[0]();
    // The queue drains, then new work arrives.
    ka.sync(false);
    ka.sync(true);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(ka.isHeld()).toBe(true);
    // It fails again while that work goes on: not every tick, but not never.
    exits[1]();
    vi.advanceTimersByTime(KEEP_AWAKE_RETRY_MS - 1);
    ka.sync(true);
    expect(spawn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    ka.sync(true);
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(ka.isHeld()).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("KeepAwake acquires once while active and releases as soon as inactive", () => {
  const kill = vi.fn();
  const end = vi.fn();
  const spawn = vi.fn<KeepAwakeSpawner>(() => ({ kill, stdin: { end } as any, unref: vi.fn(), on: vi.fn() }) as any);
  const ka = new KeepAwake(spawn, "win32", 99);

  ka.sync(false);
  expect(spawn).not.toHaveBeenCalled();
  expect(ka.isHeld()).toBe(false);

  ka.sync(true);
  ka.sync(true);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn.mock.calls[0][2]).toMatchObject({ shell: false });
  expect(ka.isHeld()).toBe(true);

  ka.sync(false);
  expect(end).toHaveBeenCalledTimes(1);
  expect(kill).toHaveBeenCalledTimes(1);
  expect(ka.isHeld()).toBe(false);
});

test("hasActiveQueueWork counts running jobs, runnable queued jobs (cloud included) and model installs, never paused jobs", () => {
  expect(hasActiveQueueWork(db)).toBe(false);

  // A paused job (missing FAL key) must NOT hold the computer awake.
  db.prepare(
    `INSERT INTO jobs (id, project_id, backend_id, type, status, params_json, created_at)
     VALUES ('fal-paused', ?, NULL, 'image_generate', 'queued', ?, '2026-01-01T00:00:00Z')`,
  ).run(PROJECT, JSON.stringify({ routing: { schema_version: 2, provider: "fal", connection_id: "fal-default", model_id: "fal" } }));
  expect(hasActiveQueueWork(db)).toBe(false);

  // A runnable queued job on Local DOES hold it awake.
  db.prepare(
    `INSERT INTO jobs (id, project_id, backend_id, type, status, params_json, created_at)
     VALUES ('local-q', ?, 'local-default', 'image_generate', 'queued', ?, '2026-01-01T00:00:01Z')`,
  ).run(PROJECT, JSON.stringify({ routing: { schema_version: 2, provider: "local", connection_id: "local-default", model_id: "qwen" } }));
  expect(hasActiveQueueWork(db)).toBe(true);

  // Once finished, sleeps again.
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = 'local-q'").run();
  expect(hasActiveQueueWork(db)).toBe(false);

  // A running cloud job holds it awake.
  db.prepare("UPDATE jobs SET status = 'running' WHERE id = 'fal-paused'").run();
  expect(hasActiveQueueWork(db)).toBe(true);

  db.prepare("UPDATE jobs SET status = 'done' WHERE id = 'fal-paused'").run();
  expect(hasActiveQueueWork(db)).toBe(false);

  // An active model download holds it awake.
  db.prepare(
    `INSERT INTO model_downloads (id, model_id, pack, status, bytes_total, created_at) VALUES ('dl-1', 'm1', 'voice', 'running', 100, '2026-01-01T00:00:02Z')`,
  ).run();
  expect(hasActiveQueueWork(db)).toBe(true);
});

test("hasActiveQueueWork ignores queued jobs whose lane backend is offline, while allowing the first attempt", () => {
  db.prepare(
    `INSERT INTO jobs (id, project_id, backend_id, type, status, params_json, created_at)
     VALUES ('local-offline', ?, 'local-default', 'image_generate', 'queued', ?, '2026-01-01T00:00:01Z')`,
  ).run(PROJECT, JSON.stringify({ routing: { schema_version: 2, provider: "local", connection_id: "local-default", model_id: "qwen" } }));

  // Before the first attempt (lane still assumed available), counts as active.
  expect(hasActiveQueueWork(db, () => true)).toBe(true);
  // Once the local lane reports offline, the queued local job must NOT hold the machine awake.
  expect(hasActiveQueueWork(db, (lane) => lane !== "local")).toBe(false);
});
