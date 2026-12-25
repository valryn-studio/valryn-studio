import { it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { FAL_ENDPOINTS, H3_MODEL, QWEN_STILLS_MODEL } from "../src/providers/fixtures";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { JobQueueWorker, getQueueWorker, VIDEO_WAIT_MS } = await import("../src/server/queue/worker");
const { createProject, projectRoot } = await import("./helpers/project");
const { createScene } = await import("../src/server/project/scenes");
const { createShot } = await import("../src/server/project/shots");
const { listProjectVideos } = await import("../src/server/project/media-library");
const { MEDIA_ROOT } = await import("../src/server/media/paths");
const { ComfyTimeoutError } = await import("../src/server/comfy/client");
let worker: any;
let P: string;
/** A provider output staged in the app media directory, as the worker leaves it before landing. */
function staged(name: string): string {
  fs.mkdirSync(path.join(MEDIA_ROOT, P), { recursive: true });
  fs.writeFileSync(path.join(MEDIA_ROOT, P, name), `bytes-${name}`);
  return `/data/assets/${P}/${name}`;
}
function deferred() {
  let resolve!: (value?: any) => void;
  const promise = new Promise<any>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function insert(status = "queued", type = "image_generate", id = "j") {
  db.prepare(
    `INSERT INTO jobs(id,project_id,type,status,params_json,created_at,backend_id,remote_id)
    VALUES(?,?,?,?,?, 'now','original',?)`,
  ).run(
    id,
    P,
    type,
    status,
    JSON.stringify({
      sketch: true,
      routing: { schema_version: 2, provider: "local", connection_id: "original", model_id: QWEN_STILLS_MODEL },
    }),
    status === "running" ? `remote-${id}` : null,
  );
  return db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as any;
}
function status(id = "j") {
  return (db.prepare("SELECT status FROM jobs WHERE id=?").get(id) as any)?.status;
}
beforeEach(() => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  P = createProject({ name: "P" }, db).id;
  db.prepare("INSERT INTO backends(id,name,kind,url,is_active) VALUES('original','Original','local','http://127.0.0.1:8188',1)").run();
  worker = new JobQueueWorker(false);
});
afterEach(() => {
  vi.useRealTimers();
  worker.stopPolling();
  vi.restoreAllMocks();
  db.close();
});

it("admits only one tick while the real worker awaits backend wake", async () => {
  insert();
  const wake = deferred();
  const entered = deferred();
  vi.spyOn(worker, "getClient").mockReturnValue({
    getSystemStats: () => {
      entered.resolve();
      return wake.promise;
    },
  });
  const dispatch = vi.spyOn(worker, "processJob").mockResolvedValue(undefined);
  const first = worker.tick();
  await entered.promise;
  await Promise.all(Array.from({ length: 10 }, () => worker.tick()));
  wake.resolve();
  await first;
  expect(dispatch).toHaveBeenCalledOnce();
});
it("dispatches Modal work through the durable Function path after wake", async () => {
  insert("queued", "video_generate");
  db.prepare("INSERT INTO backends(id,name,kind,url,is_active) VALUES('modal-1','Modal','modal','https://modal.run',0)").run();
  db.prepare(`UPDATE jobs SET params_json = ?, backend_id = 'modal-1' WHERE id = 'j'`).run(
    JSON.stringify({
      routing: { schema_version: 2, provider: "modal", connection_id: "modal-1", model_id: "MiniMax-H3" },
      mode: "Ref2VA",
      promptGraph: {},
    }),
  );
  db.prepare("UPDATE jobs SET type = 'video_generate' WHERE id = 'j'").run();

  const client = {
    getSystemStats: vi.fn(async () => ({})),
    getObjectInfo: vi.fn(async () => ({})),
  };
  vi.spyOn(worker, "getClient").mockReturnValue(client as any);
  const durable = vi.spyOn(worker as any, "runDurableModalJob").mockResolvedValue(null);

  await worker.tick();

  expect(client.getSystemStats).not.toHaveBeenCalled();
  expect(durable).toHaveBeenCalledOnce();
  expect(status()).toBe("running");
});

it("cancels a local ComfyUI prompt when the 30-minute ceiling expires", async () => {
  vi.useFakeTimers();
  const job = insert("running");
  const cancelPrompt = vi.fn(async () => {});
  const never = new Promise(() => {});
  const client = {
    openProgressSocket: () => {
      throw new Error("no socket");
    },
    getHistory: () => never,
    cancelPrompt,
  };

  const completion = (worker as any).awaitCompletion(job, client, "remote-j", "client-j", db, "original");
  const rejection = expect(completion).rejects.toThrow(/30m.*canceled/);
  await vi.advanceTimersByTimeAsync(30 * 60 * 1000);

  await rejection;
  expect(cancelPrompt).toHaveBeenCalledWith("remote-j");
});
it("stops watching a ComfyUI prompt that ended in success with nothing saved", async () => {
  const client = {
    openProgressSocket: () => {
      throw new Error("no socket");
    },
    getHistory: async () => ({ "remote-j": { status: { status_str: "success", completed: true }, outputs: {} } }),
    hasQueuedPrompt: async () => false,
    cancelPrompt: async () => {},
  };
  await expect((worker as any).awaitCompletion(insert("running"), client, "remote-j", "client-j", db)).rejects.toThrow(
    /without saving a file/,
  );
});
it("fails a local job once ComfyUI stays unreachable for a minute, but rides out a shorter drop", async () => {
  vi.useFakeTimers();
  let up = true;
  const client = {
    openProgressSocket: () => {
      throw new Error("no socket");
    },
    getHistory: async () => {
      if (!up) throw new Error("connect ECONNREFUSED 127.0.0.1:8188");
      return {};
    },
    hasQueuedPrompt: async () => true,
    cancelPrompt: async () => {},
  };
  const completion = (worker as any).awaitCompletion(insert("running"), client, "remote-j", "client-j", db);
  let outcome: unknown = "pending";
  completion.then(
    () => {
      outcome = "resolved";
    },
    (error: Error) => {
      outcome = error;
    },
  );

  // A 40 s drop that ComfyUI comes back from leaves the job running.
  up = false;
  await vi.advanceTimersByTimeAsync(40_000);
  up = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(outcome).toBe("pending");

  // A drop that outlasts a minute fails it instead of holding the queue.
  up = false;
  await vi.advanceTimersByTimeAsync(70_000);
  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toMatch(/ComfyUI could not be reached for 60s/);
});

it("waits for a local ComfyUI that is too busy to answer, and collects what it finishes", async () => {
  vi.useFakeTimers();
  let busy = true;
  const outputs = { "70": { images: [{ filename: "clip.mp4" }] } };
  const client = {
    openProgressSocket: () => {
      throw new Error("no socket");
    },
    getHistory: async () => {
      if (busy) throw new ComfyTimeoutError("ComfyUI request to /history/remote-j timed out");
      return { "remote-j": { status: { status_str: "success", completed: true }, outputs } };
    },
    hasQueuedPrompt: async () => true,
    cancelPrompt: async () => {},
  };
  const completion = (worker as any).awaitCompletion(insert("running"), client, "remote-j", "client-j", db);
  let outcome: unknown = "pending";
  completion.then(
    (value: unknown) => {
      outcome = value;
    },
    (error: Error) => {
      outcome = error;
    },
  );

  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(outcome).toBe("pending");
  expect(worker.getBackendState()).toMatchObject({ available: false, reason: expect.stringMatching(/busy/) });

  busy = false;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(outcome).toEqual(outputs);
  expect(worker.getBackendState().available).toBe(true);
});

it("keeps the same global worker across module reload during a pending tick", async () => {
  const previous = globalThis.__valrynQueueWorker;
  globalThis.__valrynQueueWorker = worker;
  const gate = deferred();
  vi.spyOn(worker, "tickInner").mockReturnValue(gate.promise);
  const pending = worker.tick();
  try {
    vi.resetModules();
    const reloaded = (await import("../src/server/queue/worker")).getQueueWorker();
    expect(reloaded).toBe(worker);
    expect(getQueueWorker()).toBe(worker);
    await reloaded.tick();
    expect(worker.tickInner).toHaveBeenCalledOnce();
  } finally {
    gate.resolve();
    await pending;
    globalThis.__valrynQueueWorker = previous;
  }
});
it("recovers a running-only queue on its recorded backend after a switch", async () => {
  insert("running");
  db.prepare("UPDATE backends SET is_active=0").run();
  db.prepare("INSERT INTO backends(id,name,kind,url,is_active) VALUES('new','New','fal','https://fal.ai',1)").run();
  const client = { getHistory: vi.fn(async () => ({})), hasQueuedPrompt: vi.fn(async () => true) };
  const getClient = vi.spyOn(worker, "getClient").mockReturnValue(client);
  const dispatch = vi.spyOn(worker, "processJob");
  await worker.tick();
  expect(getClient.mock.calls[0][0]).toMatchObject({ id: "original" });
  expect(client.hasQueuedPrompt).toHaveBeenCalledWith("remote-j");
  expect(status()).toBe("running");
  expect(dispatch).not.toHaveBeenCalled();
});
it("holds new work behind a recovered remote prompt", async () => {
  insert("running");
  insert("queued", "image_generate", "new");
  vi.spyOn(worker, "getClient").mockReturnValue({ getHistory: async () => ({}), hasQueuedPrompt: async () => true });
  const dispatch = vi.spyOn(worker, "processJob");
  await worker.tick();
  expect(status("new")).toBe("queued");
  expect(dispatch).not.toHaveBeenCalled();
});
it("pauses recovery on an outage rather than requeueing paid work", async () => {
  insert("running");
  vi.spyOn(worker, "getClient").mockReturnValue({
    getHistory: async () => {
      throw Error("offline");
    },
  });
  await worker.tick();
  expect(status()).toBe("running");
});
it("requeues only after history and the original queue confirm absence", async () => {
  insert("running");
  const history = vi.fn(async () => ({}));
  vi.spyOn(worker, "getClient").mockReturnValue({ getHistory: history, hasQueuedPrompt: async () => false });
  await worker.tick();
  expect(history).toHaveBeenCalledTimes(2);
  expect(status()).toBe("queued");
});
it("does not replay non-resumable FAL work after restart", async () => {
  insert("running");
  db.prepare("UPDATE backends SET kind='fal'").run();
  db.prepare("UPDATE jobs SET remote_id = NULL WHERE id = 'j'").run();
  const dispatch = vi.spyOn(worker, "processFalJob");
  await worker.tick();
  expect(status()).toBe("failed");
  expect(dispatch).not.toHaveBeenCalled();
});
it("does not dispatch a job canceled during wake", async () => {
  insert();
  const wake = deferred(),
    entered = deferred();
  vi.spyOn(worker, "getClient").mockReturnValue({
    getSystemStats: () => {
      entered.resolve();
      return wake.promise;
    },
  });
  const dispatch = vi.spyOn(worker, "processJob").mockResolvedValue(undefined);
  const pending = worker.tick();
  await entered.promise;
  await worker.cancelJob("j");
  wake.resolve();
  await pending;
  expect(status()).toBe("canceled");
  expect(dispatch).not.toHaveBeenCalled();
});
it("cancels on the recorded backend and rejects late completion and failure", async () => {
  const job = insert("running");
  db.prepare("UPDATE backends SET is_active=0").run();
  const cancelPrompt = vi.fn(async () => {});
  const client = vi.spyOn(worker, "getClient").mockReturnValue({ cancelPrompt });
  await worker.cancelJob("j");
  expect(client.mock.calls[0][0]).toMatchObject({ id: "original" });
  expect(cancelPrompt).toHaveBeenCalledWith("remote-j");
  expect(() => worker.finishJob(db, job, "done")).toThrow(/canceled/);
  worker.failJob(db, job, "late failure");
  expect(status()).toBe("canceled");
});
it("refuses output persistence after cancellation", async () => {
  const job = insert("running");
  vi.spyOn(worker, "getClient").mockReturnValue({ cancelPrompt: async () => {} });
  await worker.cancelJob("j");
  await expect(worker.insertGeneration(db, job, {}, staged("output.mp4"), null, false)).rejects.toThrow(/canceled/);
  // Nothing landed in the project folder.
  expect(fs.readdirSync(path.join(projectRoot(P, db), "unassigned", "videos"))).toEqual([]);
  expect((db.prepare("SELECT output_path FROM jobs WHERE id='j'").get() as any).output_path).toBeNull();
});
it("names a shot take for its shot and an unassigned clip by its step", async () => {
  createScene(P, "A", undefined, null, db);
  const second = createScene(P, "B", undefined, null, db);
  createShot({ project_id: P, scene_id: second.id, description: "x" }, db);
  const y = createShot({ project_id: P, scene_id: second.id, description: "y" }, db);
  // A real job id: the sidecar records which job made the file.
  const job = insert("running", "image_generate", crypto.randomUUID());
  await worker.insertGeneration(db, job, { shot_id: y.id }, staged("a.mp4"), null, false);
  await worker.insertGeneration(db, job, {}, staged("b.mp4"), null, false);
  const names = listProjectVideos(P, "all", db)
    .map((video) => ({ name: video.name, shot_id: video.shot_id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  expect(names).toEqual([
    { name: "Render 01", shot_id: null },
    { name: "S02 · Shot 02 · Take 01", shot_id: y.id },
  ]);
});
it("never touches a backend on an idle tick", async () => {
  const client = vi.spyOn(worker, "getClient");
  await worker.tick();
  expect(client).not.toHaveBeenCalled();
});

it("finishes recovered output without ingesting a row already saved before the crash", async () => {
  insert("running");
  // Landed before the crash: the job already says where its output went.
  db.prepare("UPDATE jobs SET output_path = 'unassigned/images/view-01.png' WHERE id = 'j'").run();
  vi.spyOn(worker, "getClient").mockReturnValue({
    getHistory: async () => ({ "remote-j": { outputs: { "1": { images: [{ filename: "saved.png" }] } } } }),
  });
  const ingest = vi.spyOn(worker, "handleJobOutputs");
  await worker.tick();
  expect(status()).toBe("done");
  expect(ingest).not.toHaveBeenCalled();
});

it("holds the serial slot until a canceled remote prompt is confirmed stopped", async () => {
  insert("running");
  insert("queued", "image_generate", "next");
  const queued = vi.fn(async () => true);
  vi.spyOn(worker, "getClient").mockReturnValue({ cancelPrompt: async () => {}, hasQueuedPrompt: queued });
  await worker.cancelJob("j");
  const dispatch = vi.spyOn(worker, "processJob");
  await worker.tick();
  expect(dispatch).not.toHaveBeenCalled();
  expect((db.prepare("SELECT remote_id FROM jobs WHERE id='j'").get() as any).remote_id).toBe("remote-j");
  queued.mockResolvedValue(false);
  await worker.tick();
  expect((db.prepare("SELECT remote_id FROM jobs WHERE id='j'").get() as any).remote_id).toBeNull();
  expect(status()).toBe("canceled");
  expect(status("next")).toBe("queued");
});
it.each(["audio_tts", "video_upscale"])("sends a canceled %s job its pending cancel, then lets the queue move on", async (type) => {
  // Canceled while ComfyUI could not be reached: the row still holds its prompt id.
  insert("running", type);
  insert("queued", "image_generate", "next");
  db.prepare("UPDATE jobs SET status = 'canceled' WHERE id = 'j'").run();
  const cancelPrompt = vi.fn(async () => {});
  vi.spyOn(worker, "getClient").mockReturnValue({ cancelPrompt, hasQueuedPrompt: async () => false, getSystemStats: async () => ({}) });
  const dispatch = vi.spyOn(worker, "processJob").mockResolvedValue(undefined);
  await worker.tick();
  expect(cancelPrompt).toHaveBeenCalledWith("remote-j");
  expect((db.prepare("SELECT remote_id FROM jobs WHERE id='j'").get() as any).remote_id).toBeNull();
  expect(status()).toBe("canceled");
  await worker.tick();
  expect(dispatch).toHaveBeenCalledOnce();
});
it("collects Modal speech that was running when the app stopped, instead of failing paid work", async () => {
  insert("running", "audio_tts");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-job-control.modal.run'").run();
  const modal = {
    status: vi.fn(async () => ({ status: "completed", result: { outputs: { "9": { audio: [] } } } })),
    release: vi.fn(async () => {}),
  };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  const stored = vi.spyOn(worker, "handleJobOutputs").mockResolvedValue(undefined);
  await worker.tick();
  expect(status()).toBe("done");
  expect(stored).toHaveBeenCalledOnce();
  expect(modal.release).toHaveBeenCalledWith("j");
});
it("starts a local utility job again after a restart, once, and fails it at a second one", async () => {
  insert("running", "assemble");
  const cancelPrompt = vi.fn(async () => {});
  vi.spyOn(worker, "getClient").mockReturnValue({ cancelPrompt, hasQueuedPrompt: async () => false, getSystemStats: async () => ({}) });
  // The process stops again while the second run is going: the row stays running.
  const dispatch = vi.spyOn(worker, "processAssembleJob").mockImplementation(async () => {
    db.prepare("UPDATE jobs SET status = 'running', error = NULL WHERE id = 'j'").run();
  });
  await worker.tick();
  expect(db.prepare("SELECT status, remote_id, started_at, progress, finished_at FROM jobs WHERE id='j'").get()).toEqual({
    status: "queued",
    remote_id: null,
    started_at: null,
    progress: 0,
    finished_at: null,
  });
  expect(cancelPrompt).toHaveBeenCalledWith("remote-j");
  await worker.tick();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(status()).toBe("running");
  worker.stopPolling();
  worker = new JobQueueWorker(false);
  await worker.tick();
  expect(status()).toBe("failed");
  expect((db.prepare("SELECT error FROM jobs WHERE id='j'").get() as any).error).toMatch(/stopped twice/);
});
it("never starts an interrupted paid utility job again by itself", async () => {
  insert("running", "video_upscale");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-job-control.modal.run'").run();
  const dispatch = vi.spyOn(worker, "processJob").mockResolvedValue(undefined);
  await worker.tick();
  expect(status()).toBe("failed");
  expect(dispatch).not.toHaveBeenCalled();
});
it("releases Modal output copies only after a recovered job is stored locally", async () => {
  insert("running");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-job-control.modal.run'").run();
  const order: string[] = [];
  const modal = {
    status: vi.fn(async () => ({ status: "completed", result: { outputs: { "70": { videos: [] } } } })),
    release: vi.fn(async () => {
      order.push("release");
    }),
  };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  vi.spyOn(worker, "handleJobOutputs").mockImplementation(async () => {
    order.push("stored");
  });
  await worker.tick();
  expect(status()).toBe("done");
  expect(order).toEqual(["stored", "release"]);
  expect(modal.release).toHaveBeenCalledWith("j");
});
it("keeps Modal output copies when local ingest fails", async () => {
  insert("running");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-job-control.modal.run'").run();
  const modal = {
    status: vi.fn(async () => ({ status: "completed", result: { outputs: {} } })),
    release: vi.fn(async () => {}),
  };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  vi.spyOn(worker, "handleJobOutputs").mockRejectedValue(new Error("disk full"));
  await worker.tick();
  expect(status()).toBe("running");
  expect(modal.release).not.toHaveBeenCalled();
});
it("keeps a finished Modal render running when its output cannot be fetched, and fetches it again on the next tick", async () => {
  insert("queued", "video_generate");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-proxy.modal.run'").run();
  db.prepare(`UPDATE jobs SET params_json = ? WHERE id = 'j'`).run(
    JSON.stringify({
      routing: { schema_version: 2, provider: "modal", connection_id: "original", model_id: "MiniMax-H3" },
      mode: "Ref2VA",
      promptGraph: {},
    }),
  );
  const modal = {
    submit: vi.fn(async () => "call-1"),
    status: vi.fn(async () => ({
      status: "completed",
      result: { outputs: { "70": { videos: [{ filename: "take.mp4", subfolder: "j" }] } } },
    })),
    download: vi.fn(async () => {
      throw new Error("ECONNRESET");
    }),
    cancel: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
  };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  await worker.tick();
  // Paid for and still on the Volume: not failed, not released, its call id kept.
  expect(db.prepare("SELECT status, remote_id FROM jobs WHERE id='j'").get()).toEqual({ status: "running", remote_id: "call-1" });
  expect(modal.release).not.toHaveBeenCalled();
  await worker.tick();
  expect(modal.submit).toHaveBeenCalledOnce();
  expect(modal.download).toHaveBeenCalledTimes(2);
  expect(status()).toBe("running");
});
it("does not fail a stored Modal job when releasing the remote copy fails", async () => {
  insert("running");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-job-control.modal.run'").run();
  const modal = {
    status: vi.fn(async () => ({ status: "completed", result: { outputs: {} } })),
    release: vi.fn(async () => {
      throw new Error("HTTP 503");
    }),
  };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  vi.spyOn(worker, "handleJobOutputs").mockResolvedValue(undefined);
  await worker.tick();
  expect(status()).toBe("done");
});
it("retries a failed Modal release from an idle tick until it succeeds", async () => {
  insert("running");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-job-control.modal.run'").run();
  const release = vi.fn(async () => {
    throw new Error("network");
  });
  const modal = {
    status: vi.fn(async () => ({ status: "completed", result: { outputs: {} } })),
    release,
  };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  vi.spyOn(worker, "handleJobOutputs").mockResolvedValue(undefined);
  await worker.tick();
  expect(status()).toBe("done");
  const owed = () => JSON.parse((db.prepare("SELECT value FROM settings WHERE key='modal_pending_releases'").get() as any)?.value || "[]");
  expect(owed()).toEqual([{ job_id: "j", backend_id: "original" }]);

  // The idle retry is throttled; the next one succeeds and clears the debt.
  release.mockResolvedValue(undefined as never);
  worker.lastReleaseRetryAt = 0;
  await worker.tick();
  expect(release).toHaveBeenLastCalledWith("j");
  expect(owed()).toEqual([]);
});
it("cancels every queued and running job in one project, and leaves other projects alone", async () => {
  insert("queued", "image_generate", "q1");
  insert("queued", "image_generate", "q2");
  insert("running", "image_generate", "r1");
  const other = createProject({ name: "Other" }, db).id;
  db.prepare(
    `INSERT INTO jobs(id,project_id,type,status,params_json,created_at,backend_id) VALUES('o1',?,'image_generate','queued','{}','now','original')`,
  ).run(other);
  const cancelPrompt = vi.fn(async () => {});
  vi.spyOn(worker, "getClient").mockReturnValue({ cancelPrompt });
  const canceled = await worker.cancelAll(P);
  // Queued work goes before the running job, so the slot it frees is not handed to a doomed job.
  expect(canceled).toEqual(["q1", "q2", "r1"]);
  expect(["q1", "q2", "r1"].map(status)).toEqual(["canceled", "canceled", "canceled"]);
  expect(cancelPrompt).toHaveBeenCalledWith("remote-r1");
  expect(status("o1")).toBe("queued");
});
it("keeps a running Modal call when its status cannot be read for five minutes, and collects it once Modal answers", async () => {
  insert("queued", "video_generate");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-proxy.modal.run'").run();
  db.prepare(`UPDATE jobs SET params_json = ? WHERE id = 'j'`).run(
    JSON.stringify({
      routing: { schema_version: 2, provider: "modal", connection_id: "original", model_id: "MiniMax-H3" },
      mode: "Ref2VA",
      promptGraph: {},
    }),
  );
  worker.modalPollMs = 1;
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const modal = {
    submit: vi.fn(async () => "call-1"),
    // Each failed read lands six minutes later: the outage outlasts the five-minute window.
    status: vi.fn(async (): Promise<any> => {
      now += 6 * 60_000;
      throw new Error("getaddrinfo ENOTFOUND");
    }),
    download: vi.fn(async () => {}),
    cancel: vi.fn(async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    }),
    release: vi.fn(async () => {}),
  };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  await worker.tick();
  // Not failed, not canceled into the outage: the paid call stays recorded for recovery.
  expect(db.prepare("SELECT status, remote_id FROM jobs WHERE id='j'").get()).toEqual({ status: "running", remote_id: "call-1" });
  expect(modal.cancel).not.toHaveBeenCalled();
  expect(worker.backendAvailable).toBe(false);
  modal.status.mockReset().mockImplementation(async () => ({ status: "running", call_id: "call-1", attempt: 1 }));
  await worker.tick();
  expect(modal.status).toHaveBeenCalledWith("j");
  expect(modal.submit).toHaveBeenCalledOnce();
  expect(status()).toBe("running");
});
it("collects a Modal call whose submit answer was lost, and fails only a job Modal never heard of", async () => {
  insert("queued", "video_generate");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-proxy.modal.run'").run();
  db.prepare(`UPDATE jobs SET params_json = ? WHERE id = 'j'`).run(
    JSON.stringify({
      routing: { schema_version: 2, provider: "modal", connection_id: "original", model_id: "MiniMax-H3" },
      mode: "Ref2VA",
      promptGraph: {},
    }),
  );
  worker.modalPollMs = 1;
  // The GPU call started, but the connection dropped before its id came back.
  const modal = {
    submit: vi.fn(async () => {
      throw new Error("Modal control plane timed out.");
    }),
    status: vi.fn(async () => ({ status: "running", call_id: "call-1", attempt: 1 })),
    download: vi.fn(),
    cancel: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
  };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  const polled = deferred();
  modal.status
    .mockImplementationOnce(async () => ({ status: "running", call_id: "call-1", attempt: 1 }))
    .mockImplementationOnce(async () => {
      db.prepare("UPDATE jobs SET status='canceled' WHERE id='j'").run();
      polled.resolve();
      return { status: "running", call_id: "call-1", attempt: 1 };
    });
  await worker.tick();
  await polled.promise;
  expect(modal.submit).toHaveBeenCalledOnce();
  // Adopted and watched, then canceled by its own call id, which is then forgotten: never failed while it ran unrecorded.
  expect(db.prepare("SELECT status, remote_id FROM jobs WHERE id='j'").get()).toEqual({ status: "canceled", remote_id: null });
  expect(modal.cancel).toHaveBeenCalledWith("j", "call-1");

  // A submit Modal never recorded (404) fails with the submit's own error.
  insert("queued", "video_generate", "k");
  db.prepare(`UPDATE jobs SET params_json = (SELECT params_json FROM jobs WHERE id = 'j') WHERE id = 'k'`).run();
  modal.cancel.mockClear();
  modal.status.mockReset().mockImplementation(async () => {
    throw Object.assign(new Error("job not found"), { status: 404 });
  });
  await worker.tick(); // Recovery sends j's pending cancel first.
  await worker.tick();
  expect(db.prepare("SELECT status, error FROM jobs WHERE id='k'").get()).toEqual({
    status: "failed",
    error: "Modal control plane timed out.",
  });
});

it("takes the oldest ready job on the checkpoint it last ran, and hands it over with its whole params", async () => {
  insert("queued", "image_generate", "older");
  insert("queued", "image_generate", "newer");
  insert("queued", "image_generate", "broken");
  const params = (checkpoint: string) =>
    JSON.stringify({
      sketch: true,
      checkpoint,
      promptGraph: { "1": { class_type: "KSampler" } },
      routing: { schema_version: 2, provider: "local", connection_id: "original", model_id: QWEN_STILLS_MODEL },
    });
  db.prepare("UPDATE jobs SET params_json = ?, created_at = '2026-01-01' WHERE id = 'older'").run(params("a.safetensors"));
  db.prepare("UPDATE jobs SET params_json = ?, created_at = '2026-01-02' WHERE id = 'newer'").run(params("b.safetensors"));
  // A row whose params do not read never stops the others from being ordered.
  db.prepare("UPDATE jobs SET params_json = '{not json', created_at = '2026-01-03' WHERE id = 'broken'").run();
  vi.spyOn(worker, "getClient").mockReturnValue({ getSystemStats: async () => ({}) });
  const dispatch = vi.spyOn(worker, "processJob").mockResolvedValue(undefined);
  worker.lastCheckpoint = "b.safetensors";
  await worker.tick();
  expect(dispatch.mock.calls[0][0]).toMatchObject({ id: "newer" });
  expect(JSON.parse((dispatch.mock.calls[0][0] as { params_json: string }).params_json).promptGraph).toEqual({
    "1": { class_type: "KSampler" },
  });
  worker.lastCheckpoint = null;
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = 'newer'").run();
  await worker.tick();
  expect(dispatch.mock.calls[1][0]).toMatchObject({ id: "older" });
});

it("runs a still queued after a video first, unless the video has waited VIDEO_WAIT_MS", async () => {
  insert("queued", "video_generate", "take");
  insert("queued", "image_generate", "board");
  const routing = (model: string) =>
    JSON.stringify({ sketch: true, routing: { schema_version: 2, provider: "local", connection_id: "original", model_id: model } });
  const recent = new Date(Date.now() - 60_000).toISOString();
  db.prepare("UPDATE jobs SET params_json = ?, created_at = ? WHERE id = 'take'").run(routing(H3_MODEL), recent);
  db.prepare("UPDATE jobs SET params_json = ?, created_at = ? WHERE id = 'board'").run(
    routing(QWEN_STILLS_MODEL),
    new Date().toISOString(),
  );
  vi.spyOn(worker, "getClient").mockReturnValue({ getSystemStats: async () => ({}) });
  const dispatch = vi.spyOn(worker, "processJob").mockResolvedValue(undefined);
  await worker.tick();
  expect(dispatch.mock.calls[0][0]).toMatchObject({ id: "board" });
  db.prepare("UPDATE jobs SET created_at = ? WHERE id = 'take'").run(new Date(Date.now() - VIDEO_WAIT_MS - 1000).toISOString());
  await worker.tick();
  expect(dispatch.mock.calls[1][0]).toMatchObject({ id: "take" });
});

it("runs lanes beside each other: an export is dispatched while a local render holds its lane, and the lane stays serial", async () => {
  const lanes = JobQueueWorker.withLanes(false) as any;
  const lane = (name: string) => lanes.lanes.find((entry: any) => entry.lane === name);
  insert("queued", "image_generate", "first");
  insert("queued", "image_generate", "second");
  insert("queued", "assemble", "film");
  const wake = deferred();
  const entered = deferred();
  vi.spyOn(lane("local"), "getClient").mockReturnValue({
    getSystemStats: () => {
      entered.resolve();
      return wake.promise;
    },
  });
  const render = vi.spyOn(lane("local"), "processJob").mockResolvedValue(undefined);
  const assemble = vi.spyOn(lane("files"), "processAssembleJob").mockResolvedValue(undefined);
  const pending = lanes.tick();
  await entered.promise;
  // The local lane is still waking its backend; the export has already gone to the files lane.
  expect(assemble).toHaveBeenCalledOnce();
  expect(assemble.mock.calls[0][0]).toMatchObject({ id: "film" });
  await lanes.tick();
  expect(render).not.toHaveBeenCalled();
  wake.resolve();
  await pending;
  await lanes.whenIdle();
  expect(render).toHaveBeenCalledOnce();
  expect(render.mock.calls[0][0]).toMatchObject({ id: "first" });
});

it("starts a motion snapshot while the files lane is busy with other work", async () => {
  const lanes = JobQueueWorker.withLanes(false) as any;
  const lane = (name: string) => lanes.lanes.find((entry: any) => entry.lane === name);
  insert("queued", "assemble", "film");
  insert("queued", "motion_render", "snap");
  const hold = deferred();
  const entered = deferred();
  vi.spyOn(lane("files"), "processAssembleJob").mockImplementation(() => {
    entered.resolve();
    return hold.promise;
  });
  const pending = lanes.tick();
  await entered.promise;
  await lanes.tick();
  // The export still holds the files lane; the snapshot has already left the queue on its own lane.
  expect(status("snap")).not.toBe("queued");
  hold.resolve();
  await pending;
  await lanes.whenIdle();
});

it("leaves another lane's running job alone: only its own lane recovers, starts again or fails it", async () => {
  const lanes = JobQueueWorker.withLanes(false) as any;
  const lane = (name: string) => lanes.lanes.find((entry: any) => entry.lane === name);
  insert("running", "video_upscale");
  // To every other lane this job may be mid-flight in the local lane, so none of them touches it.
  for (const name of ["files", "fal", "modal"]) await lane(name).tick();
  expect(status()).toBe("running");
  await lane("local").tick();
  expect(status()).toBe("queued");
});

it("cancels a job through the lane that runs it, and publishes lane events to the server worker's subscribers", async () => {
  const lanes = JobQueueWorker.withLanes(false) as any;
  const events: any[] = [];
  lanes.subscribe((event: any) => events.push(event));
  insert("queued", "assemble", "film");
  expect(await lanes.cancelJob("film")).toBe(true);
  expect(status("film")).toBe("canceled");
  expect(lanes.lanes.find((entry: any) => entry.lane === "files").cancelRequested.has("film")).toBe(true);
  expect(events).toContainEqual({ jobId: "film", status: "canceled", progress: 0 });
});

function insertFal(id: string, status = "queued") {
  insert(status, "image_generate", id);
  db.prepare("UPDATE jobs SET params_json = ?, backend_id = NULL WHERE id = ?").run(
    JSON.stringify({
      sketch: true,
      routing: { schema_version: 2, provider: "fal", connection_id: "fal-default", model_id: FAL_ENDPOINTS.imageTextToImage },
    }),
    id,
  );
}
function falSlots(lanes: any) {
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('fal_api_key','test-key')").run();
  return lanes.lanes.filter((entry: any) => entry.lane === "fal");
}

it("runs as many FAL jobs at once as the concurrency setting allows, default 2", async () => {
  const { setConcurrency } = await import("../src/server/queue/concurrency");
  const lanes = JobQueueWorker.withLanes(false) as any;
  insertFal("a");
  insertFal("b");
  insertFal("c");
  const gate = deferred();
  const started: string[] = [];
  for (const slot of falSlots(lanes))
    vi.spyOn(slot, "processFalJob").mockImplementation(async (job: any) => {
      started.push(job.id);
      await gate.promise;
    });
  const pending = lanes.tick();
  await vi.waitFor(() => expect(started).toHaveLength(2));
  await lanes.tick();
  expect(started.sort()).toEqual(["a", "b"]);
  gate.resolve();
  await pending;
  await lanes.whenIdle();

  setConcurrency(db, { fal: 1 });
  db.prepare("UPDATE jobs SET status = 'done' WHERE id IN ('a','b')").run();
  insertFal("d");
  const second = deferred();
  started.length = 0;
  for (const slot of falSlots(lanes))
    vi.spyOn(slot, "processFalJob").mockImplementation(async (job: any) => {
      started.push(job.id);
      await second.promise;
    });
  const run = lanes.tick();
  await vi.waitFor(() => expect(started).toHaveLength(1));
  await lanes.tick();
  expect(started).toHaveLength(1);
  second.resolve();
  await run;
  await lanes.whenIdle();
});

it("never recovers a running job a sibling slot holds, and cancels through that slot", async () => {
  const lanes = JobQueueWorker.withLanes(false) as any;
  const [first, second] = falSlots(lanes);
  insertFal("held");
  const gate = deferred();
  const entered = deferred();
  vi.spyOn(first, "processFalJob").mockImplementation(async (job: any) => {
    db.prepare("UPDATE jobs SET status = 'running', remote_id = NULL WHERE id = ?").run(job.id);
    entered.resolve();
    await gate.promise;
  });
  const pending = first.tick();
  await entered.promise;
  // Without the claim this sibling would fail the job as an orphan with no FAL request id.
  await second.tick();
  expect(status("held")).toBe("running");
  expect(lanes.laneFor({ id: "held", type: "image_generate", provider: "fal" })).toBe(first);
  gate.resolve();
  await pending;
  // Released at the end of the tick: a job left running is now an orphan any slot recovers.
  await second.tick();
  expect(status("held")).toBe("failed");
});

it("cancels a queued job without touching the busy slot it routes through: the running job keeps its price and clock", async () => {
  const lanes = JobQueueWorker.withLanes(false) as any;
  const [first] = falSlots(lanes);
  insertFal("running");
  insertFal("waiting");
  const gate = deferred();
  const entered = deferred();
  vi.spyOn(first, "processFalJob").mockImplementation(async (job: any) => {
    db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(job.id);
    first.currentJobFalCost = { usd: 0.04, details: "priced at dispatch" };
    first.currentJobStartedMs = Date.now() - 60_000;
    entered.resolve();
    await gate.promise;
  });
  const pending = first.tick();
  await entered.promise;
  // The queued job routes to the lane's first slot, which is busy with the other one.
  expect(await lanes.cancelJob("waiting")).toBe(true);
  expect(status("waiting")).toBe("canceled");
  expect((db.prepare("SELECT exec_ms FROM jobs WHERE id = 'waiting'").get() as any).exec_ms).toBeNull();
  expect(first.currentJobFalCost).toEqual({ usd: 0.04, details: "priced at dispatch" });
  first.finishJob(db, { ...(db.prepare("SELECT * FROM jobs WHERE id = 'running'").get() as any) }, "done");
  expect((db.prepare("SELECT cost_usd FROM jobs WHERE id = 'running'").get() as any).cost_usd).toBe(0.04);
  gate.resolve();
  await pending;
});

it("recovers running jobs one per slot after a restart, and dispatches nothing new while they hold the slots", async () => {
  const lanes = JobQueueWorker.withLanes(false) as any;
  const slots = falSlots(lanes);
  insertFal("one", "running");
  insertFal("two", "running");
  insertFal("three");
  db.prepare("UPDATE jobs SET remote_id = 'req-' || id WHERE id IN ('one','two')").run();
  // FAL says both are still rendering, so each recovery waits ("hold") on the job it took.
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any) => {
      asked.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify({ status: "IN_PROGRESS" }), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  const dispatched = slots.map((slot: any) => vi.spyOn(slot, "processFalJob").mockResolvedValue(undefined));
  try {
    await lanes.tick();
  } finally {
    vi.unstubAllGlobals();
  }
  // Each slot took one of the two: neither waits behind the other, and no third job joins them.
  expect(asked.some((url) => url.includes("req-one"))).toBe(true);
  expect(asked.some((url) => url.includes("req-two"))).toBe(true);
  for (const spy of dispatched) expect(spy).not.toHaveBeenCalled();
  expect(status("three")).toBe("queued");
});

/** A Local ComfyUI for tick(): reachable, and counting how often it is asked to free its memory. */
function localClient(freeMemory = vi.fn(async () => {}), graceMs = 0) {
  worker.localReleaseGraceMs = graceMs;
  vi.spyOn(worker, "getClient").mockReturnValue({ getSystemStats: async () => ({}), getObjectInfo: async () => ({}), freeMemory });
  vi.spyOn(worker, "processJob").mockImplementation(async (job: any) => {
    db.prepare("UPDATE jobs SET status='done' WHERE id=?").run(job.id);
  });
  return freeMemory;
}

it("frees ComfyUI's memory once Local has no more work, not between jobs", async () => {
  insert("queued", "image_generate", "a");
  insert("queued", "image_generate", "b");
  const freeMemory = localClient();
  await worker.tick();
  worker.lastCheckpoint = "qwen_image.safetensors";
  await worker.tick();
  expect([status("a"), status("b")]).toEqual(["done", "done"]);
  expect(freeMemory).not.toHaveBeenCalled();
  await worker.tick();
  expect(freeMemory).toHaveBeenCalledOnce();
  // Nothing is loaded now, so dispatch no longer groups by it.
  expect(worker.lastCheckpoint).toBeNull();
  // Idle ticks never call it again: someone else may be using that ComfyUI.
  await worker.tick();
  expect(freeMemory).toHaveBeenCalledOnce();
});

it("keeps the models loaded while Local is idle for less than the grace period, so the next batch does not reload them", async () => {
  insert("queued", "image_generate", "first");
  const freeMemory = localClient(undefined, 60_000);
  let now = Date.parse("2026-12-01T10:00:00Z");
  vi.spyOn(Date, "now").mockImplementation(() => now);
  await worker.tick();
  worker.lastCheckpoint = "qwen_image.safetensors";
  expect(status("first")).toBe("done");
  // Idle 59 s: still loaded.
  await worker.tick();
  now += 59_000;
  await worker.tick();
  expect(freeMemory).not.toHaveBeenCalled();
  expect(worker.lastCheckpoint).toBe("qwen_image.safetensors");
  // The next batch arrives inside the window and runs on the loaded model; its idle clock starts again after it.
  insert("queued", "image_generate", "second");
  await worker.tick();
  expect(status("second")).toBe("done");
  await worker.tick();
  now += 59_000;
  await worker.tick();
  expect(freeMemory).not.toHaveBeenCalled();
  // A full minute with no work frees it.
  now += 1_000;
  await worker.tick();
  expect(freeMemory).toHaveBeenCalledOnce();
  expect(worker.lastCheckpoint).toBeNull();
});

it("frees the memory after a Local render recovered from a restart, and after one that failed", async () => {
  insert("running", "image_generate", "recovered");
  const freeMemory = localClient();
  vi.spyOn(worker, "handleJobOutputs").mockResolvedValue(undefined);
  (worker.getClient as any).mockReturnValue({
    getHistory: async () => ({ "remote-recovered": { outputs: { "1": { images: [] } } } }),
    freeMemory,
  });
  await worker.tick();
  expect(status("recovered")).toBe("done");
  await worker.tick();
  expect(freeMemory).toHaveBeenCalledOnce();

  insert("queued", "image_generate", "failing");
  localClient(freeMemory);
  worker.processJob.mockImplementation(async (job: any) => worker.failJob(db, job, "CUDA out of memory"));
  await worker.tick();
  await worker.tick();
  expect(status("failing")).toBe("failed");
  expect(freeMemory).toHaveBeenCalledTimes(2);
});

it("frees nothing after work that ran elsewhere, and an unreachable ComfyUI fails nothing", async () => {
  const freeMemory = localClient();
  // An assembly runs on this machine's own tools, beside whatever ComfyUI is doing.
  insert("queued", "assemble", "cut");
  vi.spyOn(worker, "processAssembleJob").mockImplementation(async (job: any) => {
    db.prepare("UPDATE jobs SET status='done' WHERE id=?").run(job.id);
  });
  await worker.tick();
  await worker.tick();
  expect(status("cut")).toBe("done");
  expect(freeMemory).not.toHaveBeenCalled();

  insert("queued", "image_generate", "local");
  freeMemory.mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
  await worker.tick();
  await worker.tick();
  expect(status("local")).toBe("done");
  expect(freeMemory).toHaveBeenCalledOnce();
});

it("a polling lane takes its next job as soon as one finishes, and never spins on a job that stays queued", async () => {
  const lanes = JobQueueWorker.withLanes(false) as any;
  // Polling without the 1.5 s timer: only an immediate tick can start the second export.
  lanes.pollInterval = setInterval(() => {}, 1e9);
  const files = lanes.lanes.find((entry: any) => entry.lane === "files");
  insert("queued", "assemble", "one");
  insert("queued", "assemble", "two");
  const ran: string[] = [];
  vi.spyOn(files, "processAssembleJob").mockImplementation(async (job: any) => {
    ran.push(job.id);
    db.prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(job.id);
  });
  await files.tick();
  await vi.waitFor(() => expect(ran).toEqual(["one", "two"]));
  await lanes.whenIdle();

  // A job its lane takes but leaves queued (its connection paused) waits for the poll.
  insert("queued", "assemble", "held");
  const tries = vi.spyOn(files, "processAssembleJob").mockImplementation(async () => {});
  tries.mockClear();
  await files.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(tries).toHaveBeenCalledOnce();

  // So does one it leaves running (its output not collected yet): its recovery is not tried again at once.
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = 'held'").run();
  insert("queued", "assemble", "pending");
  const reconcile = vi.spyOn(files, "reconcileInFlight");
  tries.mockImplementation(async (job: any) => {
    db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(job.id);
  });
  tries.mockClear();
  reconcile.mockClear();
  await files.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(tries).toHaveBeenCalledOnce();
  expect(reconcile).toHaveBeenCalledOnce();
  db.prepare("UPDATE jobs SET status = 'done' WHERE id = 'pending'").run();
  clearInterval(lanes.pollInterval);
});

it("reports no Modal outage when a job is canceled while its outputs are being collected", async () => {
  const { recoverModalRun } = await import("../src/server/queue/run-modal");
  const { JobCanceledError } = await import("../src/server/queue/job-context");
  const job = insert("running", "image_generate", "collecting");
  const modal = { status: async () => ({ status: "completed", result: { outputs: { "9": { images: [{ filename: "a.png" }] } } } }) };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal as any);
  vi.spyOn(worker, "handleJobOutputs").mockImplementation(async () => {
    db.prepare("UPDATE jobs SET status = 'canceled' WHERE id = 'collecting'").run();
    throw new JobCanceledError();
  });
  const outage = vi.spyOn(worker, "setBackendAvailability");
  const answer = await recoverModalRun(worker, job, { url: "https://w--valryn-studio-run.modal.run", name: "Modal", kind: "modal" }, db);
  expect(answer).toBe("hold");
  expect(outage).not.toHaveBeenCalled();
});
/** A Modal video job on a durable endpoint, whose control plane answers as `modal`. */
function onModal(status: string, remote: string | null, modal: Record<string, unknown>) {
  insert("queued", "video_generate");
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-proxy.modal.run'").run();
  db.prepare("UPDATE jobs SET status = ?, remote_id = ?, params_json = ? WHERE id = 'j'").run(
    status,
    remote,
    JSON.stringify({
      routing: { schema_version: 2, provider: "modal", connection_id: "original", model_id: "MiniMax-H3" },
      mode: "Ref2VA",
      promptGraph: {},
    }),
  );
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
}
const remoteOf = (id = "j") => (db.prepare("SELECT remote_id FROM jobs WHERE id = ?").get(id) as any).remote_id;
it.each([404, 409])("takes a Modal cancel answered %i as settled, and one that failed as still owed", async (code) => {
  const cancel = vi.fn(async () => {
    throw Object.assign(new Error("no such call"), { status: code });
  });
  onModal("canceled", "call-1", { cancel, release: vi.fn(async () => {}) });
  await worker.tick();
  expect(cancel).toHaveBeenCalledOnce();
  expect(remoteOf()).toBeNull();
  db.prepare("UPDATE jobs SET remote_id = 'call-1'").run();
  cancel.mockImplementation(async () => {
    throw Object.assign(new Error("down"), { status: 503 });
  });
  await worker.tick();
  expect(remoteOf()).toBe("call-1");
});
it("cancels a Modal call accepted after its job was canceled, once, and forgets its id", async () => {
  const modal = {
    submit: vi.fn(async () => {
      db.prepare("UPDATE jobs SET status = 'canceled' WHERE id = 'j'").run();
      return "call-1";
    }),
    status: vi.fn(async () => ({ status: "running" })),
    cancel: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
  };
  onModal("queued", null, modal);
  await worker.tick();
  await worker.whenIdle();
  expect(modal.cancel).toHaveBeenCalledWith("j", "call-1");
  expect(status()).toBe("canceled");
  expect(remoteOf()).toBeNull();
});
it("asks after every interrupted Modal call, not only the first still rendering", async () => {
  const modal = { status: vi.fn(async () => ({ status: "running" })), release: vi.fn(async () => {}), cancel: vi.fn(async () => {}) };
  onModal("running", "call-1", modal);
  db.prepare(
    `INSERT INTO jobs(id,project_id,type,status,params_json,created_at,backend_id,remote_id)
    SELECT 'k', project_id, type, status, params_json, 'now2', backend_id, 'call-2' FROM jobs WHERE id = 'j'`,
  ).run();
  await worker.reconcileInFlight(db);
  expect(modal.status.mock.calls.map((call: any[]) => call[0]).sort()).toEqual(["j", "k"]);
});
it("fails a ComfyUI job that finished without saving anything, instead of waiting for a file that never comes", async () => {
  insert("running");
  const history = (entry: unknown) =>
    vi.spyOn(worker, "getClient").mockReturnValue({
      getSystemStats: async () => ({}),
      getHistory: async () => ({ "remote-j": entry }),
      getQueue: async () => ({ queue_running: [], queue_pending: [] }),
    } as any);
  history({ status: { status_str: "success", completed: true, messages: [] }, outputs: {} });
  await worker.reconcileInFlight(db);
  expect(status()).toBe("failed");
  expect((db.prepare("SELECT error FROM jobs WHERE id='j'").get() as any).error).toMatch(/without saving a file/);
});

function modalJob(status: string, remote: string | null) {
  db.prepare("UPDATE backends SET kind='modal', url='https://ws--valryn-studio-proxy.modal.run'").run();
  insert(status, "video_generate");
  db.prepare("UPDATE jobs SET remote_id = ?, params_json = ? WHERE id = 'j'").run(
    remote,
    JSON.stringify({
      routing: { schema_version: 2, provider: "modal", connection_id: "original", model_id: "MiniMax-H3" },
      mode: "Ref2VA",
      promptGraph: {},
    }),
  );
}
const modalRow = () => db.prepare("SELECT status, remote_id, error FROM jobs WHERE id='j'").get() as any;

it("asks Modal for the call of a job the app stopped on before recording it, rather than abandoning a paid render", async () => {
  modalJob("running", null);
  const modal = { status: vi.fn(async (): Promise<any> => ({ status: "running", call_id: "call-7" })) };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  await worker.reconcileInFlight(db);
  expect(modalRow()).toMatchObject({ status: "running", remote_id: "call-7" });

  // Modal cannot be reached: held, never failed.
  db.prepare("UPDATE jobs SET remote_id = NULL WHERE id='j'").run();
  modal.status.mockRejectedValue(new Error("ECONNRESET"));
  expect(await worker.reconcileInFlight(db)).toBe(true);
  expect(modalRow().status).toBe("running");

  // Modal never heard of it: failed.
  modal.status.mockRejectedValue(Object.assign(new Error("job not found"), { status: 404 }));
  await worker.reconcileInFlight(db);
  expect(modalRow().status).toBe("failed");
});

it("gives up on a claim Modal never spawned after five minutes, not before", async () => {
  modalJob("running", null);
  vi.spyOn(worker, "getModalJobClient").mockReturnValue({ status: vi.fn(async () => ({ status: "pending" })) });
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  await worker.reconcileInFlight(db);
  expect(modalRow().status).toBe("running");
  now.mockReturnValue(1_000_000 + 5 * 60_000);
  await worker.reconcileInFlight(db);
  expect(modalRow().status).toBe("failed");
});

it("cancels the Modal call of a job canceled while its lost submit was being looked up", async () => {
  modalJob("queued", null);
  const modal = {
    submit: vi.fn(async () => {
      db.prepare("UPDATE jobs SET status='canceled' WHERE id='j'").run();
      throw new Error("Modal control plane timed out.");
    }),
    status: vi.fn(async () => ({ status: "running", call_id: "call-9" })),
    cancel: vi.fn(async () => {}),
  };
  vi.spyOn(worker, "getModalJobClient").mockReturnValue(modal);
  await worker.runDurableModalJob(
    db.prepare("SELECT * FROM jobs WHERE id='j'").get(),
    {},
    { url: "https://ws--valryn-studio-proxy.modal.run" },
    db,
  );
  expect(modal.cancel).toHaveBeenCalledWith("j", "call-9");
  expect(modalRow()).toMatchObject({ status: "canceled", remote_id: null });
});

it("frees the lane once a finished output has been missing for ten minutes, but waits out an outage", async () => {
  modalJob("running", "call-1");
  let answer: Error = Object.assign(new Error("Media download failed (HTTP 404)."), { downloadStatus: 404 });
  vi.spyOn(worker, "getModalJobClient").mockReturnValue({
    status: vi.fn(async () => ({
      status: "completed",
      call_id: "call-1",
      result: { outputs: { "9": { images: [{ filename: "a.png" }] } } },
    })),
    download: vi.fn(async () => {
      throw answer;
    }),
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  await worker.reconcileInFlight(db);
  expect(modalRow().status).toBe("running");
  // A dropped connection starts the count again.
  answer = new Error("ECONNRESET");
  now.mockReturnValue(1_000_000 + 9 * 60_000);
  await worker.reconcileInFlight(db);
  answer = Object.assign(new Error("Media download failed (HTTP 404)."), { downloadStatus: 404 });
  now.mockReturnValue(1_000_000 + 11 * 60_000);
  await worker.reconcileInFlight(db);
  expect(modalRow().status).toBe("running");
  now.mockReturnValue(1_000_000 + 21 * 60_000);
  await worker.reconcileInFlight(db);
  expect(modalRow()).toMatchObject({ status: "failed", error: expect.stringMatching(/its file is gone/) });
});
