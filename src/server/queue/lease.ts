import type Database from "better-sqlite3";

/*
  One server runs the queue per data folder.

  The worker treats a `running` job it is not running as work an earlier
  process left behind: it collects it from its provider or fails it. That is
  only true when no other process is running it. A second server on the same
  `data/` (a dev server started beside the app, to check a page) made its own
  worker, and its first tick failed the upscale the first server was still
  rendering as "The app restarted during this job", then dispatched the next
  job beside it.

  So the worker holds a lease in SQLite, renewed while it runs. A process that
  does not hold it neither recovers nor dispatches; jobs it queues wait in
  SQLite for the holder. The lease passes on when its holder has exited, or
  has not renewed it for LEASE_STALE_MS, which only a hung process misses.
*/

export const LEASE_KEY = "queue_worker_lease";
/** How often the holder writes its heartbeat. */
export const LEASE_RENEW_MS = 5_000;
/** A lease not renewed for this long passes on even when its process is still there. */
export const LEASE_STALE_MS = 120_000;

export interface QueueLease {
  pid: number;
  heartbeat_ms: number;
  started_at: string;
}

/** Whether a process is still there. EPERM means it is, owned by someone else. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A lease row under `key`, or null when none is recorded or it does not read. */
export function readLease(db: Database.Database, key: string): QueueLease | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  if (!row) return null;
  try {
    const lease = JSON.parse(row.value) as QueueLease;
    return Number.isInteger(lease.pid) && Number.isFinite(lease.heartbeat_ms) ? lease : null;
  } catch {
    return null;
  }
}

export function readQueueLease(db: Database.Database): QueueLease | null {
  return readLease(db, LEASE_KEY);
}

export interface LeaseOptions {
  now?: number;
  pid?: number;
  alive?: (pid: number) => boolean;
}

/**
 * Take or renew the lease under `key` for this process. False while another
 * process that is still there holds a lease it renewed within LEASE_STALE_MS.
 */
export function holdLease(db: Database.Database, key: string, options: LeaseOptions = {}): boolean {
  const now = options.now ?? Date.now();
  const pid = options.pid ?? process.pid;
  const alive = options.alive ?? processAlive;
  // IMMEDIATE: two servers starting together cannot both read "free" and both take it.
  return db
    .transaction(() => {
      const current = readLease(db, key);
      if (current && current.pid !== pid && now - current.heartbeat_ms < LEASE_STALE_MS && alive(current.pid)) return false;
      const started_at = current?.pid === pid ? current.started_at : new Date(now).toISOString();
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
        key,
        JSON.stringify({ pid, heartbeat_ms: now, started_at } satisfies QueueLease),
      );
      return true;
    })
    .immediate();
}

/** Give up the lease under `key` if this process holds it. */
export function releaseLease(db: Database.Database, key: string, pid = process.pid): void {
  if (readLease(db, key)?.pid === pid) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
}

/** The queue's lease: see the top of this file. */
export function holdQueueLease(db: Database.Database, options: LeaseOptions = {}): boolean {
  return holdLease(db, LEASE_KEY, options);
}

/** Who runs the queue, as get_studio_status reports it. */
export function queueOwner(db: Database.Database, now = Date.now()) {
  const lease = readQueueLease(db);
  const current = !!lease && now - lease.heartbeat_ms < LEASE_STALE_MS && processAlive(lease.pid);
  const thisServer = current && lease!.pid === process.pid;
  return {
    pid: current ? lease!.pid : null,
    this_server: thisServer,
    renewed_at: current ? new Date(lease!.heartbeat_ms).toISOString() : null,
    note:
      current && !thisServer
        ? `Another Valryn server (process ${lease!.pid}) runs the queue for this data folder. Jobs queued through this server wait for it; it collects and runs them.`
        : null,
  };
}
