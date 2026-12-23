import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Canceling paid FAL work: a cancel FAL says is settled must not hold the lane,
  one it could not take must be sent again, and a job canceled while its
  request was still being accepted must be canceled once its id is known.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const queue = { cancel: vi.fn(), status: vi.fn(), result: vi.fn(), submit: vi.fn() };
vi.mock("@fal-ai/client", () => ({
  fal: { config: vi.fn(), queue, storage: { upload: vi.fn() }, subscribe: vi.fn() },
  createFalClient: vi.fn(),
}));
vi.mock("../src/server/fal/client", async (original) => ({
  ...(await original<typeof import("../src/server/fal/client")>()),
  resolveFalApiKey: () => "test-key",
  generateImageWithFal: vi.fn(),
  recoverFalJob: vi.fn(),
}));
const { cancelFalJob, generateImageWithFal, recoverFalJob } = await import("../src/server/fal/client");
const { recordFalRequest } = await import("../src/server/queue/fal-request");
const { enqueueAssetImage } = await import("../src/server/queue/intake");
const { JobQueueWorker } = await import("../src/server/queue/worker");
const { createProject } = await import("./helpers/project");

const routing = { schema_version: 2, provider: "fal", connection_id: "fal", model_id: "openai/gpt-image-2.6/sunburst/text-to-image" };
const answer = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
let worker: any;
let P: string;

function insert(id: string, status: string, remote: string | null, created = "2026-01-01") {
  db.prepare(
    "INSERT INTO jobs(id,project_id,backend_id,type,status,remote_id,params_json,created_at) VALUES(?,?,'fal','image_generate',?,?,?,?)",
  ).run(id, P, status, remote, JSON.stringify({ sketch: true, prompt: "x", routing }), created);
  return db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as any;
}
const row = (id: string) => db.prepare("SELECT status, remote_id FROM jobs WHERE id = ?").get(id);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  P = createProject({ name: "P" }, db).id;
  db.prepare("INSERT INTO backends(id,name,kind,url,is_active,last_status) VALUES('fal','Fal','fal','https://fal.ai',1,'connected')").run();
  worker = new JobQueueWorker(false);
});
afterEach(async () => {
  worker.stopPolling();
  await worker.whenIdle();
  db.close();
});

it('takes "already completed" and "not found" as settled, and passes every other answer on', async () => {
  for (const status of [400, 404]) {
    queue.cancel.mockRejectedValueOnce(answer(status));
    await expect(cancelFalJob("model", "req", "key")).resolves.toBeUndefined();
  }
  for (const status of [401, 429, 503]) {
    queue.cancel.mockRejectedValueOnce(answer(status));
    await expect(cancelFalJob("model", "req", "key")).rejects.toMatchObject({ status });
  }
});

it("goes on to the next job after a cancel FAL says is already completed", async () => {
  insert("old", "canceled", "req-old");
  queue.cancel.mockRejectedValue(answer(400));
  vi.mocked(generateImageWithFal).mockRejectedValue(new Error("reached"));
  insert("next", "queued", null, "2026-01-02");
  for (let tick = 0; tick < 4; tick++) await worker.tick();
  await worker.whenIdle();
  expect(row("old")).toEqual({ status: "canceled", remote_id: null });
  expect(generateImageWithFal).toHaveBeenCalled();
});

it("cancels a request accepted after its job was canceled, and keeps its id when that cancel fails", async () => {
  const gone = insert("gone", "canceled", null);
  recordFalRequest(worker, db, gone, "req-late", "key");
  expect(queue.cancel).toHaveBeenCalledWith(routing.model_id, { requestId: "req-late" });
  await vi.waitFor(() => expect(row("gone")).toEqual({ status: "canceled", remote_id: null }));

  queue.cancel.mockRejectedValue(answer(503));
  const owed = insert("owed", "canceled", null);
  recordFalRequest(worker, db, owed, "req-owed", "key");
  await new Promise((resolve) => setTimeout(resolve, 10));
  // Recovery sends it again from the recorded id.
  expect(row("owed")).toEqual({ status: "canceled", remote_id: "req-owed" });
});

it("only records the request of a job that is still wanted", () => {
  const live = insert("live", "running", null);
  recordFalRequest(worker, db, live, "req-live", "key");
  expect(row("live")).toEqual({ status: "running", remote_id: "req-live" });
  expect(queue.cancel).not.toHaveBeenCalled();
});

it("asks after every interrupted request, not only the first still rendering", async () => {
  insert("a", "running", "req-a", "2026-01-01");
  insert("b", "running", "req-b", "2026-01-02");
  vi.mocked(recoverFalJob).mockResolvedValue({ status: "IN_PROGRESS" } as any);
  await worker.reconcileInFlight(db);
  expect(
    vi
      .mocked(recoverFalJob)
      .mock.calls.flat()
      .filter((value) => typeof value === "string" && value.startsWith("req-")),
  ).toEqual(["req-a", "req-b"]);
  expect([row("a"), row("b")]).toEqual([
    { status: "running", remote_id: "req-a" },
    { status: "running", remote_id: "req-b" },
  ]);
});

it("sends a 2K still at 2K, the size it was priced and queued at", async () => {
  vi.mocked(generateImageWithFal).mockRejectedValue(new Error("stop after capturing dispatch"));
  for (const imageQuality of ["1080p", "2K"] as const) {
    enqueueAssetImage({ projectId: P, prompt: "x", aspectRatio: "16:9", imageQuality, provider: "fal", db } as any);
    const job = db.prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY rowid DESC").get();
    await worker.processFalJob(job, db, "fal", "key");
    expect(vi.mocked(generateImageWithFal).mock.calls.at(-1)![0]).toMatchObject({ resolution: imageQuality });
  }
});

it("waits for a cancel still being sent before it counts as idle", async () => {
  let settle!: () => void;
  queue.cancel.mockReturnValue(
    new Promise<void>((resolve) => {
      settle = resolve;
    }),
  );
  recordFalRequest(worker, db, insert("late", "canceled", null), "req-x", "key");
  let idle = false;
  const waiting = worker.whenIdle().then(() => {
    idle = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(idle).toBe(false);
  settle();
  await waiting;
  expect(row("late")).toEqual({ status: "canceled", remote_id: null });
});
