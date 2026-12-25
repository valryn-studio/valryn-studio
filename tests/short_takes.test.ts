import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";

let db: Database.Database;
const queued: any[] = [];
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/queue/worker", () => ({
  queueJob: (job: any) => {
    queued.push(job);
    return `job-${queued.length}`;
  },
  getQueueWorker: () => ({ getBackendState: () => ({ available: true }) }),
}));

const { migrate } = await import("../src/server/db/migrate");
const { createProject, writeProjectMedia } = await import("./helpers/project");
const { projectModel } = await import("../src/server/project-fs/model");
const { createScene } = await import("../src/server/project/scenes");
const { createShot, updateShot } = await import("../src/server/project/shots");
const { enqueueShotVideo } = await import("../src/server/queue/intake");

let projectId: string;
let shotId: string;

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  queued.length = 0;
  db.prepare("UPDATE backends SET last_status = 'connected' WHERE id IN ('local-default', 'fal-default')").run();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test')").run();
  projectId = createProject({ name: "Short takes", aspect_ratio: "16:9" }, db).id;
  const sceneId = createScene(projectId, "Scene", undefined, null, db).id;
  shotId = createShot({ project_id: projectId, scene_id: sceneId, mode: "I2VA", duration_s: 2 }, db).id;
  const folder = projectModel(projectId, db)!.shots.find((shot) => shot.id === shotId)!.folder;
  const opening = writeProjectMedia(projectId, `${folder}/storyboards/opening-01.png`, {}, { db, bytes: "opening frame" }).stored;
  updateShot(shotId, { intent: { action: "She looks up.", frame_anchors: { start: opening } } as any }, db);
});

afterEach(() => db.close());

it("renders a 2 s take on Local, and a FAL workflow with a longer minimum refuses it rather than lengthening it", () => {
  const local = enqueueShotVideo({ projectId, shotId, provider: "local", notify: false, db });
  expect(local.jobIds).toHaveLength(1);
  expect(local.inputs.duration.requested).toBe(2);
  expect(local.inputs.duration.frames).toBeLessThan(124);

  queued.length = 0;
  expect(() => enqueueShotVideo({ projectId, shotId, provider: "fal", workflow: "kling-4-5", notify: false, db })).toThrow(
    /Kling 4\.5 renders takes of 3-45 s; this shot is 2 s/,
  );
  expect(queued).toHaveLength(0);
});
