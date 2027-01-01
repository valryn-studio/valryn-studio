/**
 * The portable Windows release: one folder (and its zip) that runs Valryn by
 * double-clicking `start.bat`, with nothing installed first.
 *
 *   npm run release                      build, assemble, zip, then remove the assembled folder and the build
 *   npm run release -- --skip-build      reuse the release build a --no-zip run kept in `.next-build`
 *   npm run release -- --no-zip          assemble the folder only, and keep it
 *   npm run release -- --ffmpeg D:\ffmpeg\bin --chrome C:\cache\puppeteer
 *
 * Layout (`release/Valryn_Studio/`):
 *   start.bat               the launcher (pure ASCII)
 *   server.js               Next's standalone server, with only the node_modules it reaches
 *   bundled/
 *     node/node.exe         the Node that ran this script, so native modules match its ABI
 *     ffmpeg/               ffmpeg.exe and ffprobe.exe (a GPL build: Valryn encodes with libx264)
 *     chrome/               chrome-headless-shell for motion graphics
 *     deep-filter/          DeepFilterNet's executable (the Voice clean-up pack)
 *     yt-dlp/               yt-dlp's executable and the notices of what is built into it
 *   config/ guide/ motion/ voices/ templates/ modal/ ...   what the server reads at runtime
 *   licenses/               the GPL, which FFmpeg's build and yt-dlp's are under
 *   packs/                  not shipped: downloaded on demand (whisper, faces, comfyui)
 *   data/                   not shipped: the server creates it on first run
 *
 * Every tool is copied from this machine, never downloaded here: the Node
 * that runs this script, FFmpeg from `--ffmpeg` (else `bundled/ffmpeg/`, else
 * `PATH`), Chrome from `--chrome` (else `bundled/chrome/`, else Puppeteer's
 * cache), `bundled/deep-filter/` from the checkout (`npm run setup:bundled` or
 * Settings > Providers > Local installs it), and `bundled/yt-dlp/` from the
 * checkout (`npm run setup:bundled` or `npm run fetch:ytdlp` fills it), or the
 * folder `--yt-dlp` names. The CI workflow fetches them on a clean runner.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundledToolPath } from "../src/server/install-layout.mjs";
import { YTDLP_FILES } from "./fetch-ytdlp.mjs";
import { buildInto } from "./next-build.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/* The one scratch build (`scripts/build-check.mjs`), so a release leaves no second copy of it. */
const DIST = ".next-build";
const RELEASE_DIR = path.join(ROOT, "release");
const NAME = "Valryn_Studio";
const OUT = path.join(RELEASE_DIR, NAME);

/** What the server reads from its install folder at runtime (every `installRoot()` and `process.cwd()` path). */
export const RUNTIME_PATHS = [
  "config",
  "guide",
  "motion",
  "voices",
  "templates",
  "src/server/db/schema.sql",
  "scripts/motion-lint.mjs",
  "scripts/motion-render.mjs",
  "scripts/motion-fence.mjs",
  "scripts/auk-enhance.py",
  "scripts/faces.py",
  "scripts/choose-folder.ps1",
  "scripts/open-when-ready.bat",
  "scripts/apply-update.mjs",
  "modal",
  "README.md",
  "README.zh-CN.md",
  "LICENSE",
  "NOTICE",
  "docs/INSTALL.md",
  "docs/BENCHMARK.md",
  "docs/screenshots",
  "docs/LOCAL.md",
  "docs/PLUGINS.md",
];

/**
 * Never shipped, wherever they turn up: app state, secrets and local tooling,
 * and Next's per-route `.nft.json` traces, which the server never reads and
 * which list file names from the whole checkout, `data/` included.
 * `public/` is the publishing kit, `deny.txt` included; the app serves nothing from it.
 * Tool caches (pytest, mypy, ruff, Next's build and image cache) are leftovers
 * from running things in this checkout, and a stale image cache would be served.
 */
const NEVER = [
  /\.nft\.json$/,
  /^public(\/|$)/,
  /^data(\/|$)/,
  /(^|\/)\.venv(\/|$)/,
  /(^|\/)\.uv-[^/]+(\/|$)/,
  /(^|\/)__pycache__(\/|$)/,
  /(^|\/)\.(pytest|mypy|ruff)_cache(\/|$)/,
  new RegExp(`^${DIST.replace(".", "\\.")}/cache(/|$)`),
  /\.(key|db|db-wal|db-shm|pem|env)$/i,
  /(^|\/)\.env/,
];

/** The top level of Next's standalone output that the release keeps. Anything else it traced is dropped. */
const STANDALONE_KEEP = new Set(["server.js", "package.json", "node_modules", DIST]);

/** What the app asks FFmpeg for (grep `src/` for libx264, libvpx, libass, loudnorm, drawtext). */
const FFMPEG_ENCODERS = ["libx264", "libvpx-vp9", "libopus", "libmp3lame"];
const FFMPEG_FILTERS = ["subtitles", "drawtext", "loudnorm"];

const log = (line) => console.log(`[release] ${line}`);
const fail = (line) => {
  console.error(`[release] ${line}`);
  process.exit(1);
};
const posix = (p) => p.split(path.sep).join("/");
const shipped = (rel) => !NEVER.some((pattern) => pattern.test(posix(rel)));

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}
const flag = (name) => process.argv.includes(`--${name}`);

function copyInto(source, target) {
  cpSync(source, target, {
    recursive: true,
    filter: (from) => shipped(path.relative(ROOT, from)) && shipped(path.relative(source, from)),
  });
}

function findOnPath(executable) {
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    if (folder && existsSync(path.join(folder, executable))) return folder;
  }
  return null;
}

function ffmpegFolder() {
  const localBundled = bundledToolPath(ROOT, "ffmpeg");
  const folder = arg("ffmpeg") ?? (existsSync(path.join(localBundled, "ffmpeg.exe")) ? localBundled : findOnPath("ffmpeg.exe"));
  if (!folder) fail("No FFmpeg found. Run `npm run setup:bundled` or pass --ffmpeg <folder holding ffmpeg.exe and ffprobe.exe>.");
  for (const tool of ["ffmpeg.exe", "ffprobe.exe"]) {
    if (!existsSync(path.join(folder, tool))) fail(`${tool} is missing from ${folder}.`);
  }
  const ffmpeg = path.join(folder, "ffmpeg.exe");
  const encoders = execFileSync(ffmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8" });
  const filters = execFileSync(ffmpeg, ["-hide_banner", "-filters"], { encoding: "utf8" });
  const missing = [
    ...FFMPEG_ENCODERS.filter((name) => !new RegExp(`\\s${name}\\s`).test(encoders)),
    ...FFMPEG_FILTERS.filter((name) => !new RegExp(`\\s${name}\\s`).test(filters)),
  ];
  if (missing.length) fail(`${ffmpeg} lacks ${missing.join(", ")}. Use a GPL build such as gyan.dev's essentials.`);
  return folder;
}

/** The folder yt-dlp ships from, and its version: the executable must run, and its notices must be beside it. */
export function ytDlpFolder(folder = bundledToolPath(ROOT, "yt-dlp")) {
  for (const name of YTDLP_FILES) {
    if (!existsSync(path.join(folder, name)))
      throw new Error(`${name} is missing from ${folder}. Run: npm run setup:bundled (or npm run fetch:ytdlp)`);
  }
  const version = execFileSync(path.join(folder, "yt-dlp.exe"), ["--ignore-config", "--version"], { encoding: "utf8" }).trim();
  const made = /^(\d{4})\.(\d{2})\.(\d{2})/.exec(version);
  if (!made) throw new Error(`${folder}: yt-dlp.exe names no version.`);
  const days = Math.floor((Date.now() - Date.UTC(+made[1], +made[2] - 1, +made[3])) / 86_400_000);
  return { folder, version, days };
}

/** Newest chrome-headless-shell build in `bundled/chrome/` or a Puppeteer cache, as `@puppeteer/browsers` lays it out. */
function chromeBuild() {
  const candidates = arg("chrome")
    ? [arg("chrome")]
    : [bundledToolPath(ROOT, "chrome"), process.env.PUPPETEER_CACHE_DIR ?? path.join(os.homedir(), ".cache", "puppeteer")];
  for (const cache of candidates) {
    const base = path.join(cache, "chrome-headless-shell");
    const builds = existsSync(base) ? readdirSync(base).filter((name) => name.startsWith("win64-")) : [];
    const newest = builds.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
    if (newest && existsSync(path.join(base, newest, "chrome-headless-shell-win64", "chrome-headless-shell.exe"))) {
      return { source: path.join(base, newest), build: newest };
    }
  }
  fail("No chrome-headless-shell found in bundled/chrome/ or Puppeteer cache. Run: npm run setup:bundled");
}

/*
  Packages shipped whole, with every dependency they declare. Next's
  standalone trace misses them: the lint (`motion-lint.mjs`) and the renderer
  (`motion-render.mjs`) run as their own processes, HyperFrames reads data files
  beside its code (its runtime manifest), and the motion runtime serves GSAP's
  files from disk.
*/
export const WHOLE_PACKAGES = ["@hyperframes/core", "@hyperframes/lint", "@hyperframes/producer", "gsap"];

const BUILTIN = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

/**
 * Packages a package's own code imports by name, declared or not.
 * `@hyperframes/producer` imports `esbuild` without listing it, which only
 * works in a checkout because a dev tool installed it.
 */
export function bareImports(packageDir) {
  const names = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(path.join(dir, entry.name));
        continue;
      }
      if (!/\.(c|m)?js$/.test(entry.name)) continue;
      const text = readFileSync(path.join(dir, entry.name), "utf8");
      for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["']([^"'.\/][^"']*)["']/g)) {
        const parts = match[1].split("/");
        const name = match[1].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
        if (!BUILTIN.has(name) && !BUILTIN.has(match[1]) && /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name)) names.add(name);
      }
    }
  };
  walk(packageDir);
  return [...names];
}

/**
 * The top-level `node_modules/<name>` folders that `roots` need, following
 * `dependencies`, `optionalDependencies` and undeclared bare imports
 * (`bareImports`) the way Node resolves them: a
 * package's own nested `node_modules` first, then each folder above it. A
 * nested copy ships inside its parent's folder; an optional dependency that
 * is not installed (another platform's binary) is skipped.
 */
export function packageClosure(roots, root = ROOT) {
  const top = path.join(root, "node_modules");
  const found = new Set();
  const seen = new Set();
  const visit = (name, from) => {
    let dir = from;
    let location = null;
    for (;;) {
      const candidate = path.join(dir, "node_modules", name);
      if (existsSync(path.join(candidate, "package.json"))) {
        location = candidate;
        break;
      }
      if (path.resolve(dir) === path.resolve(root)) break;
      dir = path.dirname(dir);
    }
    if (!location || seen.has(location)) return;
    seen.add(location);
    if (path.dirname(location) === top || (path.dirname(path.dirname(location)) === top && name.startsWith("@"))) found.add(name);
    const manifest = JSON.parse(readFileSync(path.join(location, "package.json"), "utf8"));
    const declared = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies });
    for (const dep of new Set([...declared, ...bareImports(location)])) visit(dep, location);
  };
  for (const name of roots) {
    if (!existsSync(path.join(top, name, "package.json"))) throw new Error(`${name} is not installed; run npm ci.`);
    visit(name, root);
  }
  return [...found].sort();
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function folderBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? folderBytes(full) : statSync(full).size;
  }
  return total;
}

/** Every file under `dir`, relative to it, with `/` separators. */
export function listFiles(dir, prefix = "") {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...listFiles(path.join(dir, entry.name), rel));
    else files.push(rel);
  }
  return files;
}

/** Files that must never be in a release; empty when the folder is clean. */
export function forbiddenFiles(dir) {
  return listFiles(dir).filter((rel) => !shipped(rel));
}

async function main() {
  if (process.platform !== "win32" || process.arch !== "x64") fail("The portable release is built on Windows x64.");
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  let commit = "unknown";
  try {
    commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    /* A source zip without git. */
  }

  // Check the tools first: a missing one should not cost a build.
  const ffmpeg = ffmpegFolder();
  const chrome = chromeBuild();
  const deepFilter = bundledToolPath(ROOT, "deep-filter", "deep-filter.exe");
  if (!existsSync(deepFilter))
    fail(
      "bundled/deep-filter/deep-filter.exe is missing. Run `npm run setup:bundled` or install DeepFilterNet clean-up in Settings > Providers > Local first.",
    );

  let ytDlp;
  try {
    ytDlp = ytDlpFolder(arg("yt-dlp"));
  } catch (error) {
    fail(error.message);
  }
  // Video sites change; past this yt-dlp itself asks to be updated.
  if (ytDlp.days > 90) log(`yt-dlp ${ytDlp.version} is ${ytDlp.days} days old. Run: npm run fetch:ytdlp`);

  if (!flag("skip-build")) {
    log(`Building the standalone server into ${DIST} ...`);
    process.env.VALRYN_STANDALONE = "1";
    const code = await buildInto(DIST);
    if (code !== 0) fail(`next build exited with ${code}.`);
  }
  const standalone = path.join(ROOT, DIST, "standalone");
  if (!existsSync(path.join(standalone, "server.js")))
    fail(
      `${standalone} has no server.js: the last build was not a release build. Run without --skip-build; a zipped release removes its build.`,
    );

  log(`Assembling ${OUT}`);
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  const dropped = [];
  for (const entry of readdirSync(standalone)) {
    if (STANDALONE_KEEP.has(entry)) copyInto(path.join(standalone, entry), path.join(OUT, entry));
    else dropped.push(entry);
  }
  if (dropped.length) log(`Left out of the standalone output: ${dropped.join(", ")}`);
  copyInto(path.join(ROOT, DIST, "static"), path.join(OUT, DIST, "static"));

  for (const rel of RUNTIME_PATHS) {
    const source = path.join(ROOT, rel);
    if (!existsSync(source)) fail(`${rel} is missing from the checkout.`);
    copyInto(source, path.join(OUT, rel));
  }

  const whole = packageClosure(WHOLE_PACKAGES);
  for (const name of whole) {
    // Replaces whatever partial copy Next traced, so the package is exactly what npm installed.
    rmSync(path.join(OUT, "node_modules", name), { recursive: true, force: true });
    copyInto(path.join(ROOT, "node_modules", name), path.join(OUT, "node_modules", name));
  }
  log(`Shipped whole: ${whole.length} packages for HyperFrames and GSAP.`);

  mkdirSync(bundledToolPath(OUT, "node"), { recursive: true });
  cpSync(process.execPath, bundledToolPath(OUT, "node", "node.exe"));
  mkdirSync(bundledToolPath(OUT, "ffmpeg"), { recursive: true });
  for (const tool of ["ffmpeg.exe", "ffprobe.exe"]) cpSync(path.join(ffmpeg, tool), bundledToolPath(OUT, "ffmpeg", tool));
  copyInto(chrome.source, bundledToolPath(OUT, "chrome", "chrome-headless-shell", chrome.build));
  mkdirSync(bundledToolPath(OUT, "deep-filter"), { recursive: true });
  cpSync(deepFilter, bundledToolPath(OUT, "deep-filter", "deep-filter.exe"));
  mkdirSync(bundledToolPath(OUT, "yt-dlp"), { recursive: true });
  for (const name of YTDLP_FILES) cpSync(path.join(ytDlp.folder, name), bundledToolPath(OUT, "yt-dlp", name));
  mkdirSync(path.join(OUT, "licenses"), { recursive: true });
  cpSync(path.join(ROOT, "scripts", "release", "GPL-3.0.txt"), path.join(OUT, "licenses", "GPL-3.0.txt"));

  const launcher = readFileSync(path.join(ROOT, "scripts", "release", "start.bat"));
  if (launcher.some((byte) => byte > 0x7f)) fail("scripts/release/start.bat must be pure ASCII.");
  writeFileSync(path.join(OUT, "start.bat"), launcher);
  cpSync(path.join(ROOT, "scripts", "release", "THIRD_PARTY.txt"), path.join(OUT, "THIRD_PARTY.txt"));

  const version = {
    version: pkg.version,
    commit,
    built_at: new Date().toISOString(),
    node: process.version,
    chrome: chrome.build,
    yt_dlp: ytDlp.version,
    ffmpeg: execFileSync(path.join(ffmpeg, "ffmpeg.exe"), ["-hide_banner", "-version"], { encoding: "utf8" }).split("\n")[0].trim(),
    // For the updater (apply-update.mjs): what this release put in the folder, so the next one can take it away.
    entries: [...readdirSync(OUT), "VERSION.json"].sort(),
    workflows: readdirSync(path.join(OUT, "config", "workflows")).sort(),
  };
  writeFileSync(path.join(OUT, "VERSION.json"), `${JSON.stringify(version, null, 2)}\n`);

  const forbidden = forbiddenFiles(OUT);
  if (forbidden.length) fail(`Refusing to ship: ${forbidden.slice(0, 10).join(", ")}`);
  log(`Folder ready: ${(folderBytes(OUT) / 1024 ** 2).toFixed(0)} MB.`);

  if (flag("no-zip")) return;
  const zip = path.join(RELEASE_DIR, `${NAME}_${pkg.version}_${commit}_win-x64.zip`);
  rmSync(zip, { force: true });
  log(`Zipping ${path.basename(zip)} ...`);
  // Windows' own bsdtar writes zip from the extension; no 7-Zip needed to make or open it. Named by
  // path because Git's GNU tar is often first on PATH and reads `D:` as a remote host.
  const bsdtar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  execFileSync(bsdtar, ["-a", "-c", "-f", path.basename(zip), NAME], { cwd: RELEASE_DIR, stdio: "inherit" });
  const digest = sha256(zip);
  writeFileSync(`${zip}.sha256`, `${digest}  ${path.basename(zip)}\n`);
  log(`${path.basename(zip)}: ${(statSync(zip).size / 1024 ** 2).toFixed(0)} MB, sha256 ${digest}`);
  // The zip is the release; the folder it was made from is the same files again.
  rmSync(OUT, { recursive: true, force: true });
  // And the build it was assembled from, close to a gigabyte that `start.bat` never reads.
  rmSync(path.join(ROOT, DIST), { recursive: true, force: true });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
