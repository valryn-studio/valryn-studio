import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { JobQueueWorker } = await import("../src/server/queue/worker");
const { createProject } = await import("./helpers/project");
let worker: any;
let job: any;

beforeEach(() => {
  vi.useFakeTimers();
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  const project = createProject({ name: "P" }, db).id;
  db.prepare(
    "INSERT INTO backends(id,name,kind,url,is_active) VALUES('m','Modal','modal','https://w--valryn-studio-proxy.modal.run',1)",
  ).run();
  db.prepare(
    "INSERT INTO jobs(id,project_id,type,status,params_json,created_at,backend_id) VALUES('j',?,'video_generate','running','{}','now','m')",
  ).run(project);
  job = db.prepare("SELECT * FROM jobs WHERE id='j'").get();
  worker = new JobQueueWorker(false);
  worker.modalPollMs = 1000;
});
afterEach(() => {
  vi.useRealTimers();
  worker.stopPolling();
  vi.restoreAllMocks();
  db.close();
});

const submit = async (status: () => Promise<unknown>) => {
  vi.spyOn(worker, "getModalJobClient").mockReturnValue({
    submit: vi.fn(async () => {
      throw new Error("Submit timed out.");
    }),
    status: vi.fn(status),
  });
  const run = worker.runDurableModalJob(job, {}, { url: "https://w--valryn-studio-proxy.modal.run" }, db).then(
    (value: unknown) => ({ value }),
    (error: Error) => ({ error: error.message }),
  );
  await vi.advanceTimersByTimeAsync(5 * 60_000 + 2000);
  return run;
};

/* The render may be running and billing on Modal, so a job is never failed on silence: that would invite a second purchase. */
it("leaves a job running for recovery when Modal never says whether it took the submit", async () => {
  const paused = vi.spyOn(worker, "setBackendAvailability");
  expect(
    await submit(async () => {
      throw new Error("Control plane unreachable.");
    }),
  ).toEqual({ value: null });
  expect(db.prepare("SELECT status, remote_id FROM jobs WHERE id='j'").get()).toEqual({ status: "running", remote_id: null });
  expect(paused).toHaveBeenCalledWith(false, undefined, undefined, expect.stringContaining("Control plane unreachable."), "modal");
});

it("still fails a job whose claim Modal answers for but never started", async () => {
  expect(await submit(async () => ({ status: "pending" }))).toEqual({ error: "Submit timed out." });
});
