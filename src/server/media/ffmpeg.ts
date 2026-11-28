import { existsSync } from "node:fs";
import path from "node:path";
import { installRoot } from "../install-root";

/*
  Where FFmpeg is, shaped like `deepFilterBinary()` in `deep-filter.ts`, which
  already solves this problem for one executable.

  Every ffmpeg and ffprobe call used to spawn the bare name, so resolution was
  `PATH` and only `PATH`. That is fine on a developer machine and useless to a
  release archive that ships its own copy, which is the whole point of bundling
  it: FFmpeg is the dependency new users most often get wrong.

  Resolution order, for each tool independently:

    1. `VALRYN_FFMPEG` / `VALRYN_FFPROBE`, returned as given. An override that
       does not exist is NOT quietly replaced by the one on PATH — someone who
       names a binary wants that binary, and a spawn failure naming their path
       is a better answer than silently running a different build.
    2. `<installRoot>/ffmpeg/`, where the release archive puts them.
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
  const bundled = path.join(
    installRoot(),
    "ffmpeg",
    process.platform === "win32" ? `${tool}.exe` : tool
  );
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
