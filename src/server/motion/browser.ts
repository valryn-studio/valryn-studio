import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { bundledFile } from '../media/install-paths';

/*
  The headless Chrome a motion render runs in.

  HyperFrames looks for chrome-headless-shell in the user's home cache
  (`~/.cache/puppeteer`, filled by `npm ci`). The portable release carries its
  own copy in `<installRoot>/bundled/chrome/`, laid out as `@puppeteer/browsers`
  installs it (`chrome-headless-shell/<platform>-<build>/chrome-headless-shell-<platform>/`),
  so an unzipped install renders without anything in the home folder.

  Resolution, like FFmpeg's (`media/ffmpeg.ts`): `VALRYN_CHROME`, returned as
  given; then the newest build under `<installRoot>/bundled/chrome/`; then null, which
  leaves HyperFrames to its own home-cache lookup (a source checkout).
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

export function motionBrowserPath(): string | null {
  const configured = process.env.VALRYN_CHROME?.trim();
  if (configured) return configured;
  const base = bundledFile('chrome', 'chrome-headless-shell');
  for (const build of subfolders(base).sort(byBuildDescending)) {
    for (const platform of subfolders(path.join(base, build))) {
      const candidate = path.join(base, build, platform, EXECUTABLE);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
