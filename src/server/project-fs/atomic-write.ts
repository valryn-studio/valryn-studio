import fs from "node:fs";
import { randomUUID } from "node:crypto";

/*
  Writing an owner file or sidecar in place: write a sibling temp file, then
  rename it over the target. On Windows that rename fails with EPERM, EACCES or
  EBUSY while anything else holds the target open (the folder watcher, a scan,
  an editor or an antivirus scan), so it is retried briefly. Either way the temp
  file is removed; only a killed process can leave one behind.
*/

const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Waits between rename attempts, in ms: about half a second in total. */
export const RENAME_RETRY_DELAYS_MS = [15, 30, 60, 120, 240] as const;

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Read a file Valryn rewrites in place (cut.json, its subtitles, the review
 * notes). Always in one go: a retried rename waits without letting anything else
 * run, so an async read left half done in this process would hold the file open
 * until the write gave up.
 */
export function readTextSync(file: string): string {
  return fs.readFileSync(file, "utf8");
}

export function renameWithRetrySync(from: string, to: string, rename: (from: string, to: string) => void = fs.renameSync): void {
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !TRANSIENT.has(code) || attempt >= RENAME_RETRY_DELAYS_MS.length) throw error;
      pause(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

export function writeTextAtomicSync(target: string, text: string, rename?: (from: string, to: string) => void): void {
  const temporary = `${target}.valryn-${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text, { flag: "wx" });
    renameWithRetrySync(temporary, target, rename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function writeJsonAtomicSync(target: string, value: unknown, rename?: (from: string, to: string) => void): void {
  writeTextAtomicSync(target, `${JSON.stringify(value, null, 2)}\n`, rename);
}

/*
  Creating a file that must not exist yet: a new sidecar, a share copy, an
  export's .srt. It is written whole beside the target and then hard-linked
  into place, so the name appears complete or not at all and an existing file
  is never replaced (EEXIST). Where the volume refuses hard links the copy
  falls back to an exclusive copy of the finished temp file.
*/
export function createWholeSync(target: string, write: (temporary: string) => void): void {
  const temporary = `${target}.valryn-${randomUUID()}.tmp`;
  try {
    write(temporary);
    try {
      fs.linkSync(temporary, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV") throw error;
      fs.copyFileSync(temporary, target, fs.constants.COPYFILE_EXCL);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function createTextSync(target: string, text: string): void {
  createWholeSync(target, (temporary) => fs.writeFileSync(temporary, text, { flag: "wx" }));
}

export function createJsonSync(target: string, value: unknown): void {
  createTextSync(target, `${JSON.stringify(value, null, 2)}\n`);
}
