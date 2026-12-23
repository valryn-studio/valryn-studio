import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { clearScratch } from "./scratch.mjs";

it("clears its own folders and those of finished runs, never those of a run still going", () => {
  const parent = mkdtempSync(path.join(tmpdir(), "valryn-scratch-"));
  try {
    // This test's parent process is certainly running; no process has the last id.
    const own = "1",
      going = String(process.ppid),
      gone = "2147483646";
    for (const name of [own, going, gone, "left-by-an-older-version"]) mkdirSync(path.join(parent, name));
    clearScratch(Number(own), { parent });
    expect([own, going, gone, "left-by-an-older-version"].filter((name) => existsSync(path.join(parent, name)))).toEqual([going]);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
