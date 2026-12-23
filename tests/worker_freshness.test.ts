import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workerFreshness, workerSourceFiles } from "../src/server/queue/worker-freshness";

let root: string;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

const at = (iso: string) => Date.parse(iso) / 1000;

/** A tiny install: the worker loads dispatch rules and a config file; an op it does not load. */
function install() {
  root = mkdtempSync(path.join(tmpdir(), "valryn-fresh-"));
  mkdirSync(path.join(root, "src", "server", "queue"), { recursive: true });
  mkdirSync(path.join(root, "src", "server", "ops"), { recursive: true });
  mkdirSync(path.join(root, "config"));
  const file = (relative: string, text: string, iso: string) => {
    const full = path.join(root, relative);
    writeFileSync(full, text);
    utimesSync(full, at(iso), at(iso));
    return full;
  };
  const old = "2026-10-01T20:00:00Z";
  return {
    entry: file(
      "src/server/queue/worker.ts",
      'import { rules } from "./dispatch-rules";\nimport styles from "@/config/styles.json";\nimport Database from "better-sqlite3";\n',
      old,
    ),
    rules: file("src/server/queue/dispatch-rules.ts", "export const rules = 1;\n", old),
    config: file("config/styles.json", "{}", old),
    tool: file("src/server/ops/studio.ts", "export const tool = 1;\n", old),
    touch: (full: string, iso: string) => utimesSync(full, at(iso), at(iso)),
  };
}

describe("workerFreshness", () => {
  it("follows the worker's relative and @/ imports, not packages", () => {
    const tree = install();
    expect(workerSourceFiles(tree.entry, root).sort()).toEqual([tree.config, tree.rules, tree.entry].sort());
  });

  it("flags a worker older than code it loads, and ignores code it does not", () => {
    const tree = install();
    const started = Date.parse("2026-10-01T21:56:00Z");
    tree.touch(tree.tool, "2026-10-01T23:00:00Z");
    expect(workerFreshness(started, { development: true, root, entry: tree.entry })).toMatchObject({ stale: false, note: null });
    tree.touch(tree.rules, "2026-10-01T23:05:00Z");
    const stale = workerFreshness(started, { development: true, root, entry: tree.entry });
    expect(stale).toMatchObject({ running: true, stale: true });
    expect(stale.note).toMatch(/Restart/);
  });

  it("never flags a production build, and reports a worker that has not started", () => {
    const tree = install();
    tree.touch(tree.rules, new Date().toISOString());
    expect(workerFreshness(0, { development: false, root, entry: tree.entry })).toMatchObject({ running: true, stale: false });
    expect(workerFreshness(null, { development: true, root, entry: tree.entry })).toMatchObject({ running: false, stale: false });
  });
});
