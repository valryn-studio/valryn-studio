import { existsSync } from "node:fs";
import { bundledFile } from "./install-paths";

/*
  Where FFmpeg is, shaped like `deepFilterBinary()` in `deep-filter.ts`. The
  release archive ships its own copy, so `PATH` is only the last resort.

  Resolution order, for each tool independently:

    1. `VALRYN_FFMPEG` / `VALRYN_FFPROBE`, returned as given. An override that
       does not exist is NOT quietly replaced by the one on PATH — someone who
       names a binary wants that binary, and a spawn failure naming their path
       is a better answer than silently running a different build.
    2. `<installRoot>/bundled/ffmpeg/`, where the release archive and `npm run setup:bundled` put them.
    3. The bare name, left to `PATH`.

  Not memoized on purpose. The lookup is one `existsSync` against a spawn that
  costs milliseconds, and a cache would make the resolution order untestable
  across test files for no measurable gain.
*/

const OVERRIDE: Record<Tool, string> = {
  ffmpeg: "VALRYN_FFMPEG",
  ffprobe: "VALRYN_FFPROBE",
};

type Tool = "ffmpeg" | "ffprobe";

function resolveTool(tool: Tool): string {
  const configured = process.env[OVERRIDE[tool]]?.trim();
  if (configured) return configured;
  const bundled = bundledFile("ffmpeg", process.platform === "win32" ? `${tool}.exe` : tool);
  if (existsSync(bundled)) return bundled;
  return tool;
}

/** The `ffmpeg` to spawn. Never spawn the bare name directly. */
export function ffmpegPath(): string {
  return resolveTool("ffmpeg");
}

/** The `ffprobe` to spawn. Never spawn the bare name directly. */
export function ffprobePath(): string {
  return resolveTool("ffprobe");
}
