import { spawn } from "node:child_process";
import path from "node:path";

/*
  Unpacking whole archives and running the programs an install needs.

  `unzip.ts` takes a few named files out of a small zip in memory; a portable
  ComfyUI is a 2 GB 7z of thousands of files, which needs a real extractor.
  Windows ships one: bsdtar (libarchive) as `System32\tar.exe`, which reads zip
  and 7z and refuses member paths that are absolute or climb out with `..`.
  It is named by its full path, because the `tar` first on PATH may be Git's
  GNU tar, which reads `D:` as a remote host and cannot open 7z.
*/

export interface RunOptions {
  cwd: string;
  signal?: AbortSignal;
}
export type RunProgram = (program: string, args: string[], options: RunOptions) => Promise<void>;

/** The extractor: Windows' own bsdtar there, `bsdtar` from PATH elsewhere. */
export function extractor(): string {
  return process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "bsdtar";
}

/** Run a program to completion, failing with the end of what it printed when it exits non-zero. */
export const runProgram: RunProgram = (program, args, { cwd, signal }) =>
  new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, windowsHide: true, signal, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const keep = (chunk: Buffer) => {
      tail = (tail + chunk.toString("utf8")).slice(-2000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${path.basename(program)} ${args.slice(0, 4).join(" ")} exited with ${code}: ${tail.trim().split(/\r?\n/).slice(-5).join(" ")}`,
          ),
        );
    });
  });

/** Unpack all of `archive` into `into`, dropping `strip` leading folders from every member. */
export function unpackArchive(archive: string, into: string, strip = 0, signal?: AbortSignal, run: RunProgram = runProgram): Promise<void> {
  const args = ["-xf", archive, "-C", into];
  if (strip > 0) args.push("--strip-components", String(strip));
  return run(extractor(), args, { cwd: into, signal });
}
