import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { revealCommand, revealInFolder } from "../src/server/media/reveal";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const spawnCalls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
vi.mock("node:child_process", async (actual) => {
  const real = await actual<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: vi.fn((file: string, args: string[], options: Record<string, unknown>) => {
      spawnCalls.push({ file, args, options });
      return { unref: vi.fn() };
    }),
  };
});

const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { projectOp } = await import("./helpers/api");

let root: string;
let projectId: string;

beforeEach(async () => {
  spawnCalls.length = 0;
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(path.join(tmpdir(), "valryn-reveal-"));
  projectId = crypto.randomUUID();
  await writeFile(
    path.join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Reveal Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(path.join(root, "exports"), { recursive: true });
  await registerProjectRoot(root, db, { installRoot: path.join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

test("revealCommand handles spaces, commas, ampersands and Chinese characters without a shell on Windows and macOS", () => {
  const trickyWin = "D:\\films\\Final Cut, Q&A 最终版\\movie & clip, 1.mp4";
  const win = revealCommand(trickyWin, "win32");
  expect(win).toEqual({
    file: "explorer.exe",
    args: [`/select,"${path.win32.resolve(trickyWin)}"`],
    windowsVerbatimArguments: true,
  });

  const trickyMac = "/Users/alex/Final Cut, Q&A 最终版/movie & clip, 1.mp4";
  const mac = revealCommand(trickyMac, "darwin");
  expect(mac).toEqual({ file: "open", args: ["-R", trickyMac] });

  const calls: Array<{ file: string; args: string[]; shell: unknown }> = [];
  revealInFolder(trickyWin, (file, args, opts) => calls.push({ file, args, shell: opts.shell }), "win32");
  expect(calls).toEqual([{ file: "explorer.exe", args: [win.args[0]], shell: false }]);

  expect(() => revealCommand("/tmp/a.mp4", "linux")).toThrow(/Windows and macOS/);
});

test("show_in_folder accepts project files with special characters and refuses paths outside the project or non-files", async () => {
  const specialName = "exports/Final Cut, Q&A 最终版.mp4";
  await writeFile(path.join(root, "exports", "Final Cut, Q&A 最终版.mp4"), "mp4");

  const ok = await projectOp(projectId, "show_in_folder", { path: specialName });
  expect(ok).toMatchObject({ status: 200, result: { shown: true, path: specialName } });
  expect(spawnCalls).toHaveLength(1);
  expect(spawnCalls[0].options.shell).toBe(false);
  expect(spawnCalls[0].args.join(" ")).toContain("Final Cut, Q&A 最终版.mp4");

  // Traversal outside the project is refused.
  const escape = await projectOp(projectId, "show_in_folder", { path: "../outside.mp4" });
  expect(escape.status).toBe(400);

  // Absolute path outside the project is refused.
  const abs = await projectOp(projectId, "show_in_folder", { path: "C:/Windows/System32/cmd.exe" });
  expect(abs.status).toBe(400);

  // Directory (not a file) and missing file are refused.
  const dir = await projectOp(projectId, "show_in_folder", { path: "exports" });
  expect(dir.status).toBe(404);
  const missing = await projectOp(projectId, "show_in_folder", { path: "exports/missing.mp4" });
  expect(missing.status).toBe(404);
  expect(spawnCalls).toHaveLength(1);
});
