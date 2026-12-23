import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";

/*
  How long each op took, one JSON line per call in data/logs/ops.jsonl
  (`npm run op-timings` sums it up). Only the op's name, project, outcome,
  milliseconds and whether the app or the film agent called it are kept,
  never its input. Kept apart from the activity log, which the Logs panel
  shows, so reads like get_cut do not bury it. Past 8 MB the file becomes
  ops.1.jsonl and a new one starts.
*/

export interface OpTiming {
  op: string;
  project?: string;
  ms: number;
  ok: boolean;
  code?: string;
  caller: "app" | "agent";
}

const MAX_BYTES = 8 * 1024 * 1024;

export function opTimingsFile(): string {
  return process.env.VALRYN_OP_TIMINGS
    ? path.resolve(process.env.VALRYN_OP_TIMINGS)
    : path.resolve(process.cwd(), "data", "logs", "ops.jsonl");
}

/** Where a full log goes: ops.jsonl becomes ops.1.jsonl, any other name gets .1 added. */
export function rotatedFile(file: string): string {
  return /\.jsonl$/.test(file) ? file.replace(/\.jsonl$/, ".1.jsonl") : `${file}.1`;
}

let writing: Promise<void> = Promise.resolve();

/** Append one call's timing. Never fails the call: a log that cannot be written is skipped. Resolves once written. */
export function recordOpTiming(timing: OpTiming): Promise<void> {
  const file = opTimingsFile();
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...timing })}\n`;
  writing = writing
    .then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      const size = await stat(file).then(
        (info) => info.size,
        () => 0,
      );
      if (size > MAX_BYTES) await rename(file, rotatedFile(file));
      await appendFile(file, line, "utf8");
    })
    .catch(() => {});
  return writing;
}

/** Resolves once every timing recorded so far is written. */
export function opTimingsWritten(): Promise<void> {
  return writing;
}
