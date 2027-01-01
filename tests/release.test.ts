import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { ASK_ROLLBACK, RELAUNCH } from "../scripts/apply-update.mjs";
import { forbiddenFiles, packageClosure, RUNTIME_PATHS, ytDlpFolder } from "../scripts/release.mjs";

const ROOT = process.cwd();

describe("the portable release", () => {
  let scratch: string | undefined;
  afterEach(() => {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  it("refuses app state, secrets and the Modal virtualenv, and passes the app's own files", () => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-release-"));
    const files = [
      "server.js",
      "config/models.json",
      "node_modules/next/package.json",
      "modal/app.py",
      "data/valryn.db",
      "data/runninghub.key",
      "modal/.venv/Lib/site.py",
      "config/secret.pem",
      ".env",
      ".next-build/server/app/api/ops/route.js.nft.json",
      "public/deny.txt",
      "modal/.pytest_cache/v/cache/nodeids",
      "modal/.ruff_cache/x",
      ".next-build/cache/images/k/a.webp",
      ".next-build/static/chunks/a.js",
    ];
    for (const rel of files) {
      mkdirSync(path.dirname(path.join(scratch, rel)), { recursive: true });
      writeFileSync(path.join(scratch, rel), "");
    }
    expect((forbiddenFiles(scratch) as string[]).sort()).toEqual([
      ".env",
      ".next-build/cache/images/k/a.webp",
      ".next-build/server/app/api/ops/route.js.nft.json",
      "config/secret.pem",
      "data/runninghub.key",
      "data/valryn.db",
      "modal/.pytest_cache/v/cache/nodeids",
      "modal/.ruff_cache/x",
      "modal/.venv/Lib/site.py",
      "public/deny.txt",
    ]);
  });

  it("ships every install folder the server reads at runtime", () => {
    /*
      A source assertion because the packaged layout is only observable by
      building and unzipping a release. Every `process.cwd()` or
      `installRoot()` path in the server names a top-level folder; each must
      either ship (RUNTIME_PATHS) or be one the release fills another way or
      the server creates. A new runtime folder that is in neither list fails
      here instead of in someone's unzipped copy.
    */
    const elsewhere = new Set(["data", "bundled", "packs", "node_modules"]);
    const shipped = new Set((RUNTIME_PATHS as string[]).map((rel) => rel.split("/")[0]));
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = path.join(dir, name);
        return statSync(full).isDirectory() ? walk(full) : /\.tsx?$/.test(name) ? [full] : [];
      });
    const read = new Set<string>();
    const scripts = new Set<string>();
    for (const file of [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "app"))]) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/['"]scripts['"]\s*,\s*['"]([^'"]+)/g)) scripts.add(`scripts/${match[1]}`);
      for (const match of text.matchAll(/(?:process\.cwd\(\)|installRoot\(\))\s*,\s*['"]([^'"/]+)/g)) read.add(match[1]);
    }
    expect(read.size).toBeGreaterThan(5);
    // Scripts ship one by one, not as a folder.
    expect(scripts).toContain("scripts/auk-enhance.py");
    expect([...scripts].filter((file) => !(RUNTIME_PATHS as string[]).includes(file))).toEqual([]);
    expect([...read].filter((top) => !shipped.has(top) && !elsewhere.has(top))).toEqual([]);
    // Apache-2.0 NOTICE and the Chinese README linked from README.md ship alongside LICENSE.
    expect(RUNTIME_PATHS).toContain("NOTICE");
    expect(RUNTIME_PATHS).toContain("README.zh-CN.md");
  });

  it("refuses a yt-dlp without its notices, which its licences ask to travel with it", () => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-ytdlp-"));
    expect(() => ytDlpFolder(scratch)).toThrow(/yt-dlp\.exe is missing[\s\S]*fetch:ytdlp/);
    writeFileSync(path.join(scratch, "yt-dlp.exe"), "");
    expect(() => ytDlpFolder(scratch)).toThrow(/THIRD_PARTY_LICENSES\.txt is missing/);
    // The zip's own list names it, and the GPL its build is under ships whole.
    const listed = readFileSync(path.join(ROOT, "scripts", "release", "THIRD_PARTY.txt"), "utf8");
    expect(listed).toContain("bundled\\yt-dlp\\yt-dlp.exe");
    expect(readFileSync(path.join(ROOT, "scripts", "release", "GPL-3.0.txt"), "utf8")).toContain("END OF TERMS AND CONDITIONS");
  });

  it("ships a package's whole dependency closure, resolved the way Node resolves it", () => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-closure-"));
    const pkg = (dir: string, manifest: object) => {
      mkdirSync(path.join(scratch!, dir), { recursive: true });
      writeFileSync(path.join(scratch!, dir, "package.json"), JSON.stringify(manifest));
    };
    pkg("node_modules/@hf/producer", {
      dependencies: { "puppeteer-core": "1", ws: "2" },
      optionalDependencies: { "@img/other-platform": "1", "@img/win": "1" },
    });
    pkg("node_modules/puppeteer-core", { dependencies: { "devtools-protocol": "1", ws: "1" } });
    pkg("node_modules/devtools-protocol", {});
    pkg("node_modules/ws", {});
    // A nested copy ships inside its parent's folder; its own dependencies still count.
    pkg("node_modules/puppeteer-core/node_modules/ws", { dependencies: { mitt: "1" } });
    pkg("node_modules/mitt", {});
    pkg("node_modules/@img/win", {});
    pkg("node_modules/unrelated", {});
    // Imported by name without being declared (HyperFrames' producer and esbuild); builtins and relative paths are not packages.
    mkdirSync(path.join(scratch, "node_modules/@hf/producer/dist"));
    writeFileSync(
      path.join(scratch, "node_modules/@hf/producer/dist/index.js"),
      'import { build } from "esbuild";\nimport fs from "node:fs";\nimport path from "path";\nimport x from "./local.js";\nconst y = await import("@scope/lazy/sub");\n',
    );
    pkg("node_modules/esbuild", {});
    pkg("node_modules/@scope/lazy", {});
    expect(packageClosure(["@hf/producer"], scratch)).toEqual([
      "@hf/producer",
      "@img/win",
      "@scope/lazy",
      "devtools-protocol",
      "esbuild",
      "mitt",
      "puppeteer-core",
      "ws",
    ]);
  });

  it("launches from a pure ASCII start.bat that serves the standalone server on loopback", () => {
    const bytes = readFileSync(path.join(ROOT, "scripts", "release", "start.bat"));
    expect(bytes.every((byte) => byte <= 0x7f)).toBe(true);
    const text = bytes.toString("utf8");
    expect(text).toContain('"bundled\\node\\node.exe" server.js');
    expect(text).toContain('set "HOSTNAME=127.0.0.1"');
  });

  it("swaps an update in from one block, since the swap replaces the launcher cmd is reading", () => {
    const text = readFileSync(path.join(ROOT, "scripts", "release", "start.bat"), "utf8").replaceAll("\r\n", "\n");
    for (const relaunch of text.matchAll(/call "\.\\start\.bat"\n(.*)\n/g)) expect(relaunch[1].trim()).toBe("exit /b");
    // The exit codes are the swap script's own.
    expect(text).toContain(`if errorlevel ${RELAUNCH} (\n        call ".\\start.bat"`);
    expect(text).toContain(`if errorlevel ${ASK_ROLLBACK} goto askback`);
    expect(text).toContain('set "VALRYN_LAUNCHER=1"');
    // A killed swap exits negative, which `if errorlevel 1` does not catch.
    expect(text).toContain("if not errorlevel 0 goto updatefailed");
    // Nothing is read from the file after the last wait, when another window may have replaced it.
    expect(text.trimEnd().split("\n").at(-1)).toBe("pause & exit /b");
  });
});
