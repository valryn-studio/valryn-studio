/**
 * Canonical top-level layout for third-party folders inside a Valryn install.
 *
 * Shared by both the TypeScript server (`src/server/media/install-paths.ts`)
 * and plain Node build/release scripts (`scripts/release.mjs`,
 * `scripts/setup-bundled.mjs`, `scripts/fetch-ytdlp.mjs`,
 * `scripts/release-smoke.mjs`), so folder names are defined in one place.
 */
import path from "node:path";

/** Shipped third-party executables inside the release zip (and fetched in dev by `npm run setup:bundled`). */
export const BUNDLED_DIR = "bundled";

/** On-demand downloaded packs, safe to delete and re-fetch. */
export const PACKS_DIR = "packs";

export const BUNDLED_TOOLS = /** @type {const} */ (["node", "ffmpeg", "chrome", "deep-filter", "yt-dlp"]);
export const PACK_DIRS = /** @type {const} */ (["whisper", "faces", "comfyui"]);

/** Pinned FFmpeg essentials build (GPL, includes libx264) used by both `npm run setup:bundled` and CI releases. */
export const FFMPEG_PIN = {
  url: "https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip",
  sha256: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
};

/**
 * Canonical path under `<root>/bundled/<tool>/...`.
 * @param {string} root
 * @param {"node" | "ffmpeg" | "chrome" | "deep-filter" | "yt-dlp"} tool
 * @param {...string} rest
 */
export function bundledToolPath(root, tool, ...rest) {
  return path.join(root, BUNDLED_DIR, tool, ...rest);
}

/**
 * Canonical path under `<root>/packs/<pack>/...`.
 * @param {string} root
 * @param {"whisper" | "faces" | "comfyui"} pack
 * @param {...string} rest
 */
export function packDirPath(root, pack, ...rest) {
  return path.join(root, PACKS_DIR, pack, ...rest);
}
