import { execFileSync, spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync, readdirSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { refused } from "../errors";
import { ffmpegPath } from "./ffmpeg";
import { bundledFile } from "./install-paths";

/*
  A stretch of a video on a web page, fetched with yt-dlp, which the portable
  release carries and a checkout fetches. It is asked two things: what the page
  says about the video (no download), and one stretch of it. Each run is told
  its arguments outright: no config file, plugins, cookies, playlists or
  commands.
  A page asked for by an op must be on the internet, never this computer or its
  network.
*/

/** The yt-dlp to run: VALRYN_YTDLP as given, else `bundled/yt-dlp/` in the install, else PATH. */
export function ytDlpPath(): string {
  const configured = process.env.VALRYN_YTDLP?.trim();
  if (configured) return configured;
  const bundled = bundledFile("yt-dlp", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  return existsSync(bundled) ? bundled : "yt-dlp";
}

export const YTDLP_MISSING =
  "Reading a video page needs yt-dlp, which is not installed. The user can run npm run setup:bundled (or npm run fetch:ytdlp), or put yt-dlp in bundled/yt-dlp/ in the Valryn install, on PATH, or where VALRYN_YTDLP says (docs/INSTALL.md).";
/** The longest stretch one import takes. */
export const MAX_CLIP_S = 60;
/** The largest short edge fetched. */
export const CLIP_HEIGHT = 1080;
const PROBE_TIMEOUT_MS = 90_000;
const CLIP_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT = 32 * 1024 * 1024;

function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  const six = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(six);
  if (mapped) return privateAddress(mapped[1]);
  // Only 2000::/3 is the public internet.
  return !/^[23][0-9a-f]{3}:/.test(six);
}

/** The page's URL as given, or a refusal: http(s), no sign-in in it, and not an address of this computer or its network. */
export async function publicPage(url: string): Promise<string> {
  let page: URL;
  try {
    page = new URL(url);
  } catch {
    throw refused("That is not a web address.");
  }
  if (page.protocol !== "https:" && page.protocol !== "http:") throw refused("Only http and https pages can be read.");
  if (page.username || page.password) throw refused("Leave the user name and password out of the address.");
  const host = page.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((entry) => entry.address);
  } catch {
    throw refused(`${host} was not found.`);
  }
  if (!addresses.length || addresses.some(privateAddress))
    throw refused("That address is on this computer or its network, not a web page.");
  return page.href;
}

/** What yt-dlp is always told, whichever page it reads. */
function baseArgs(): string[] {
  return [
    "--ignore-config",
    "--no-plugin-dirs",
    "--no-cache-dir",
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--no-cookies",
    "--no-cookies-from-browser",
    // YouTube's pages need a JavaScript runtime; this is the Node Valryn runs on.
    "--js-runtimes",
    `node:${process.execPath}`,
    "--socket-timeout",
    "30",
    "--retries",
    "2",
  ];
}

/** Variables yt-dlp and FFmpeg need to run; nothing of Valryn's is passed on. */
function plainEnv(): NodeJS.ProcessEnv {
  const kept = [
    "PATH",
    "Path",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "LANG",
  ];
  return {
    ...Object.fromEntries(kept.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]]))),
    PYTHONIOENCODING: "utf-8",
    NODE_ENV: process.env.NODE_ENV,
  };
}

function kill(pid: number | undefined) {
  if (!pid) return;
  try {
    // yt-dlp hands the download to FFmpeg, which must stop with it.
    if (process.platform === "win32")
      execFileSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
      });
    else process.kill(-pid, "SIGKILL");
  } catch {
    /* It had already ended. */
  }
}

async function ytDlp(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(ytDlpPath(), args, {
      env: plainEnv(),
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let stopped: string | null = null;
    const stop = (why: string) => {
      stopped ??= why;
      kill(child.pid);
    };
    const timer = setTimeout(() => stop("The page took too long to answer."), timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
      if (out.length > MAX_OUTPUT) stop("The page described more than Valryn reads.");
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      err = (err + chunk).slice(-20_000);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(refused(error.code === "ENOENT" ? YTDLP_MISSING : `yt-dlp could not run: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (stopped) return reject(refused(stopped));
      if (code === 0) return resolve(out);
      const said = err
        .split(/\r?\n/)
        .filter((line) => /^ERROR/.test(line))
        .at(-1)
        ?.replace(/^ERROR:\s*/, "")
        .replace(/; please report this issue.*$/i, "")
        .slice(0, 400);
      reject(refused(`yt-dlp could not read it: ${said || `it ended with code ${code}`}`));
    });
  });
}

export interface PageVideo {
  url: string;
  title: string | null;
  channel: string | null;
  duration_s: number | null;
  /** yyyy-mm-dd. */
  uploaded: string | null;
  /** As the page states it; null when it states none. */
  license: string | null;
  width: number | null;
  height: number | null;
  live: boolean;
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null);

/** What the page says about its video. Downloads no video. */
export async function readPage(url: string): Promise<PageVideo> {
  const out = await ytDlp([...baseArgs(), "--skip-download", "--dump-single-json", "--", url], PROBE_TIMEOUT_MS);
  let info: Record<string, unknown>;
  try {
    info = JSON.parse(out);
  } catch {
    throw refused("yt-dlp did not describe a video on that page.");
  }
  if (info._type === "playlist" || Array.isArray(info.entries)) throw refused("That page is a list of videos. Name the page of one video.");
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(text(info.upload_date) ?? "");
  return {
    url: text(info.webpage_url) ?? url,
    title: text(info.title),
    channel: text(info.channel) ?? text(info.uploader) ?? text(info.creator),
    duration_s: number(info.duration),
    uploaded: date ? `${date[1]}-${date[2]}-${date[3]}` : null,
    license: text(info.license),
    width: number(info.width),
    height: number(info.height),
    live: info.is_live === true || info.live_status === "is_live" || info.live_status === "is_upcoming",
  };
}

/** Fetch one stretch into `directory` as H.264 and AAC, up to 1080p, cut where it was asked to the frame. Returns the file. */
export async function fetchStretch(url: string, fromS: number, toS: number, directory: string): Promise<string> {
  const ffmpeg = ffmpegPath();
  await ytDlp(
    [
      ...baseArgs(),
      "--format",
      "bv*+ba/b",
      "--format-sort",
      `res:${CLIP_HEIGHT},vcodec:h264,acodec:aac`,
      "--download-sections",
      `*${fromS}-${toS}`,
      "--force-keyframes-at-cuts",
      "--downloader-args",
      "ffmpeg_o:-c:v libx264 -preset medium -crf 16 -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart",
      "--merge-output-format",
      "mp4",
      "--no-mtime",
      "--no-part",
      ...(path.isAbsolute(ffmpeg) ? ["--ffmpeg-location", ffmpeg] : []),
      "--output",
      `${directory.replace(/\\/g, "/").replace(/%/g, "%%")}/clip.%(ext)s`,
      "--",
      url,
    ],
    CLIP_TIMEOUT_MS,
  );
  const made = readdirSync(directory).filter((name) => /^clip\.(mp4|mkv|webm|mov)$/i.test(name));
  if (made.length !== 1) throw refused("The page gave no video for that stretch.");
  return path.join(directory, made[0]);
}
