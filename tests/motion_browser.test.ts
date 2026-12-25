import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

const installRoot = vi.hoisted(() => ({ value: process.cwd() }));
vi.mock("../src/server/install-root", () => ({ installRoot: () => installRoot.value }));

import { motionBrowserPath } from "../src/server/motion/browser";
import { renderToolEnv } from "../src/server/queue/media/motion";

const SHELL = process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
const FFMPEG = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";

function bundleChrome(root: string, build: string, cache = path.join(root, "bundled", "chrome")): string {
  const folder = path.join(cache, "chrome-headless-shell", build, "chrome-headless-shell-win64");
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, SHELL);
  writeFileSync(file, "");
  return file;
}

describe("the motion renderer's Chrome", () => {
  let scratch: string;
  const saved = {
    chrome: process.env.VALRYN_CHROME,
    puppeteer: process.env.PUPPETEER_CACHE_DIR,
    ffmpeg: process.env.VALRYN_FFMPEG,
    ffprobe: process.env.VALRYN_FFPROBE,
  };

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "valryn-chrome-"));
    installRoot.value = scratch;
    process.env.PUPPETEER_CACHE_DIR = path.join(scratch, "puppeteer");
    delete process.env.VALRYN_CHROME;
    delete process.env.VALRYN_FFMPEG;
    delete process.env.VALRYN_FFPROBE;
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    for (const [key, value] of [
      ["VALRYN_CHROME", saved.chrome],
      ["PUPPETEER_CACHE_DIR", saved.puppeteer],
      ["VALRYN_FFMPEG", saved.ffmpeg],
      ["VALRYN_FFPROBE", saved.ffprobe],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("is left to HyperFrames' own lookup when neither the install nor Puppeteer has one", () => {
    expect(motionBrowserPath()).toBeNull();
    expect(renderToolEnv()).toEqual({});
  });

  it("names Puppeteer's download in a source checkout, which HyperFrames would refuse, and the bundled copy first", () => {
    const downloaded = bundleChrome(scratch, "win64-157.0.1.1", path.join(scratch, "puppeteer"));
    expect(renderToolEnv()).toEqual({ HYPERFRAMES_BROWSER_PATH: downloaded });
    const bundled = bundleChrome(scratch, "win64-154.0.8037.57");
    expect(motionBrowserPath()).toBe(bundled);
  });

  it("uses the newest build the portable release carries, by build number not by name", () => {
    bundleChrome(scratch, "win64-99.0.1.1");
    const newest = bundleChrome(scratch, "win64-156.0.8078.47");
    bundleChrome(scratch, "win64-154.0.8037.57");
    expect(motionBrowserPath()).toBe(newest);
  });

  it("skips a build folder whose executable is missing", () => {
    mkdirSync(path.join(scratch, "bundled", "chrome", "chrome-headless-shell", "win64-200.0.0.0", "chrome-headless-shell-win64"), {
      recursive: true,
    });
    const real = bundleChrome(scratch, "win64-156.0.8078.47");
    expect(motionBrowserPath()).toBe(real);
  });

  it("returns VALRYN_CHROME as given, ahead of the bundled copy", () => {
    bundleChrome(scratch, "win64-156.0.8078.47");
    process.env.VALRYN_CHROME = "C:/elsewhere/chrome-headless-shell.exe";
    expect(motionBrowserPath()).toBe("C:/elsewhere/chrome-headless-shell.exe");
  });

  it("hands the render process the bundled Chrome and FFmpeg", () => {
    const chrome = bundleChrome(scratch, "win64-156.0.8078.47");
    mkdirSync(path.join(scratch, "bundled", "ffmpeg"), { recursive: true });
    writeFileSync(path.join(scratch, "bundled", "ffmpeg", FFMPEG), "");
    expect(renderToolEnv()).toEqual({
      HYPERFRAMES_BROWSER_PATH: chrome,
      HYPERFRAMES_FFMPEG_PATH: path.join(scratch, "bundled", "ffmpeg", FFMPEG),
    });
  });
});
