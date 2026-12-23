// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { JobQueueWorker } from "../src/server/queue/worker";
import { readLog } from "../src/server/logs";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";

let activityDb: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => activityDb }));
beforeEach(() => {
  activityDb = new Database(":memory:");
  activityDb.exec(fs.readFileSync(path.resolve("src/server/db/schema.sql"), "utf8"));
  activityDb
    .prepare(
      "INSERT INTO project_roots (project_id, absolute_path, name, last_opened_at) VALUES ('p1', 'registration-only-p1', 'Test', 'now')",
    )
    .run();
});
afterEach(() => activityDb.close());

function resetActivityEvents() {
  activityDb.prepare("DELETE FROM activity_events").run();
}
import {
  BILLED_CPU_CORES,
  BILLED_MEMORY_GIB,
  BILLED_RATE_PER_SECOND,
  costBreakdownOnGpu,
  costOf,
  CPU_RATE_PER_CORE_SECOND,
  CPU_RATE_PER_SECOND,
  GPU_RATE_PER_SECOND,
  MEMORY_RATE_PER_GIB_SECOND,
  MEMORY_RATE_PER_SECOND,
  SCALEDOWN_WINDOW_S,
} from "../src/server/cost";
import { formatUsd } from "../src/providers/money";
import {
  estimateFalImageCost,
  estimateFalVideoCost,
  resolveFalVideoResolution,
  falH3ResolutionParam,
  resolveFalImageResolution,
} from "../src/providers/fal-cost";

/**
 * Cost is three log lines, not a screen.
 *
 * Modal's dashboard is the place to reconcile an invoice, and a second derived
 * ledger next to it was work with no payoff — the two never agree exactly, and
 * the difference is unactionable. What the dashboard cannot say is which of our
 * actions bought which seconds, so the worker writes that down as it spends:
 * container started, generation complete, idle ended, each with the arithmetic
 * visible.
 */
describe("cost lines", () => {
  /*
    Three published rates times two measured quantities, not one blended number.

    A single rate cannot be checked against anything - the reader has to take it
    on trust, which is what the flat $0.00024 container allowance asked them to
    do. Each term here is a figure from Modal's price list multiplied by a figure
    from Modal's own usage panel.
  */
  it("prices CPU and memory from the published rates and the measured usage", () => {
    expect(CPU_RATE_PER_SECOND).toBeCloseTo(BILLED_CPU_CORES * CPU_RATE_PER_CORE_SECOND, 10);
    expect(MEMORY_RATE_PER_SECOND).toBeCloseTo(BILLED_MEMORY_GIB * MEMORY_RATE_PER_GIB_SECOND, 10);
    expect(BILLED_RATE_PER_SECOND).toBeCloseTo(GPU_RATE_PER_SECOND + CPU_RATE_PER_SECOND + MEMORY_RATE_PER_SECOND, 10);

    // Modal bills max(reserved, used), and the GPU class reserves the default
    // floor - 0.125 cores, 128 MiB - so every one of these seconds bills usage.
    expect(BILLED_CPU_CORES).toBeGreaterThan(0.125);
    expect(BILLED_MEMORY_GIB).toBeGreaterThan(128 / 1024);
  });

  it("shows all three components in the breakdown, so each can be checked", () => {
    const line = costBreakdownOnGpu(212.7);
    expect(line).toBe("212.7s x $0.000992/s (RTX PRO 6000 $0.000842 + CPU $0.000031 + RAM $0.000119)");
  });

  it("keeps every rate at Modal's published figure", () => {
    // https://modal.com/pricing - Nvidia RTX PRO 6000 $0.000842/sec,
    // physical core $0.0000131/core/sec, memory $0.00000222/GiB/sec.
    expect(GPU_RATE_PER_SECOND).toBe(0.000842);
    expect(CPU_RATE_PER_CORE_SECOND).toBe(0.0000131);
    expect(MEMORY_RATE_PER_GIB_SECOND).toBe(0.00000222);
  });

  /*
    The balance calibration this replaced is the only independent check there is.

    Two cold still-image runs on 2026-08-18 put the all-in rate near $0.00108/s, read
    off balances rounded to the cent. Deriving it instead from published rates
    and dashboard usage lands at $0.000992/s. If a change to the usage profile
    ever moves this outside the range that reading can distinguish, the two
    methods have stopped agreeing and one of them is wrong.
  */
  it("agrees with the balance reading it was derived independently of", () => {
    expect(BILLED_RATE_PER_SECOND).toBeGreaterThan(0.0009);
    expect(BILLED_RATE_PER_SECOND).toBeLessThan(0.0012);
  });

  it("prices the scaledown tail the container always pays", () => {
    expect(costOf(SCALEDOWN_WINDOW_S)).toBeCloseTo(SCALEDOWN_WINDOW_S * BILLED_RATE_PER_SECOND, 6);
  });

  it("never prices negative time", () => {
    expect(costOf(-5)).toBe(0);
  });

  it("formats amounts in USD", () => {
    expect(formatUsd(0.0006)).toBe("$0.0006");
    expect(formatUsd(0.0613)).toBe("$0.061");
    expect(formatUsd(1.25)).toBe("$1.25");
  });

  /*
    The events, asserted by driving the worker rather than by reading its source.

    The previous version of this matched template strings inside worker.ts, so
    it would have gone green through any change that kept the text and stopped
    emitting it - and through the merge below, which changed the text without
    changing what gets written. A cost line that is never written is the whole
    failure mode here: there is no screen left that would look empty and give it
    away.
  */
  describe("what the worker actually writes when a job ends", () => {
    // Cost assertions never start a poller that could open the user's database.
    const costWorker = new JobQueueWorker(false) as any;
    const videoJob = {
      id: "job-abc",
      type: "video_generate",
      project_id: "p1",
      params_json: JSON.stringify({ duration_s: 5, routing: { provider: "local" } }),
    } as any;

    /*
      `billed` is the JOB, not the backend.

      `worker.billing` describes the active backend and survives between jobs,
      which is why it is the wrong gate for a job's price: an ffmpeg MOV export,
      a background composite and a FAL generation all dispatch before the
      ComfyUI branch that sets it, so once any Modal job had run in the process
      every one of them logged a Modal-rate estimate for work that woke no
      container. The two are set separately here so the test can put them in
      exactly that disagreement.
    */
    function runFinish(billed: boolean, status: "done" | "canceled" = "done", job: any = videoJob) {
      const worker = costWorker;
      resetActivityEvents();
      worker.billing = true;
      worker.currentJobBilled = billed;
      worker.currentJobStartedMs = Date.now() - 5_000;
      // The idle clock is worker state that outlives one call, so it is cleared
      // here rather than inherited from whichever test ran before this one.
      worker.idleStartedAt = null;
      const db = new Database(":memory:");
      db.exec(
        "CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, progress REAL, finished_at TEXT, exec_ms INTEGER, cost_usd REAL, cost_basis TEXT, remote_id TEXT)",
      );
      db.prepare("INSERT INTO jobs(id,status) VALUES(?,'running')").run(job.id);
      worker.finishJob(db, job, status);
      expect(db.prepare("SELECT status FROM jobs WHERE id=?").get(job.id)).toEqual({ status });
      db.close();
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }
      return readLog({ limit: 50 });
    }

    it("merges completion and cost into one line, since they are one event, and says the price is an estimate", () => {
      const falJob = { ...videoJob, params_json: JSON.stringify({ duration_s: 5, routing: { provider: "fal" } }) };
      costWorker.currentJobFalCost = { usd: 0.3, details: "5s x $0.06/s" };
      const written = runFinish(false, "done", falJob);

      expect(written).toHaveLength(1);
      const [entry] = written;
      expect(entry.source).toBe("cost");
      expect(entry.cost).toMatchObject({
        system: "fal",
        kind: "video",
        status: "done",
        usd: 0.3,
        basis: "estimated",
        job_id: "job-abc",
        clip_s: 5,
      });
      // Total, clip length, and cost per second of video in the headline.
      expect(entry.message).toBe("Video · $0.300 · 5s clip · $0.060/s");
    });

    it("records the provider request ID stored while the job ran, not the one read at dispatch", () => {
      const worker = costWorker;
      resetActivityEvents();
      worker.billing = true;
      worker.currentJobBilled = true;
      worker.currentJobStartedMs = Date.now() - 5_000;
      worker.idleStartedAt = null;
      const db = new Database(":memory:");
      db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, progress REAL, finished_at TEXT, exec_ms INTEGER, remote_id TEXT)");
      db.prepare("INSERT INTO jobs(id,status,remote_id) VALUES(?,'running','fc-01M37X6C9D')").run(videoJob.id);
      worker.finishJob(db, { ...videoJob, remote_id: null }, "done");
      db.close();
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }
      expect(readLog({ limit: 5 })[0].cost?.request_id).toBe("fc-01M37X6C9D");
    });

    it("records a local generation as free", () => {
      const written = runFinish(false);
      expect(written).toHaveLength(1);
      expect(written[0].source).toBe("cost");
      // Free is a measured $0, not an unknown price.
      expect(written[0].cost).toMatchObject({
        system: "local",
        kind: "video",
        status: "done",
        usd: 0,
        basis: "measured",
        job_id: videoJob.id,
      });
    });

    it("records the ComfyUI prompt ID for a local generation after submission", () => {
      const worker = costWorker;
      resetActivityEvents();
      worker.billing = false;
      worker.currentJobBilled = false;
      worker.currentJobFalCost = null;
      worker.currentJobStartedMs = Date.now() - 5_000;
      worker.idleStartedAt = null;
      const db = new Database(":memory:");
      db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, progress REAL, finished_at TEXT, exec_ms INTEGER, remote_id TEXT)");
      db.prepare("INSERT INTO jobs(id,status,remote_id) VALUES(?,'running','comfy-prompt-123')").run(videoJob.id);
      worker.finishJob(db, { ...videoJob, remote_id: null }, "done");
      db.close();
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }
      expect(readLog({ limit: 5 })[0].cost?.request_id).toBe("comfy-prompt-123");
    });

    it("prices no local ffmpeg job at the GPU rate, on a metered backend", () => {
      /*
        The active backend is Modal - `runFinish` sets `billing` true - and the
        job is an FFmpeg assembly, which runs entirely on this machine and wakes no
        container. It gets the plain queue line, and no idle tail is opened for
        a container it never took.
      */
      const exportJob = { id: "job-assemble", type: "assemble", project_id: "p1" } as any;
      const written = runFinish(false, "done", exportJob);
      expect(written).toHaveLength(1);
      expect(written[0].source).toBe("queue");
      expect(written.some((e) => e.source === "cost")).toBe(false);
      expect(costWorker.idleStartedAt).toBeNull();
    });

    it("does not bill a cancel", () => {
      const written = runFinish(true, "canceled");
      expect(written).toHaveLength(1);
      expect(written[0].source).toBe("queue");
    });

    it("formats Modal idle with its cost in the message and the arithmetic in the detail", () => {
      const worker = costWorker;
      resetActivityEvents();
      worker.billing = true;
      worker.idleStartedAt = Date.now() - SCALEDOWN_WINDOW_S * 1000;
      worker.endIdle();
      const written = readLog({ limit: 10 });
      expect(written).toHaveLength(1);
      const [entry] = written;
      expect(entry.source).toBe("cost");
      expect(entry.cost).toMatchObject({ system: "modal", kind: "idle", status: "done" });
      expect(entry.message).toBe(`Modal idle · ${formatUsd(costOf(SCALEDOWN_WINDOW_S))}`);
      expect(entry.detail).toContain(`${SCALEDOWN_WINDOW_S.toFixed(1)}s x $`);
      expect(entry.detail).toMatch(/\)$/);
    });

    it("logs a single cost event when a FAL job completes with recorded FAL pricing", () => {
      const worker = costWorker;
      resetActivityEvents();
      worker.billing = false;
      worker.currentJobBilled = false;
      worker.currentJobFalCost = {
        usd: 0.3,
        details: "minimax/h3/reference-to-video (5.0s @ $0.060/s (768P))",
      };
      const falJob = { id: "fal-job-1", type: "video_generate", project_id: "p1", params_json: JSON.stringify({ duration_s: 4.8 }) } as any;
      const db = new Database(":memory:");
      db.exec(
        "CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, progress REAL, finished_at TEXT, exec_ms INTEGER, cost_usd REAL, cost_basis TEXT)",
      );
      db.prepare("INSERT INTO jobs(id,status) VALUES(?,'running')").run(falJob.id);
      worker.finishJob(db, falJob, "done");
      db.close();

      const written = readLog({ limit: 10 });
      expect(written).toHaveLength(1);
      const [entry] = written;
      expect(entry.source).toBe("cost");
      // FAL bills whole seconds: a 4.8s clip is billed as 5.
      expect(entry.cost).toMatchObject({ system: "fal", kind: "video", status: "done", usd: 0.3, job_id: "fal-job-1" });
      expect(entry.message).toBe("Video · $0.300 · 5s clip · $0.060/s");
      expect(entry.detail).toMatch(/^FAL\.AI minimax\/h3\/reference-to-video.* · fal-job-1$/);
    });
  });

  describe("FAL pricing and estimation", () => {
    it("prices GPT Image 2.6 Sunburst from the canonical table and treats one reference image as a floor", () => {
      const low1080 = estimateFalImageCost({ resolution: "1080p", quality: "low" });
      expect(low1080.totalUsd).toBe(0.0186);
      expect(low1080.breakdown).toContain("1920x1072 low: $0.01851 published canonical cost");
      expect(low1080.provenance.verified).toBe(true);

      const med1080 = estimateFalImageCost({ resolution: "1080p", quality: "medium" });
      expect(med1080.totalUsd).toBe(0.0314);
      expect(med1080.provenance.verified).toBe(true);

      const high1080 = estimateFalImageCost({ resolution: "1080p", quality: "high" });
      expect(high1080.totalUsd).toBe(0.0395);
      expect(high1080.provenance.verified).toBe(true);

      const low2k = estimateFalImageCost({ resolution: "2K", quality: "low" });
      expect(low2k.totalUsd).toBe(0.0259);
      expect(low2k.provenance.verified).toBe(true);

      const withRef = estimateFalImageCost({ resolution: "1080p", quality: "low", referenceCount: 1 });
      expect(withRef.totalUsd).toBe(0.0186);
      // FAL's edit table prices output only; the input image's tokens are extra.
      expect(withRef.breakdown).toContain("plus the input image's tokens");
      expect(withRef.excludedCharges).toEqual(["input image tokens"]);
      expect(withRef.provenance.verified).toBe(false);

      const multiRef = estimateFalImageCost({ resolution: "1080p", quality: "low", referenceCount: 2 });
      expect(multiRef.totalUsd).toBeNull();
      expect(multiRef.breakdown).toContain("2 image inputs have variable token usage");
      expect(multiRef.provenance.verified).toBe(false);
    });

    it("prices MiniMax H3 Reference-to-Video at verified 768p and 2K duration rates, with free and additional reference accounting", () => {
      const ref768 = estimateFalVideoCost({
        modelId: "minimax/h3/reference-to-video",
        durationS: 5,
        resolution: "768P",
        referenceCount: 4,
      });
      expect(ref768.totalUsd).toBe(0.3);
      expect(ref768.breakdown).toBe("5s x $0.060000/s @ 768p (rates as of 2026-10-11) + 0 image refs beyond 5 free x $0.080");
      expect(ref768.provenance.retrievalDate).toBe("2026-10-11");
      expect(ref768.provenance.verified).toBe(true);

      const ref2k = estimateFalVideoCost({
        modelId: "minimax/h3/reference-to-video",
        durationS: 5,
        resolution: "2K",
        referenceCount: 5,
      });
      expect(ref2k.totalUsd).toBe(0.65);
      expect(ref2k.breakdown).toBe("5s x $0.130000/s @ 2K (rates as of 2026-10-11) + 0 image refs beyond 5 free x $0.080");
      expect(ref2k.provenance.verified).toBe(true);

      // 7 references: 5 free + 2 extra @ $0.08 = $0.16 + $0.30 = $0.46
      const refExtra = estimateFalVideoCost({
        modelId: "minimax/h3/reference-to-video",
        durationS: 5,
        resolution: "768P",
        referenceCount: 7,
      });
      expect(refExtra.totalUsd).toBe(0.46);
      expect(refExtra.breakdown).toBe("5s x $0.060000/s @ 768p (rates as of 2026-10-11) + 2 image refs beyond 5 free x $0.080");
    });

    it("prices MiniMax H3 image-to-video and text-to-video at their published 768p and 2K rates", () => {
      const i2v768 = estimateFalVideoCost({ modelId: "minimax/h3/image-to-video", durationS: 5, resolution: "768P" });
      expect(i2v768.totalUsd).toBe(0.3);
      expect(i2v768.breakdown).toBe("5s x $0.060000/s @ 768p (rates as of 2026-10-11)");
      expect(i2v768.provenance.verified).toBe(true);

      const i2v2k = estimateFalVideoCost({ modelId: "minimax/h3/image-to-video", durationS: 5, resolution: "2K" });
      expect(i2v2k.totalUsd).toBe(0.65);

      const t2v768 = estimateFalVideoCost({ modelId: "minimax/h3/text-to-video", durationS: 5, resolution: "768P" });
      expect(t2v768.totalUsd).toBe(0.3);
      expect(t2v768.provenance.rateSource).toBe("https://fal.ai/models/minimax/h3/text-to-video");
    });

    it("resolves the same FAL tier that gets billed, from a project's quality setting", () => {
      // FAL's H3 bills 480p and 768p natively; "2K" survives only on jobs queued before it was dropped.
      expect(resolveFalVideoResolution("480p")).toBe("480p");
      expect(resolveFalVideoResolution("480P")).toBe("480p");
      expect(resolveFalVideoResolution("768p")).toBe("768p");
      expect(resolveFalVideoResolution("2K")).toBe("2K");
      expect(resolveFalVideoResolution(undefined)).toBe("768p");
      expect(falH3ResolutionParam("480p")).toBe("480P");
      expect(falH3ResolutionParam("768p")).toBe("768P");
      expect(falH3ResolutionParam("2K")).toBe("2K");

      // dims.ts IMAGE_QUALITIES has no distinct FAL tier for 720p — it bills at 1080p.
      expect(resolveFalImageResolution("720p")).toBe("1080p");
      expect(resolveFalImageResolution("1080p")).toBe("1080p");
      expect(resolveFalImageResolution("2K")).toBe("2K");
      expect(resolveFalImageResolution(undefined)).toBe("1080p");

      const at480p = estimateFalVideoCost({
        modelId: "minimax/h3/reference-to-video",
        durationS: 5,
        resolution: resolveFalVideoResolution("480p"),
        referenceCount: 0,
      });
      expect(at480p.totalUsd).toBe(0.25);
      expect(at480p.breakdown).toContain("@ 480p");

      const at720p = estimateFalImageCost({
        resolution: resolveFalImageResolution("720p"),
        quality: "low",
      });
      expect(at720p.totalUsd).toBe(0.0186);
      expect(at720p.breakdown).toContain("1920x1072");
    });
  });
});
