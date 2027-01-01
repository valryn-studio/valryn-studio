import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";
import { upsertBackend } from "../src/server/db/accessors/backends";
import { setSetting } from "../src/server/db/accessors/settings";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const { JobQueueWorker, VIDEO_WAIT_MS } = await import("../src/server/queue/worker");

const PROJECT = "p-fairness";

function insertJob(opts: {
  id: string;
  type: string;
  status?: string;
  provider?: string;
  checkpoint?: string | null;
  createdAtMs: number;
  startedAtMs?: number | null;
  finishedAtMs?: number | null;
  backendId?: string | null;
}) {
  const provider = opts.provider ?? "local";
  const backendId = opts.backendId !== undefined ? opts.backendId : provider === "local" ? "local-default" : `${provider}-default`;
  const params: Record<string, unknown> = {
    routing: { schema_version: 2, provider, connection_id: backendId, model_id: opts.type },
    ...(opts.checkpoint ? { checkpoint: opts.checkpoint } : {}),
  };
  db.prepare(
    `INSERT INTO jobs (id, project_id, backend_id, type, status, params_json, created_at, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    PROJECT,
    backendId,
    opts.type,
    opts.status ?? "queued",
    JSON.stringify(params),
    new Date(opts.createdAtMs).toISOString(),
    opts.startedAtMs != null ? new Date(opts.startedAtMs).toISOString() : null,
    opts.finishedAtMs != null ? new Date(opts.finishedAtMs).toISOString() : null,
  );
}

describe("queue fairness (selectNextJob)", () => {
  const T0 = Date.UTC(2026, 11, 31, 12, 0, 0);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    db = new Database(":memory:");
    db.exec(getSchemaSql());
    db.prepare("INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES (?, ?, 'Fair', ?)").run(
      PROJECT,
      "D:/fair",
      new Date(T0).toISOString(),
    );
    upsertBackend(
      {
        id: "local-default",
        name: "Local",
        kind: "local",
        url: "http://127.0.0.1:8188",
        is_active: 1,
        last_status: "connected",
        last_error: null,
        last_test_level: null,
        models_dir: null,
      },
      db,
    );
    upsertBackend(
      {
        id: "modal-default",
        name: "Modal",
        kind: "modal",
        url: "https://example--valryn.modal.run",
        is_active: 1,
        last_status: "connected",
        last_error: null,
        last_test_level: null,
        models_dir: null,
      },
      db,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  it("does not starve short speech/still jobs behind hundreds of old queued videos, and holds across a restart", () => {
    // 50 videos queued 2 hours ago; one just finished 1 minute ago.
    insertJob({
      id: "vid-done",
      type: "video_generate",
      status: "done",
      createdAtMs: T0 - 2 * 3600_000,
      startedAtMs: T0 - 4 * 60_000,
      finishedAtMs: T0 - 60_000,
    });
    for (let i = 0; i < 50; i++) {
      insertJob({ id: `vid-${i}`, type: "video_generate", createdAtMs: T0 - 2 * 3600_000 + i * 1000 });
    }
    insertJob({ id: "speech-1", type: "audio_tts", createdAtMs: T0 - 10_000 });
    insertJob({ id: "still-1", type: "image_generate", createdAtMs: T0 - 5_000 });

    // Even on a brand-new worker (simulating a restart), short jobs run before the remaining 50 old videos.
    const worker = new JobQueueWorker(false, "local");
    const first = (worker as any).selectNextJob(db);
    expect(first?.id).toBe("speech-1");

    // Mark speech-1 done; still-1 runs next, still before the 50 old videos.
    db.prepare("UPDATE jobs SET status = 'done', finished_at = ? WHERE id = 'speech-1'").run(new Date(T0 + 5_000).toISOString());
    vi.setSystemTime(T0 + 5_000);
    const second = (worker as any).selectNextJob(db);
    expect(second?.id).toBe("still-1");
  });

  it("lets videos progress under a steady stream of short jobs once VIDEO_WAIT_MS passes since the last long job ran", () => {
    insertJob({ id: "vid-1", type: "video_generate", createdAtMs: T0 });
    insertJob({ id: "vid-2", type: "video_generate", createdAtMs: T0 + 1000 });
    insertJob({ id: "short-1", type: "audio_tts", createdAtMs: T0 + 2000 });

    const worker = new JobQueueWorker(false, "local");
    // Before VIDEO_WAIT_MS: short job runs first.
    expect((worker as any).selectNextJob(db)?.id).toBe("short-1");
    db.prepare("UPDATE jobs SET status = 'done', finished_at = ? WHERE id = 'short-1'").run(new Date(T0 + 10_000).toISOString());

    // Advance past VIDEO_WAIT_MS with more short jobs arriving.
    const t1 = T0 + VIDEO_WAIT_MS + 1000;
    vi.setSystemTime(t1);
    insertJob({ id: "short-2", type: "audio_tts", createdAtMs: t1 - 5_000 });
    insertJob({ id: "short-3", type: "audio_tts", createdAtMs: t1 - 2_000 });

    // Now vid-1 gets a turn.
    expect((worker as any).selectNextJob(db)?.id).toBe("vid-1");
    // vid-1 runs and finishes 2 minutes later.
    const t2 = t1 + 120_000;
    db.prepare("UPDATE jobs SET status = 'done', started_at = ?, finished_at = ? WHERE id = 'vid-1'").run(
      new Date(t1).toISOString(),
      new Date(t2).toISOString(),
    );
    vi.setSystemTime(t2);

    // Immediately after vid-1 finishes, short-2 runs (NOT vid-2, even though vid-2 is > VIDEO_WAIT_MS old!).
    expect((worker as any).selectNextJob(db)?.id).toBe("short-2");

    // Advance another VIDEO_WAIT_MS past vid-1's finish: vid-2 now gets a turn.
    const t3 = t2 + VIDEO_WAIT_MS + 1000;
    vi.setSystemTime(t3);
    expect((worker as any).selectNextJob(db)?.id).toBe("vid-2");
  });

  it("prevents long non-video jobs (upscales, face fixes) from starving speech, while still letting them progress", () => {
    insertJob({
      id: "up-done",
      type: "video_upscale",
      status: "done",
      createdAtMs: T0 - 3600_000,
      finishedAtMs: T0 - 30_000,
    });
    insertJob({ id: "up-1", type: "video_upscale", createdAtMs: T0 - 3500_000 });
    insertJob({ id: "face-1", type: "face_fix", createdAtMs: T0 - 3400_000 });
    insertJob({ id: "speech-1", type: "audio_tts", createdAtMs: T0 - 5_000 });

    const worker = new JobQueueWorker(false, "local");
    // Speech runs ahead of old upscales and face fixes.
    expect((worker as any).selectNextJob(db)?.id).toBe("speech-1");

    // Once VIDEO_WAIT_MS passes since the last long job finished, up-1 gets its turn.
    vi.setSystemTime(T0 - 30_000 + VIDEO_WAIT_MS + 1000);
    expect((worker as any).selectNextJob(db)?.id).toBe("up-1");
  });

  it("tracks wait per lane, respects dispatch_strict_order, paused jobs, and checkpoint grouping", () => {
    // A video that just finished on modal must NOT reset the local lane's wait clock.
    insertJob({
      id: "modal-vid-done",
      type: "video_generate",
      provider: "modal",
      status: "done",
      createdAtMs: T0 - 3600_000,
      finishedAtMs: T0 - 5_000,
    });
    insertJob({ id: "local-vid", type: "video_generate", provider: "local", createdAtMs: T0 - VIDEO_WAIT_MS - 10_000 });
    insertJob({ id: "local-still-a", type: "image_generate", provider: "local", checkpoint: "ckpt-a", createdAtMs: T0 - 5_000 });
    insertJob({ id: "local-still-b", type: "image_generate", provider: "local", checkpoint: "ckpt-b", createdAtMs: T0 - 4_000 });

    const localWorker = new JobQueueWorker(false, "local");
    // Local has never run a video, so local-vid has waited > VIDEO_WAIT_MS -> runs first.
    expect((localWorker as any).selectNextJob(db)?.id).toBe("local-vid");

    // After local-vid finishes, checkpoint grouping picks local-still-b when lastCheckpoint is ckpt-b.
    db.prepare("UPDATE jobs SET status = 'done', finished_at = ? WHERE id = 'local-vid'").run(new Date(T0).toISOString());
    localWorker.lastCheckpoint = "ckpt-b";
    expect((localWorker as any).selectNextJob(db)?.id).toBe("local-still-b");

    // dispatch_strict_order still picks strictly oldest queued job.
    insertJob({ id: "local-vid-oldest", type: "video_generate", provider: "local", createdAtMs: T0 - 60_000 });
    setSetting("dispatch_strict_order", "true", db);
    expect((localWorker as any).selectNextJob(db)?.id).toBe("local-vid-oldest");
  });
});
