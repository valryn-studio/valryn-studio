import type Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { getBackend } from "../db/accessors/backends";
import {
  finishDownload,
  markDownloadRunning,
  nextQueuedDownload,
  recordDownloadProgress,
  requeueInterruptedDownloads,
  type ModelDownload,
} from "../db/accessors/model-downloads";
import { holdLease, LEASE_RENEW_MS, releaseLease } from "../queue/lease";
import { loadManifest, type HostEntry, type ModelEntry } from "../comfy/manifest";
import { hostRoot } from "./host";
import { WeightIntegrityError, downloadEntry } from "./download";

/*
  The weight installer: one download at a time, oldest first.

  Serial for the same reason the render queue is — two transfers of 19.5 GB
  files share one disk and one link and finish later than they would one after
  the other — but on its own loop, so a 37 GB install never makes a render wait.

  Nothing here starts on its own. `startInstaller` runs only after something has
  been queued, which only an explicit request does.

  One process drains the queue per data folder, under a lease in SQLite like
  the render queue's (`queue/lease.ts`). Without it a second server on the same
  `data/` reset the first one's running row at boot and fetched the same weight
  into the same part file beside it; and a second install request in the same
  process reset the running row too, which canceled it. Only the holder resets
  rows left `running`, and only when it takes the lease, when nothing of its own
  can be running.
*/

/** How often progress reaches SQLite and a running install rereads its row. */
const PROGRESS_INTERVAL_MS = 750;

export const INSTALLER_LEASE_KEY = "model_installer_lease";

let running: Promise<void> | null = null;

export interface InstallerHooks {
  /** Swapped in tests; the real one streams from Hugging Face. */
  download?: typeof downloadEntry;
  /** How often a running install rereads its row; shortened in tests. */
  watchMs?: number;
}

/** The entry a row installs: a connection's weight, or with no connection on the row a host pack's entry. */
function entryFor(row: ModelDownload): ModelEntry | HostEntry | null {
  const manifest = loadManifest();
  return (row.backend_id === null ? manifest.host_models : manifest.models).find((model) => model.id === row.model_id) ?? null;
}

/**
 * Run one queued install to completion.
 *
 * Exported so a test can drive a single step without the loop, and so the loop
 * below stays small enough to read.
 */
export async function runOneDownload(row: ModelDownload, db: Database.Database, hooks: InstallerHooks = {}): Promise<void> {
  const fetchEntry = hooks.download ?? downloadEntry;
  const entry = entryFor(row);
  if (!entry) {
    // The manifest no longer lists it. Not a transfer failure, and retrying
    // cannot help, so it fails with the reason rather than being requeued.
    finishDownload(row.id, { status: "failed", error: `config/models.json no longer lists "${row.model_id}".` }, db);
    return;
  }

  // A host entry installs under Valryn's own folder and needs no connection.
  const backend = row.backend_id === null ? null : getBackend(row.backend_id, db);
  const modelsDir = row.backend_id === null ? hostRoot() : (backend?.models_dir ?? null);
  if (!modelsDir) {
    finishDownload(
      row.id,
      {
        status: "failed",
        error: backend
          ? `${backend.name} has no models folder set, so there is nowhere to install ${entry.id}.`
          : "The connection this install was queued for no longer exists.",
      },
      db,
    );
    return;
  }

  markDownloadRunning(row.id, db);

  /*
    Cancellation is a row, not a signal held in memory: the request that cancels
    may arrive on a different HTTP handler, and after a restart the row is all
    there is. The running transfer therefore rereads its own status on a timer
    and aborts itself. A timer and not the progress callback, because a stalled
    connection reports no progress and Stop would otherwise do nothing.
  */
  const controller = new AbortController();
  let lastTick = 0;
  let lastBytes = row.bytes_done;
  const watchdog = setInterval(() => {
    const status = (db.prepare("SELECT status FROM model_downloads WHERE id = ?").get(row.id) as { status: string } | undefined)?.status;
    if (status !== "running") controller.abort(new Error("Install canceled."));
  }, hooks.watchMs ?? PROGRESS_INTERVAL_MS);
  watchdog.unref?.();

  const onProgress = (bytesDone: number) => {
    lastBytes = bytesDone;
    const now = Date.now();
    if (now - lastTick < PROGRESS_INTERVAL_MS) return;
    lastTick = now;
    recordDownloadProgress(row.id, bytesDone, db);
  };

  try {
    await fetchEntry(entry, modelsDir, { signal: controller.signal, onProgress });
    finishDownload(
      row.id,
      {
        status: "done",
        // A file entry was verified against its recorded sha256 to get here. A
        // folder has no single hash, so this stays null rather than claiming a
        // check that never happened.
        sha256_ok: entry.kind !== "folder" && entry.kind !== "node" && entry.kind !== "pip" ? true : null,
        bytes_done: entry.size_bytes,
      },
      db,
    );
  } catch (error) {
    const current = (db.prepare("SELECT status FROM model_downloads WHERE id = ?").get(row.id) as { status: string } | undefined)?.status;
    if (current === "canceled" || controller.signal.aborted) {
      // Already canceled by the request that aborted it. The part file stays on
      // disk, so asking again later costs the remainder, not the whole weight.
      finishDownload(row.id, { status: "canceled", bytes_done: lastBytes }, db);
      return;
    }
    const failed = error as Error;
    finishDownload(
      row.id,
      {
        status: "failed",
        error: failed.message,
        // An integrity failure is a measured negative: the bytes arrived and
        // did not match. Anything else never got far enough to say.
        sha256_ok:
          failed instanceof WeightIntegrityError && entry.kind !== "folder" && entry.kind !== "node" && entry.kind !== "pip" ? false : null,
        bytes_done: lastBytes,
      },
      db,
    );
  } finally {
    clearInterval(watchdog);
  }
}

/**
 * Drain the install queue, one weight at a time, if this process can take the
 * installer lease. Another server draining it picks up rows queued here.
 *
 * Idempotent: a second call while it is already draining joins the first rather
 * than starting a second worker.
 */
export function startInstaller(db?: Database.Database, hooks: InstallerHooks = {}): Promise<void> {
  if (running) return running;
  const database = db || getDb();
  if (!holdLease(database, INSTALLER_LEASE_KEY)) return Promise.resolve();
  running = (async () => {
    // An empty queue ends the drain without waiting on anything: yield first, or `running` is cleared below before it is set and no later install ever starts.
    await null;
    const renew = setInterval(() => {
      try {
        holdLease(database, INSTALLER_LEASE_KEY);
      } catch {
        /* a busy database is a missed renewal; the next one tries again */
      }
    }, LEASE_RENEW_MS);
    renew.unref?.();
    try {
      // Held now, with nothing of this process running: a `running` row is one a stopped process left.
      const resumed = requeueInterruptedDownloads(database);
      if (resumed > 0) console.log(`Resuming ${resumed} interrupted weight download${resumed === 1 ? "" : "s"}.`);
      for (;;) {
        // Checked and released in one transaction, so a row queued meanwhile is never left with nobody to run it.
        const row = database
          .transaction(() => {
            const next = nextQueuedDownload(database);
            if (!next) releaseLease(database, INSTALLER_LEASE_KEY);
            return next;
          })
          .immediate();
        if (!row) return;
        await runOneDownload(row, database, hooks);
      }
    } finally {
      clearInterval(renew);
      running = null;
    }
  })();
  return running;
}
