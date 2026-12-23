import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/*
  The queue worker is pinned to globalThis and survives hot reloads, so in
  development it keeps running the server code it was created with (see
  getQueueWorker). Intake reloads; the worker does not. A job can then be
  accepted by new code and refused by old code. This reports that state so an
  agent or the user can restart the server instead of debugging a ghost.

  Only the files the worker loads count: an edit to an op or a route
  hot-reloads fine and needs no restart.
*/

export interface WorkerFreshness {
  running: boolean;
  started_at: string | null;
  /** Newest change to a file the worker loads, in development only. */
  code_changed_at: string | null;
  stale: boolean;
  note: string | null;
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;

/** A module specifier as a file in the install: relative, or `@/` from the root. Packages are not followed. */
function resolveImport(specifier: string, fromFile: string, root: string): string | null {
  const base = specifier.startsWith(".")
    ? path.resolve(path.dirname(fromFile), specifier)
    : specifier.startsWith("@/")
      ? path.join(root, specifier.slice(2))
      : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every install file the entry module loads, itself included. */
export function workerSourceFiles(entry: string, root: string): string[] {
  const seen = new Set<string>();
  const pending = [entry];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.tsx?$/.test(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const match of text.matchAll(IMPORT)) {
      const resolved = resolveImport(match[1], file, root);
      if (resolved && !seen.has(resolved)) pending.push(resolved);
    }
  }
  return [...seen];
}

export function workerFreshness(
  workerCreatedMs: number | null,
  options: { development?: boolean; root?: string; entry?: string } = {},
): WorkerFreshness {
  if (workerCreatedMs === null) {
    return {
      running: false,
      started_at: null,
      code_changed_at: null,
      stale: false,
      note: "Not started yet, which is normal after a restart: the queue worker starts with the first queued job and will run the current code.",
    };
  }
  const development = options.development ?? process.env.NODE_ENV !== "production";
  const started_at = new Date(workerCreatedMs).toISOString();
  if (!development) return { running: true, started_at, code_changed_at: null, stale: false, note: null };
  const root = options.root ?? process.cwd();
  const entry = options.entry ?? path.join(root, "src", "server", "queue", "worker.ts");
  let changed = 0;
  for (const file of workerSourceFiles(entry, root)) {
    try {
      changed = Math.max(changed, statSync(file).mtimeMs);
    } catch {
      /* removed while walking */
    }
  }
  const stale = changed > workerCreatedMs;
  return {
    running: true,
    started_at,
    code_changed_at: changed ? new Date(changed).toISOString() : null,
    stale,
    note: stale
      ? "Code the queue worker runs changed after it started; it still runs the old code. Restart Valryn before queueing work: run start.bat again, which stops the running server and starts a fresh one. Closing the browser does not stop it."
      : null,
  };
}
