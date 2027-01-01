import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "fs";
import os from "os";
import path from "path";

const ROOT = path.resolve(__dirname, "..");
const PROD = path.join(ROOT, "scripts", "prod.mjs");

/*
  A release archive is a source tree with no git and a prebuilt `.next-prod`.
  These tests stand one up in a scratch directory and ask `prod.mjs build`
  whether it would rebuild.

  The regression they guard is expensive and silent: `sourceStamp()` used to
  return null without git, the freshness check could then never match, and
  every single launch of an extracted archive rebuilt the whole app. Nothing
  fails — the user just waits minutes, every time, forever.
*/
function fakeInstall(options: { release?: string; stamp?: string; built?: boolean } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "valryn-archive-"));
  mkdirSync(path.join(dir, "scripts"));
  mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 1;\n");
  writeFileSync(path.join(dir, "package.json"), '{"name":"fake"}\n');

  // prod.mjs imports next-build.mjs; a stub keeps the test from running Next.
  writeFileSync(
    path.join(dir, "scripts", "next-build.mjs"),
    "export function buildInto() { console.log('STUB BUILD RAN'); return Promise.resolve(0); }\n",
  );
  writeFileSync(path.join(dir, "scripts", "prod.mjs"), readFileSync(PROD, "utf8"));

  const dist = path.join(dir, ".next-prod");
  mkdirSync(dist);
  if (options.built !== false) writeFileSync(path.join(dist, "BUILD_ID"), "fake-build\n");
  if (options.release !== undefined) writeFileSync(path.join(dist, "valryn-release"), options.release);
  if (options.stamp !== undefined) writeFileSync(path.join(dist, "valryn-source-stamp"), options.stamp);
  return dir;
}

function runBuild(dir: string): string {
  return execFileSync(process.execPath, [path.join(dir, "scripts", "prod.mjs"), "build"], {
    cwd: dir,
    encoding: "utf8",
    // An inherited GIT_DIR would make the scratch tree look like a checkout.
    env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } as NodeJS.ProcessEnv,
  });
}

describe("the production launcher's freshness check", () => {
  it("never rebuilds a shipped release build", () => {
    const dir = fakeInstall({ release: "2026.10.1" });
    try {
      const out = runBuild(dir);
      expect(out).toContain("Release build 2026.10.1");
      expect(out).not.toContain("STUB BUILD RAN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds once without git, then recognises its own build as current", () => {
    const dir = fakeInstall({ built: false });
    try {
      // No build yet, so it builds and records what it built from.
      expect(runBuild(dir)).toContain("STUB BUILD RAN");
      writeFileSync(path.join(dir, ".next-prod", "BUILD_ID"), "fake-build\n");
      expect(existsSync(path.join(dir, ".next-prod", "valryn-source-stamp"))).toBe(true);

      // The second launch is the one that used to rebuild forever.
      const second = runBuild(dir);
      expect(second).toContain("The production build is current.");
      expect(second).not.toContain("STUB BUILD RAN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rebuilds when a source file changes, with or without git", () => {
    const dir = fakeInstall({ built: false });
    try {
      runBuild(dir);
      writeFileSync(path.join(dir, ".next-prod", "BUILD_ID"), "fake-build\n");
      expect(runBuild(dir)).toContain("The production build is current.");

      writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 2;\n");
      expect(runBuild(dir)).toContain("STUB BUILD RAN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the server's log", () => {
  it("keeps the exit code and the last errors of a server that stopped by itself", () => {
    const dir = fakeInstall();
    try {
      const bin = path.join(dir, "node_modules", "next", "dist", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, "next"), "console.error('FATAL: out of memory'); process.exitCode = 3;\n");
      const run = spawnSync(process.execPath, [path.join(dir, "scripts", "prod.mjs"), "start"], { cwd: dir, encoding: "utf8" });
      expect(run.status).toBe(3);
      expect(run.stderr).toContain("FATAL: out of memory");
      const log = readFileSync(path.join(dir, "data", "logs", "server.log"), "utf8");
      expect(log).toMatch(/started, process \d+/);
      expect(log).toMatch(/stopped by itself or by another program \(exit code 3\); last errors:\nFATAL: out of memory/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the launchers", () => {
  it("hold the window open once the server stops, so its last lines can be read", () => {
    // Source assertion: a console window cannot be observed from a test.
    for (const file of ["start.bat", "scripts/release/start.bat"])
      expect(readFileSync(path.join(ROOT, file), "utf8").trimEnd()).toMatch(/\r?\npause( & exit \/b)?$/);
  });

  /*
    Source assertions: both failures are invisible on a development machine,
    which has `tsx` installed and git present. They only appear on a user's
    machine, after the archive ships.
  */
  it("do not run a devDependency to migrate the database", () => {
    const prepare = readFileSync(path.join(ROOT, "scripts", "launch-prepare.bat"), "utf8");
    expect(prepare).not.toMatch(/call npm run db:migrate/);
  });

  it("migrate at server start instead", () => {
    const hook = readFileSync(path.join(ROOT, "instrumentation.ts"), "utf8");
    expect(hook).toMatch(/export async function register/);
    expect(readFileSync(path.join(ROOT, "instrumentation-node.ts"), "utf8")).toMatch(/migrate\(/);
  });

  it("keep the native start-up import inside an eliminable NEXT_RUNTIME branch", () => {
    /*
      `instrumentation.ts` is bundled for the edge runtime too, because the app
      has middleware, and better-sqlite3 cannot resolve `fs` or `path` there.
      Webpack drops an `if` block it can prove false along with its imports; an
      early `return` guard is NOT eliminated and the edge build fails with
      "Module not found: Can't resolve 'path'". Only a full `next build` would
      otherwise catch this, so the shape is asserted here.
    */
    const hook = readFileSync(path.join(ROOT, "instrumentation.ts"), "utf8");
    expect(hook).toMatch(/if \(process\.env\.NEXT_RUNTIME === "nodejs"\) \{\s*await import\("\.\/instrumentation-node"\);/);
    // Nothing native may be imported at this file's top level.
    expect(hook).not.toMatch(/^import .*(better-sqlite3|db\/connection|db\/migrate)/m);
  });

  it("keep every .bat pure ASCII, which cmd.exe reads by byte offset", () => {
    const offenders: string[] = [];
    const files = [
      "start.bat",
      "release.bat",
      "backup.bat",
      "scripts/launch-prepare.bat",
      "scripts/open-when-ready.bat",
      "scripts/release/start.bat",
      "modal/deploy.bat",
      "modal/download-models.bat",
      "modal/install.bat",
    ];
    for (const file of files) {
      const bytes = readFileSync(path.join(ROOT, file));
      for (const byte of bytes) {
        if (byte > 0x7e || byte < 0x09) {
          offenders.push(file);
          break;
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
