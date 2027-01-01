import { spawn, type SpawnOptions } from "node:child_process";
import path from "node:path";
import { opError } from "../errors";

/*
  Reveal a file inside a registered project in the system file manager
  (Explorer on Windows, Finder on macOS). Always invoked directly with
  shell: false — never through cmd.exe, PowerShell or /bin/sh.
*/

export interface RevealCommand {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export type RevealRunner = (file: string, args: string[], options: SpawnOptions) => void;

const defaultRunner: RevealRunner = (file, args, options) => {
  const child = spawn(file, args, options);
  child.unref();
};

/** Build the argv to open the system file manager with `absolutePath` selected. */
export function revealCommand(absolutePath: string, platform: NodeJS.Platform = process.platform): RevealCommand {
  if (/[\0\r\n]/.test(absolutePath)) throw opError(400, "Path contains invalid control characters.");
  if (platform === "win32") {
    if (absolutePath.includes('"')) throw opError(400, "Path contains invalid characters.");
    const winPath = path.win32.resolve(absolutePath);
    // Quote the path with windowsVerbatimArguments so Explorer does not split on commas in /select,<path>.
    return { file: "explorer.exe", args: [`/select,"${winPath}"`], windowsVerbatimArguments: true };
  }
  if (platform === "darwin") {
    return { file: "open", args: ["-R", absolutePath] };
  }
  throw opError(400, "Show in folder is supported on Windows and macOS.");
}

/** Open the system file manager with `absolutePath` selected, never through a shell. */
export function revealInFolder(
  absolutePath: string,
  runner: RevealRunner = defaultRunner,
  platform: NodeJS.Platform = process.platform,
): RevealCommand {
  const cmd = revealCommand(absolutePath, platform);
  runner(cmd.file, cmd.args, {
    shell: false,
    detached: true,
    stdio: "ignore",
    ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return cmd;
}
