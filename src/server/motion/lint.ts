import { execFile } from "node:child_process";
import path from "node:path";
import type { lintProject } from "@hyperframes/lint";

/*
  HyperFrames' lint, run by scripts/motion-lint.mjs in a process of its own
  with a cap on memory and time: in the server's process, a composition it
  cannot digest could take all its memory and end Valryn with it.
*/

const LINT_SCRIPT = path.resolve(process.cwd(), "scripts", "motion-lint.mjs");
/** An ordinary composition takes under 100 MB and a second. */
const LIMITS = { memoryMb: 512, timeMs: 30_000 };

type LintResults = Awaited<ReturnType<typeof lintProject>>["results"];

/** The lint's findings per file, or why it could not finish. */
export function lintComposition(folder: string, signal?: AbortSignal, limits = LIMITS): Promise<{ results: LintResults; failure?: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [`--max-old-space-size=${limits.memoryMb}`, LINT_SCRIPT, folder],
      { timeout: limits.timeMs, signal, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          try {
            return resolve(JSON.parse(stdout));
          } catch {
            return resolve({ results: [], failure: "HyperFrames' lint gave no readable result." });
          }
        }
        const outOfMemory = /heap out of memory|heap limit/i.test(stderr);
        const outOfTime = error.killed && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && !signal?.aborted;
        if (outOfMemory || outOfTime) {
          const limit = outOfMemory ? `${limits.memoryMb} MB of memory` : `${limits.timeMs / 1000} seconds`;
          return resolve({
            results: [],
            failure: `HyperFrames' lint was stopped at its limit of ${limit}, so this composition was not linted. Make its scripts smaller or simpler (large nested loops, long inline data), then check again.`,
          });
        }
        const reason = /^\w*Error: .+$/m.exec(stderr)?.[0] ?? error.message.split("\n")[0];
        resolve({ results: [], failure: `HyperFrames' lint failed: ${reason}` });
      },
    );
  });
}
