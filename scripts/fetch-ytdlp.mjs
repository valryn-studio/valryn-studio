/**
 * Fetch yt-dlp's newest Windows release into `bundled/yt-dlp/`, where the checkout
 * runs it and the portable release copies it from:
 *
 *   npm run fetch:ytdlp
 *
 * `yt-dlp.exe` is checked against the SHA2-256SUMS published with that
 * release, and the notices of the projects built into it are kept beside it
 * (THIRD_PARTY_LICENSES.txt, of the same version), as their licences ask.
 * The newest is taken, not a pinned one: video sites change, and an old
 * yt-dlp stops reading them.
 */
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundledToolPath } from "../src/server/install-layout.mjs";

const REPO = "https://github.com/yt-dlp/yt-dlp";
export const YTDLP_FILES = ["yt-dlp.exe", "THIRD_PARTY_LICENSES.txt"];

async function get(fetchImpl, url) {
  const response = await fetchImpl(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return response;
}

/** Fetch into `folder`; returns the version. Nothing there changes unless every file is good. */
export async function fetchYtDlp(folder, fetchImpl = fetch) {
  const latest = await get(fetchImpl, `${REPO}/releases/latest`);
  const tag = /^https:\/\/github\.com\/yt-dlp\/yt-dlp\/releases\/tag\/([\d.]+)$/.exec(latest.url)?.[1];
  if (!tag) throw new Error(`No release named at ${latest.url}.`);
  const assets = `${REPO}/releases/download/${tag}`;
  const sums = await (await get(fetchImpl, `${assets}/SHA2-256SUMS`)).text();
  const expected = /^([0-9a-f]{64})\s+\*?yt-dlp\.exe\r?$/m.exec(sums)?.[1];
  if (!expected) throw new Error(`SHA2-256SUMS of ${tag} does not list yt-dlp.exe.`);
  const exe = Buffer.from(await (await get(fetchImpl, `${assets}/yt-dlp.exe`)).arrayBuffer());
  const actual = createHash("sha256").update(exe).digest("hex");
  if (actual !== expected) throw new Error(`yt-dlp.exe ${tag} has sha256 ${actual}, expected ${expected}.`);
  const notices = await (await get(fetchImpl, `https://raw.githubusercontent.com/yt-dlp/yt-dlp/${tag}/THIRD_PARTY_LICENSES.txt`)).text();
  if (!/license/i.test(notices)) throw new Error(`THIRD_PARTY_LICENSES.txt of ${tag} is not the notices.`);

  mkdirSync(folder, { recursive: true });
  const contents = [exe, notices];
  const parts = YTDLP_FILES.map((name) => path.join(folder, `${name}.part`));
  try {
    parts.forEach((part, index) => writeFileSync(part, contents[index]));
    YTDLP_FILES.forEach((name, index) => renameSync(parts[index], path.join(folder, name)));
  } finally {
    for (const part of parts) rmSync(part, { force: true });
  }
  return tag;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const folder = bundledToolPath(root, "yt-dlp");
  try {
    console.log(`yt-dlp ${await fetchYtDlp(folder)} is in ${path.resolve(folder)}.`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
