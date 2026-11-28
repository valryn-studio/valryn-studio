import path from "node:path";

/**
 * The folder Valryn is installed in: where its own shipped files live.
 *
 * This is the seam the packaged build needs. Today every server path resolves
 * from `process.cwd()` because the app is started from its own directory, and
 * this function says so in one place instead of twenty. A release archive that
 * is launched from elsewhere, and later a packaged build with a read-only
 * resource directory, change this function and nothing else.
 *
 * It is deliberately NOT the place to put writable state. `data/` is a separate
 * question with a separate answer, because an installed app may not be allowed
 * to write beside its own binaries.
 */
export function installRoot(): string {
  return path.resolve(process.cwd());
}
