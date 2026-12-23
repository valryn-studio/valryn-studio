import fs from "fs";
import os from "os";
import path from "path";

/*
  Where a test run writes: its database, media, caches and project folders,
  each in a folder named by the run's process. A run clears its own and those
  whose process is gone, never those of a run still going.
*/
const ROOT = path.resolve(import.meta.dirname, "..");
const PARENTS = {
  db: path.join(ROOT, ".test-db"),
  media: path.join(ROOT, ".test-media"),
  // The cache too: a cached FAL voice embedding changes what a line costs, so no run may inherit one.
  cache: path.join(ROOT, ".test-cache"),
  feedback: path.join(ROOT, ".test-feedback"),
  // Empty, so a run sees only the shipped workflow plugins, never this installation's own.
  workflows: path.join(ROOT, ".test-workflows"),
  logs: path.join(ROOT, ".test-logs"),
  projects: path.join(os.tmpdir(), "valryn-test-projects"),
};

export function runScratch(pid: number): typeof PARENTS {
  return Object.fromEntries(Object.entries(PARENTS).map(([name, dir]) => [name, path.join(dir, String(pid))])) as typeof PARENTS;
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove this run's folders and whatever finished or crashed runs left. */
export function clearScratch(pid: number, parents: Record<string, string> = PARENTS): void {
  for (const parent of Object.values(parents)) {
    for (const name of fs.existsSync(parent) ? fs.readdirSync(parent) : []) {
      const owner = /^\d+$/.test(name) ? Number(name) : null;
      if (owner !== null && owner !== pid && running(owner)) continue;
      fs.rmSync(path.join(parent, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
