import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, writeProjectMedia } from "./helpers/project";
import { createScene } from "../src/server/db/accessors/scenes";
import { createShot, updateShot } from "../src/server/db/accessors/shots";

let db: Database.Database;

vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const queued: any[] = [];
vi.mock("../src/server/queue/worker", () => ({
  queueJob: (jobData: any) => {
    queued.push(jobData);
    return `job-${queued.length}`;
  },
  getQueueWorker: () => ({ getBackendState: () => ({ available: true }), tick: async () => {} }),
}));

const { queueFromApp } = await import("./helpers/api");

/**
 * A frame is a file the worker will open and upload, so it has to be this
 * project's. shot.json names frames inside the folder, so a foreign one is
 * refused when it is set — never written, never rendered, never silently
 * dropped into a text-to-video render.
 */
describe("Frame anchors are project-scoped at the moment generate is pressed", () => {
  let projectId: string;
  let otherId: string;
  let shotId: string;

  beforeEach(() => {
    queued.length = 0;
    db = new Database(":memory:");
    migrate(db);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)").run(
      JSON.stringify({ connection_id: "local-default" })
    );
    db.prepare("UPDATE backends SET last_status = 'connected' WHERE id = 'local-default'").run();
    const project = createProject({ name: "Film" }, db);
    const other = createProject({ name: "Other film" }, db);
    projectId = project.id;
    otherId = other.id;
    const scene = createScene(projectId, "Scene 1", undefined, null, db);
    shotId = createShot({ project_id: projectId, scene_id: scene.id, mode: "I2VA" }, db).id;
  });

  afterEach(() => {
    db.close();
  });

  const setAnchors = (anchors: Record<string, string>) =>
    updateShot(shotId, { intent: { action: "x", frame_anchors: anchors } as any }, db);

  it("refuses a frame belonging to another project, so nothing can queue it", async () => {
    const stolen = writeProjectMedia(otherId, "unassigned/images/stolen.png", {}, { db }).stored;
    expect(() => setAnchors({ start: stolen })).toThrow(/not in this project folder/);
    const res = await queueFromApp(projectId, "generate_videos", { shots: [shotId], prompt: "x" });
    // With no frame the shot is text-to-video; nothing foreign was wired.
    expect(JSON.stringify(queued)).not.toContain("stolen.png");
    expect(res.status).toBe(200);
  });

  it("refuses a path that climbs out of the project folder", () => {
    expect(() => setAnchors({ start: `/project-media/${projectId}/../${otherId}/stolen.png` })).toThrow(/not in this project folder/);
  });

  it("queues the project's own anchor as a frame-anchored job", async () => {
    const opening = writeProjectMedia(projectId, "unassigned/images/opening.png", {}, { db, bytes: "opening-frame" }).stored;
    setAnchors({ start: opening });
    const res = await queueFromApp(projectId, "generate_videos", { shots: [shotId], prompt: "The platform empties from <Picture 1>." });

    expect(res.status).toBe(200);
    expect(queued).toHaveLength(1);
    expect(queued[0].params.mode).toBe("I2VA");
    expect(queued[0].params.checkpoint).toBe("minimax_h3_fl2va_pruned_int8_convrot.safetensors");
    const graph = JSON.stringify(queued[0].params.promptGraph);
    expect(graph).toContain("MiniMaxH3ImageToVideo");
    expect(graph).toContain("opening.png");
    expect(queued[0].params.frame_anchors).toEqual({ start: opening, end: null });
    // The queued job keeps the frame it was queued with when the shot is edited later.
    setAnchors({ start: writeProjectMedia(projectId, "unassigned/images/later-edit.png", {}, { db }).stored });
    expect(queued[0].params.frame_anchors.start).toBe(opening);
  });
});
