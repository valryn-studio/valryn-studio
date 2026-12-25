import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundledFile } from '../media/install-paths';

/*
  The headless Chrome a motion render runs in.

  HyperFrames takes a home-cache Chrome only when it is the one build it pins,
  which is not the build `npm ci` downloads, so Valryn always names the browser.
  A source checkout has Puppeteer's (`~/.cache/puppeteer`, or
  `PUPPETEER_CACHE_DIR`). The portable release carries its own copy in
  `<installRoot>/bundled/chrome/`, laid out as `@puppeteer/browsers` installs it
  (`chrome-headless-shell/<platform>-<build>/chrome-headless-shell-<platform>/`),
  so an unzipped install renders without anything in the home folder.

  Resolution, like FFmpeg's (`media/ffmpeg.ts`): `VALRYN_CHROME`, returned as
  given; then the newest build under `<installRoot>/bundled/chrome/`; then the newest
  in Puppeteer's cache; then null, which leaves HyperFrames to its own lookup.
*/

const EXECUTABLE = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';

const subfolders = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
};

/** Newest first, comparing the build number after the platform prefix (`win64-156.0.8078.47`). */
const byBuildDescending = (a: string, b: string): number => {
  const parts = (name: string) => name.slice(name.indexOf('-') + 1).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const [left, right] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (right[i] ?? 0) - (left[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
};

function newestBuild(base: string): string | null {
  for (const build of subfolders(base).sort(byBuildDescending)) {
    for (const platform of subfolders(path.join(base, build))) {
      const candidate = path.join(base, build, platform, EXECUTABLE);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function motionBrowserPath(): string | null {
  const configured = process.env.VALRYN_CHROME?.trim();
  if (configured) return configured;
  const puppeteerCache = process.env.PUPPETEER_CACHE_DIR || path.join(os.homedir(), '.cache', 'puppeteer');
  return newestBuild(bundledFile('chrome', 'chrome-headless-shell')) ?? newestBuild(path.join(puppeteerCache, 'chrome-headless-shell'));
}
