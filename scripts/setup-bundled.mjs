/**
 * Populate `bundled/` in a source checkout with the same pinned third-party
 * executables the portable release ships:
 *
 *   npm run setup:bundled
 *   npm run setup:bundled -- --ffmpeg D:\ffmpeg\bin --chrome C:\cache\puppeteer
 *
 * Layout (`bundled/`):
 *   node/node.exe        the Node running this script
 *   ffmpeg/              ffmpeg.exe and ffprobe.exe (pinned GPL essentials build)
 *   chrome/              chrome-headless-shell from Puppeteer's cache
 *   deep-filter/         DeepFilterNet 3 executable (pinned in config/models.json)
 *   yt-dlp/              yt-dlp.exe and THIRD_PARTY_LICENSES.txt
 *
 * Existing verified copies are skipped; pass `--force` to refresh everything.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUNDLED_DIR, FFMPEG_PIN, bundledToolPath } from "../src/server/install-layout.mjs";
import { fetchYtDlp, YTDLP_FILES } from "./fetch-ytdlp.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const log = (line) => console.log(`[setup:bundled] ${line}`);
const fail = (line) => {
  console.error(`[setup:bundled] ${line}`);
  process.exit(1);
};

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}
const flag = (name) => process.argv.includes(`--${name}`);

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function sha256File(file) {
  return sha256Buffer(readFileSync(file));
}

async function downloadChecked(url, expectedSha256, label) {
  log(`Downloading ${label} ...`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  const buf = Buffer.from(await response.arrayBuffer());
  const actual = sha256Buffer(buf);
  if (actual !== expectedSha256) {
    throw new Error(`${label} sha256 ${actual}, expected ${expectedSha256}.`);
  }
  return buf;
}

function setupNode(force) {
  const name = process.platform === "win32" ? "node.exe" : "node";
  const dest = bundledToolPath(ROOT, "node", name);
  if (!force && existsSync(dest)) {
    try {
      const current = execFileSync(dest, ["-v"], { encoding: "utf8" }).trim();
      if (current === process.version) {
        log(`node ${current} OK.`);
        return;
      }
    } catch {
      /* Replace broken copy. */
    }
  }
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(process.execPath, dest);
  log(`node ${process.version} -> ${path.relative(ROOT, dest)}`);
}

async function setupFfmpeg(force) {
  const destDir = bundledToolPath(ROOT, "ffmpeg");
  const ffmpegDest = path.join(destDir, "ffmpeg.exe");
  const ffprobeDest = path.join(destDir, "ffprobe.exe");
  if (!force && existsSync(ffmpegDest) && existsSync(ffprobeDest)) {
    log("ffmpeg OK.");
    return;
  }
  mkdirSync(destDir, { recursive: true });

  const given = arg("ffmpeg");
  if (given) {
    for (const tool of ["ffmpeg.exe", "ffprobe.exe"]) {
      const src = path.join(given, tool);
      if (!existsSync(src)) fail(`${tool} is missing from ${given}.`);
      cpSync(src, path.join(destDir, tool));
    }
    log(`ffmpeg copied from ${given} -> ${path.relative(ROOT, destDir)}`);
    return;
  }

  if (process.platform !== "win32" || process.arch !== "x64") {
    fail("Automatic FFmpeg download is Windows x64 only. Pass --ffmpeg <folder>.");
  }

  const zipBytes = await downloadChecked(FFMPEG_PIN.url, FFMPEG_PIN.sha256, "FFmpeg");
  const temp = path.join(os.tmpdir(), `valryn-ffmpeg-${Date.now()}`);
  const zipPath = path.join(temp, "ffmpeg.zip");
  mkdirSync(temp, { recursive: true });
  try {
    writeFileSync(zipPath, zipBytes);
    const bsdtar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    execFileSync(bsdtar, ["-x", "-f", zipPath, "-C", temp], { stdio: "ignore" });
    const findFile = (dir, target) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const hit = findFile(full, target);
          if (hit) return hit;
        } else if (entry.name.toLowerCase() === target) {
          return full;
        }
      }
      return null;
    };
    const ffmpegSrc = findFile(temp, "ffmpeg.exe");
    const ffprobeSrc = findFile(temp, "ffprobe.exe");
    if (!ffmpegSrc || !ffprobeSrc) throw new Error("FFmpeg archive did not contain ffmpeg.exe and ffprobe.exe.");
    cpSync(ffmpegSrc, ffmpegDest);
    cpSync(ffprobeSrc, ffprobeDest);
    log(`ffmpeg -> ${path.relative(ROOT, destDir)}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function findNewestChromeBuild(base) {
  const builds = existsSync(base) ? readdirSync(base).filter((name) => name.startsWith("win64-")) : [];
  const newest = builds.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  if (!newest || !existsSync(path.join(base, newest, "chrome-headless-shell-win64", "chrome-headless-shell.exe"))) {
    return null;
  }
  return { source: path.join(base, newest), build: newest };
}

function setupChrome(force) {
  const destBase = bundledToolPath(ROOT, "chrome", "chrome-headless-shell");
  if (!force && findNewestChromeBuild(destBase)) {
    log(`chrome ${findNewestChromeBuild(destBase).build} OK.`);
    return;
  }
  const cache = arg("chrome") ?? process.env.PUPPETEER_CACHE_DIR ?? path.join(os.homedir(), ".cache", "puppeteer");
  let found = findNewestChromeBuild(path.join(cache, "chrome-headless-shell"));
  if (!found) {
    log("Installing chrome-headless-shell via Puppeteer ...");
    const npx = process.platform === "win32" ? "npx.cmd" : "npx";
    execFileSync(npx, ["puppeteer", "browsers", "install", "chrome-headless-shell"], { cwd: ROOT, stdio: "inherit" });
    found = findNewestChromeBuild(path.join(cache, "chrome-headless-shell"));
  }
  if (!found) fail(`No chrome-headless-shell found in ${cache}.`);
  const target = path.join(destBase, found.build);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(found.source, target, { recursive: true });
  log(`chrome ${found.build} -> ${path.relative(ROOT, target)}`);
}

async function setupDeepFilter(force) {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, "config", "models.json"), "utf8"));
  const platform = `${process.platform}-${process.arch}`;
  const pin = manifest.host_models.find((item) => item.pack === "voice" && item.platform === platform);
  if (!pin) fail(`No deep-filter pin in config/models.json for ${platform}.`);

  const dest = bundledToolPath(ROOT, "deep-filter", pin.filename);
  if (!force && existsSync(dest) && sha256File(dest) === pin.sha256) {
    log(`deep-filter ${pin.revision} OK.`);
    return;
  }
  const url = `https://github.com/${pin.repo}/releases/download/${pin.revision}/${pin.repo_path}`;
  const bytes = await downloadChecked(url, pin.sha256, `deep-filter ${pin.revision}`);
  mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  writeFileSync(part, bytes, { mode: 0o755 });
  renameSync(part, dest);
  log(`deep-filter ${pin.revision} -> ${path.relative(ROOT, dest)}`);
}

async function setupYtDlp(force) {
  const destDir = bundledToolPath(ROOT, "yt-dlp");
  if (!force && YTDLP_FILES.every((name) => existsSync(path.join(destDir, name)))) {
    log("yt-dlp OK.");
    return;
  }
  const tag = await fetchYtDlp(destDir);
  log(`yt-dlp ${tag} -> ${path.relative(ROOT, destDir)}`);
}

async function main() {
  const force = flag("force");
  mkdirSync(path.join(ROOT, BUNDLED_DIR), { recursive: true });
  setupNode(force);
  await setupFfmpeg(force);
  setupChrome(force);
  await setupDeepFilter(force);
  await setupYtDlp(force);
  log(`All bundled tools ready in ${BUNDLED_DIR}/.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
