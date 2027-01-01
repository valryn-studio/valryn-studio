import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import { upsertBackend } from "../src/server/db/accessors/backends";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { JobQueueWorker } = await import("../src/server/queue/worker");
const { listProjectJobs } = await import("../src/server/ops/lib/jobs");
const { getStudioStatus } = await import("../src/server/ops/studio");
const { buildQaBundle } = await import("../src/server/project-fs/qa");

let root: string;
let projectId: string;

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-partc-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Part C Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  upsertBackend(
    {
      id: "local-default",
      name: "Local ComfyUI",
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
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  delete (globalThis as any).__valrynQueueWorker;
  db.close();
  await rm(root, { recursive: true, force: true });
});

test("C3: queued Local jobs and get_studio_status report why Local is waiting when ComfyUI is not running", async () => {
  const worker = JobQueueWorker.withLanes(false);
  (globalThis as any).__valrynQueueWorker = worker;
  const localLane = (worker as any).lanes.find((w: any) => w.lane === "local");
  localLane.setBackendAvailability(
    false,
    "Local ComfyUI",
    "http://127.0.0.1:8188",
    "Local ComfyUI (http://127.0.0.1:8188) is not responding: fetch failed",
    "local",
  );

  db.prepare(
    `INSERT INTO jobs (id, project_id, backend_id, type, status, params_json, created_at)
     VALUES ('j1', ?, 'local-default', 'image_generate', 'queued', ?, '2026-01-01T00:00:00Z')`,
  ).run(projectId, JSON.stringify({ routing: { schema_version: 2, provider: "local", connection_id: "local-default", model_id: "qwen" } }));

  const listed = await listProjectJobs(projectId, db, {});
  expect((listed.jobs[0] as any).waiting_reason).toContain("is not responding");

  const status = await getStudioStatus.run({}, { db } as any);
  const local = status.providers.find((p: any) => p.provider === "local");
  expect(local?.status).toBe("unavailable");
  expect(local?.reason).toContain("is not responding");

  // Once no Local jobs are queued or running, that old failure must not be reported as current in get_studio_status.
  db.prepare("UPDATE jobs SET status = 'canceled' WHERE id = 'j1'").run();
  const afterCancel = await getStudioStatus.run({}, { db } as any);
  const localAfterCancel = afterCancel.providers.find((p: any) => p.provider === "local");
  expect(localAfterCancel?.status).toBe("available");
  expect(localAfterCancel?.reason).toBeNull();
});

test("C3: getLaneBackendState uses the lane's newest slot state instead of sticking on an older failed slot", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
  const worker = JobQueueWorker.withLanes(false);
  (globalThis as any).__valrynQueueWorker = worker;
  const falSlots = (worker as any).lanes.filter((w: any) => w.lane === "fal");
  expect(falSlots.length).toBeGreaterThanOrEqual(2);

  falSlots[0].setBackendAvailability(false, "FAL.ai", "https://fal.ai", "FAL timeout", "fal");
  expect(worker.getLaneBackendState("fal")).toEqual({ available: false, reason: "FAL timeout" });

  // Later, a sibling slot succeeds; the lane's newest state is now available.
  vi.advanceTimersByTime(5_000);
  falSlots[1].setBackendAvailability(true, "FAL.ai", "https://fal.ai", undefined, "fal");
  expect(worker.getLaneBackendState("fal")).toEqual({ available: true, reason: null });
  vi.useRealTimers();
});

test("C9: qa_bundle does not refuse a whole project because of an empty unused folder in cut/motion", async () => {
  await mkdir(join(root, "cut", "motion", "abandoned-empty"), { recursive: true });
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: crypto.randomUUID(), title: "Hello", duration_s: 2 }] }));

  const bundle = await buildQaBundle(root, {});
  expect(bundle.manifest_path).toBeTruthy();
});
