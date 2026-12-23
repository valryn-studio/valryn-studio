import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { readFileSync, readdirSync, statSync } from "fs";
import os from "os";
import path from "path";

const installRoot = vi.hoisted(() => ({ value: process.cwd() }));
vi.mock("../src/server/install-root", () => ({ installRoot: () => installRoot.value }));

import { ffmpegPath, ffprobePath } from "../src/server/media/ffmpeg";

const BUNDLED = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";

describe("resolving FFmpeg", () => {
  let scratch: string;
  const saved = { ffmpeg: process.env.VALRYN_FFMPEG, ffprobe: process.env.VALRYN_FFPROBE };

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-ffmpeg-"));
    installRoot.value = scratch;
    delete process.env.VALRYN_FFMPEG;
    delete process.env.VALRYN_FFPROBE;
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    if (saved.ffmpeg === undefined) delete process.env.VALRYN_FFMPEG;
    else process.env.VALRYN_FFMPEG = saved.ffmpeg;
    if (saved.ffprobe === undefined) delete process.env.VALRYN_FFPROBE;
    else process.env.VALRYN_FFPROBE = saved.ffprobe;
  });

  it("falls back to the bare name, so a developer machine keeps using PATH", () => {
    expect(ffmpegPath()).toBe("ffmpeg");
    expect(ffprobePath()).toBe("ffprobe");
  });

  it("prefers the copy bundled under bundled/ffmpeg/", () => {
    mkdirSync(path.join(scratch, "bundled", "ffmpeg"), { recursive: true });
    const bundled = path.join(scratch, "bundled", "ffmpeg", BUNDLED);
    writeFileSync(bundled, "");
    expect(ffmpegPath()).toBe(bundled);
    // ffprobe is resolved independently: a half-populated folder must not
    // silently hand back the bundled ffmpeg for both.
    expect(ffprobePath()).toBe("ffprobe");
  });

  it("returns an explicit override as given, even when nothing is there", () => {
    /*
      Not existence-checked on purpose. Someone who names a binary wants that
      binary, and a spawn failure naming their path is a better answer than
      quietly running a different build off PATH.
    */
    const missing = path.join(scratch, "nowhere", "my-ffmpeg");
    process.env.VALRYN_FFMPEG = missing;
    expect(ffmpegPath()).toBe(missing);
  });

  it("lets the override win over a bundled copy", () => {
    mkdirSync(path.join(scratch, "bundled", "ffmpeg"), { recursive: true });
    writeFileSync(path.join(scratch, "bundled", "ffmpeg", BUNDLED), "");
    process.env.VALRYN_FFMPEG = "/opt/custom/ffmpeg";
    expect(ffmpegPath()).toBe("/opt/custom/ffmpeg");
  });
});

/*
  A source assertion, because this regression is invisible at runtime on any
  machine that has FFmpeg on PATH — which is every machine the suite runs on.
  A new `run('ffmpeg', ...)` would pass every behavioural test here and still
  break the release archive, which ships FFmpeg beside the app and not on PATH.
*/
describe("the source tree", () => {
  function sources(dir: string, found: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) sources(full, found);
      else if (/\.(ts|tsx|mjs)$/.test(entry)) found.push(full);
    }
    return found;
  }

  it("spawns no literal ffmpeg or ffprobe outside the resolver", () => {
    const root = path.resolve(__dirname, "..");
    const resolver = path.join(root, "src", "server", "media", "ffmpeg.ts");
    const offenders: string[] = [];

    for (const file of [...sources(path.join(root, "src")), ...sources(path.join(root, "scripts"))]) {
      if (path.resolve(file) === resolver) continue;
      const text = readFileSync(file, "utf8");
      /*
        Spawn shapes only. `logInfo("ffmpeg", ...)` names a log channel and
        `engine: 'ffmpeg'` is a recorded settings value; neither is a binary,
        and both are allowed to stay literal.
      */
      const spawn = /(?:execFile|execFileSync|execFileAsync|spawn|spawnSync|run|runTool)\s*\([^)]{0,40}?['"](?:ffmpeg|ffprobe)['"]/;
      if (spawn.test(text)) offenders.push(path.relative(root, file));
    }

    expect(offenders).toEqual([]);
  });
});
