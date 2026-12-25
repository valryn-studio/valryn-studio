import { AsyncLocalStorage } from "node:async_hooks";

const reads = new AsyncLocalStorage<Map<unknown, unknown>>();

/**
 * Run `work` with the project folder read once: every scan, cut and model it
 * asks for is the first one read. For a pass that checks many files and
 * changes nothing until the end, such as a bulk delete. A write through the
 * editor inside `work` starts the reading afresh (`forgetReads`).
 */
export function readOnce<T>(work: () => Promise<T>): Promise<T> {
  return reads.run(new Map(), work);
}

/** What `read` gives, kept under `key` for the rest of the `readOnce` it runs in; outside one, simply read. */
export function once<T>(key: unknown, read: () => T): T {
  const kept = reads.getStore();
  if (!kept) return read();
  if (!kept.has(key)) kept.set(key, read());
  return kept.get(key) as T;
}

/** The project changed: nothing read before it stands. */
export function forgetReads(): void {
  reads.getStore()?.clear();
}
