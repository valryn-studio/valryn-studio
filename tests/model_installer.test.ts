import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrate } from "../src/server/db/migrate";
import { installModelPacks, setModelsFolder } from "../src/server/ops/models";
import { listDownloads, queueDownload } from "../src/server/db/accessors/model-downloads";
import { INSTALLER_LEASE_KEY, startInstaller } from "../src/server/models/installer";
import { readLease } from "../src/server/queue/lease";
import { modelsForPacks } from "../src/server/comfy/manifest";
import type { downloadEntry } from "../src/server/models/download";

/**
 * The installer drains the weight queue one at a time, in one process per
 * data folder. Two ways it used to break a download already running: a second
 * install request reset the running row (which then canceled itself), and a
 * second server on the same data folder reset it at boot and fetched the same
 * weight into the same part file beside it.
 */

let db: Database.Database;
let dir: string;

beforeEach(async () => {
  db = new Database(":memory:");
  migrate(db);
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "valryn-installer-"));
});

afterEach(async () => {
  db.close();
  await fsp.rm(dir, { recursive: true, force: true });
});

const ctx = () => ({ db }) as never;
const status = (id: string) => listDownloads(undefined, db).find((row) => row.id === id)?.status;
const localBackend = () => (db.prepare("SELECT id FROM backends WHERE kind = 'local' AND is_active = 1").get() as { id: string }).id;

/** A download that holds the first weight until released, and finishes every other at once. */
function gatedDownload() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const download: typeof downloadEntry = async () => {
    if (calls++ === 0) {
      started();
      await gate;
    }
    return { skipped: false };
  };
  return { download, release, running };
}

describe("the weight installer", () => {
  it("leaves the running download alone when another pack is asked for", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const [first] = modelsForPacks([]);
    const row = queueDownload({ model_id: first.id, backend_id: localBackend(), pack: first.pack, bytes_total: first.size_bytes }, db);
    const { download, release, running } = gatedDownload();
    const drained = startInstaller(db, { download, watchMs: 5 });
    await running;
    expect(status(row.id)).toBe("running");

    // The second request joins the drain; it used to requeue the running row, which then canceled itself.
    await installModelPacks.run({ packs: ["images"] }, ctx());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(status(row.id)).toBe("running");

    release();
    await drained;
    expect(status(row.id)).toBe("done");
    expect(listDownloads(undefined, db).every((entry) => entry.status === "done")).toBe(true);
  });

  it("neither resets nor runs a download another live server holds the installer for", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const [first] = modelsForPacks([]);
    const row = queueDownload({ model_id: first.id, backend_id: localBackend(), pack: first.pack, bytes_total: first.size_bytes }, db);
    db.prepare("UPDATE model_downloads SET status = 'running' WHERE id = ?").run(row.id);
    // The parent process is alive: it stands for the other server.
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(
      INSTALLER_LEASE_KEY,
      JSON.stringify({ pid: process.ppid, heartbeat_ms: Date.now(), started_at: new Date().toISOString() }),
    );

    let fetched = false;
    await startInstaller(db, {
      download: async () => {
        fetched = true;
        return { skipped: false };
      },
    });
    expect(fetched).toBe(false);
    expect(status(row.id)).toBe("running");
  });

  it("resumes a download a stopped process left running, then gives up the lease", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    const [first] = modelsForPacks([]);
    const row = queueDownload({ model_id: first.id, backend_id: localBackend(), pack: first.pack, bytes_total: first.size_bytes }, db);
    db.prepare("UPDATE model_downloads SET status = 'running' WHERE id = ?").run(row.id);

    await startInstaller(db, { download: async () => ({ skipped: false }) });
    expect(status(row.id)).toBe("done");
    expect(readLease(db, INSTALLER_LEASE_KEY)).toBeNull();
  });

  it("still installs what is queued after a start that found nothing to do", async () => {
    await setModelsFolder.run({ path: dir }, ctx());
    await startInstaller(db);

    const [first] = modelsForPacks([]);
    const row = queueDownload({ model_id: first.id, backend_id: localBackend(), pack: first.pack, bytes_total: first.size_bytes }, db);
    await startInstaller(db, { download: async () => ({ skipped: false }) });
    expect(status(row.id)).toBe("done");
  });

  it("never resets a Modal row, which Modal stages and nothing here runs", async () => {
    db.prepare("INSERT INTO backends (id, name, kind, url, is_active) VALUES ('m', 'Modal', 'modal', 'https://x--y.modal.run', 0)").run();
    const row = queueDownload({ model_id: "h3-ref2va", backend_id: "m", pack: "video", bytes_total: 1 }, db);
    db.prepare("UPDATE model_downloads SET status = 'running' WHERE id = ?").run(row.id);

    await startInstaller(db, { download: async () => ({ skipped: false }) });
    expect(status(row.id)).toBe("running");
  });
});
