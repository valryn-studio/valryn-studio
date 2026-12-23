import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { getSchemaSql } from "../src/server/db/migrate";

const require = createRequire(import.meta.url);
const SCRIPT = path.resolve("scripts/sweep-orphans.ts");
let dir: string | null = null;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

/** Run the read-only sweep against a disposable data folder holding one registered project. */
function sweep(files: Record<string, string>): string {
  dir = mkdtempSync(path.join(tmpdir(), "valryn-sweep-"));
  const project = path.join(dir, "project");
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(project, ...relative.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  mkdirSync(path.join(dir, "data"), { recursive: true });
  const db = new Database(path.join(dir, "data", "valryn.db"));
  db.exec(getSchemaSql());
  db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p', ?, 'Sweep', '2026-01-01')").run(
    project,
  );
  db.close();
  return execFileSync(process.execPath, [require.resolve("tsx/cli"), SCRIPT], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, VALRYN_MEDIA_DIR: path.join(dir, "data", "assets"), VALRYN_CACHE_DIR: path.join(dir, "data", "cache") },
  });
}

it("reports a QA bundle as a disposable folder, never as media without a sidecar", () => {
  const out = sweep({
    ".valryn/qa/20260101-000000-000/items/01-clip.mp4": "x".repeat(2048),
    ".valryn/qa/20260101-000000-000/manifest.json": "{}",
    ".valryn/faces/take-01/sheet.png": "x".repeat(2048),
    "unassigned/images/loose.png": "png",
  });
  expect(out).toContain("no sidecar or temporary: 1");
  expect(out).toContain(path.join("unassigned", "images", "loose.png"));
  expect(out).not.toContain("01-clip.mp4");
  expect(out).not.toContain("sheet.png");
  expect(out).toMatch(/\.valryn\/qa: [\d.]+ MB \(disposable\)/);
  expect(out).toMatch(/\.valryn\/faces: [\d.]+ MB \(disposable\)/);
}, 60_000);
