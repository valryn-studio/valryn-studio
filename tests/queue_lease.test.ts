import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  One server runs the queue per data folder. A second server on the same
  database (a dev server started beside the app) used to make its own worker,
  whose first tick failed the job the first server was still running as "The
  app restarted during this job". It now leaves running and queued jobs alone
  while the holder is there, and takes over once the holder is gone.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { JobQueueWorker } = await import("../src/server/queue/worker");
const { holdQueueLease, readQueueLease, LEASE_KEY, LEASE_STALE_MS } = await import("../src/server/queue/lease");
const { createProject } = await import("./helpers/project");

let worker: any;
let P: string;
/** Another server's process: this test's parent, which is certainly running. */
const otherServer = process.ppid;

function leaseFor(pid: number, heartbeat_ms: number) {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(
    LEASE_KEY,
    JSON.stringify({ pid, heartbeat_ms, started_at: new Date(heartbeat_ms).toISOString() }),
  );
}
function job(id: string) {
  return db.prepare("SELECT status, error FROM jobs WHERE id = ?").get(id) as { status: string; error: string | null };
}

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  P = createProject({ name: "P" }, db).id;
  db.prepare("INSERT INTO backends(id,name,kind,url,is_active) VALUES('local-default','Local','local','http://127.0.0.1:8188',1)").run();
  // An upscale another server is rendering on Local.
  db.prepare(
    `INSERT INTO jobs(id,project_id,type,status,params_json,created_at,started_at,backend_id,remote_id)
    VALUES('up', ?, 'video_upscale', 'running', ?, 'now', 'now', 'local-default', 'prompt-1')`,
  ).run(
    P,
    JSON.stringify({
      source: "scenes/a/shots/b/takes/take-01.mp4",
      target: "2160p",
      routing: { schema_version: 2, provider: "local", connection_id: "local-default" },
    }),
  );
  worker = new JobQueueWorker(false);
});

afterEach(() => {
  worker.stopPolling();
  db.close();
});

it("the lease is taken when free, kept by its holder, and passes on only when the holder is gone or silent", () => {
  const now = 1_000_000;
  expect(holdQueueLease(db, { now, pid: 11, alive: () => true })).toBe(true);
  expect(holdQueueLease(db, { now: now + 1000, pid: 22, alive: () => true })).toBe(false);
  expect(holdQueueLease(db, { now: now + 2000, pid: 11, alive: () => true })).toBe(true);
  expect(readQueueLease(db)).toMatchObject({ pid: 11, heartbeat_ms: now + 2000 });
  // The holder exited.
  expect(holdQueueLease(db, { now: now + 3000, pid: 22, alive: (pid) => pid !== 11 })).toBe(true);
  // The holder is there but has not renewed in LEASE_STALE_MS.
  expect(holdQueueLease(db, { now: now + 3000 + LEASE_STALE_MS, pid: 33, alive: () => true })).toBe(true);
  expect(readQueueLease(db)?.pid).toBe(33);
});

it("a second server leaves the job another server is running alone, and takes over once that server is gone", async () => {
  leaseFor(otherServer, Date.now());
  await worker.tick();
  expect(job("up")).toEqual({ status: "running", error: null });
  expect(readQueueLease(db)?.pid).toBe(otherServer);

  // The other server stopped renewing: this one recovers what it left, and Local is free to queue again.
  leaseFor(otherServer, Date.now() - LEASE_STALE_MS - 1);
  await worker.tick();
  expect(readQueueLease(db)?.pid).toBe(process.pid);
  expect(job("up").status).toBe("failed");
  expect(job("up").error).toContain("Local work is free: queue it again; an upscale picks up after its finished segments.");
  expect(job("up").error).not.toContain("paid work");
});

it("stops acting as the holder once its own lease is old enough for another server to take", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  expect(worker.ownsQueue()).toBe(true);
  // The database stays busy: no renewal is written.
  const transaction = vi.spyOn(db, "transaction").mockImplementation((() => {
    throw new Error("database is locked");
  }) as any);
  clock.mockReturnValue(1_000_000 + LEASE_STALE_MS - 1);
  expect(worker.ownsQueue()).toBe(true);
  clock.mockReturnValue(1_000_000 + LEASE_STALE_MS + 1);
  expect(worker.ownsQueue()).toBe(false);
  transaction.mockRestore();
  clock.mockRestore();
});
