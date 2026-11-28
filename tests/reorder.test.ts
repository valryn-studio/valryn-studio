import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { getSchemaSql } from "../src/server/db/migrate";
import { createScene, listScenes, reorderScenes } from "../src/server/db/accessors/scenes";
import { createShot, listShots, reorderShots } from "../src/server/db/accessors/shots";
import { migrate } from "../src/server/db/migrate";
import { createProject } from "./helpers/project";

/** The routes resolve getDb() at call time, so the mock reads through this. */
const dbRef: { current: Database.Database | null } = { current: null };
vi.mock("../src/server/db/connection", () => ({
  getDb: () => dbRef.current,
}));

const { PUT: putScenes } = await import("../app/api/projects/[id]/scenes/reorder/route");
const { PUT: putShots } = await import("../app/api/projects/[id]/shots/reorder/route");

describe("Scenes & Shots Reordering", () => {
  let db: Database.Database;
  let P: string;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(getSchemaSql());
    dbRef.current = db;
    P = createProject({ name: "Test Project" }, db).id;
  });

  afterEach(() => db.close());

  it("reorders scenes atomically and reflects in listScenes", () => {
    const s1 = createScene(P, "Scene 1", undefined, "First scene", db);
    const s2 = createScene(P, "Scene 2", undefined, "Second scene", db);
    const s3 = createScene(P, "Scene 3", undefined, "Third scene", db);

    const initial = listScenes(P, db);
    expect(initial.map((s) => s.id)).toEqual([s1.id, s2.id, s3.id]);

    // Reverse scene order: s3, s1, s2
    const success = reorderScenes(P, [s3.id, s1.id, s2.id], db);
    expect(success).toBe(true);

    const updated = listScenes(P, db);
    expect(updated.map((s) => s.id)).toEqual([s3.id, s1.id, s2.id]);
    expect(updated.map((s) => s.order_index)).toEqual([0, 1, 2]);
  });

  it("reorders shots within a scene atomically and reflects in listShots", () => {
    const scene = createScene(P, "Main Scene", undefined, "Desc", db);
    const shot1 = createShot({ project_id: P, scene_id: scene.id, description: "Shot A" }, db);
    const shot2 = createShot({ project_id: P, scene_id: scene.id, description: "Shot B" }, db);
    const shot3 = createShot({ project_id: P, scene_id: scene.id, description: "Shot C" }, db);

    const initial = listShots(P, undefined, db);
    expect(initial.map((s) => s.id)).toEqual([shot1.id, shot2.id, shot3.id]);

    // Reorder shots: shot2, shot3, shot1
    const success = reorderShots(P, [shot2.id, shot3.id, shot1.id], undefined, db);
    expect(success).toBe(true);

    const updated = listShots(P, undefined, db);
    expect(updated.map((s) => s.id)).toEqual([shot2.id, shot3.id, shot1.id]);
    expect(updated.map((s) => s.shot_number)).toEqual([1, 2, 3]);
  });

  it("moves a shot to a different scene and reorders", () => {
    const scene1 = createScene(P, "Scene 1", undefined, "Desc 1", db);
    const scene2 = createScene(P, "Scene 2", undefined, "Desc 2", db);

    createShot({ project_id: P, scene_id: scene1.id, description: "Shot 1" }, db);
    const shot2 = createShot({ project_id: P, scene_id: scene1.id, description: "Shot 2" }, db);
    const shot3 = createShot({ project_id: P, scene_id: scene2.id, description: "Shot 3" }, db);

    // Move shot2 into scene2 after shot3
    reorderShots(P, [shot3.id, shot2.id], scene2.id, db);

    const shots = listShots(P, undefined, db);
    const scene2Shots = shots.filter((s) => s.scene_id === scene2.id);
    expect(scene2Shots.map((s) => s.id)).toEqual([shot3.id, shot2.id]);
  });
});

/*
  A rejected order is a 400, not a 500.

  Every rejection the accessors raise — duplicates, gaps, ids from another
  project, a target scene from another film — came back as a server error, so
  the client (which rolls its optimistic reorder back on any failure) could not
  tell a bad request from an unavailable database, and neither could the log.
*/
describe("a reorder request the server refuses", () => {
  let db: Database.Database;
  let projectId: string;
  let otherProjectId: string;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    dbRef.current = db;
    projectId = createProject({ name: "Mine" }, db).id;
    otherProjectId = createProject({ name: "Theirs" }, db).id;
    // Projects start with no scenes; each gets one to reorder within.
    createScene(projectId, "Scene 1", undefined, null, db);
    createScene(otherProjectId, "Scene 1", undefined, null, db);
  });

  afterEach(() => db.close());

  const put = (route: (req: Request, props: any) => Promise<Response>, id: string, body: any) =>
    route(new Request("http://localhost/reorder", { method: "PUT", body: JSON.stringify(body) }), {
      params: Promise.resolve({ id }),
    });

  it("answers 400 for a scene order that omits one of the project's scenes", async () => {
    const extra = createScene(projectId, "Scene 2", undefined, null, db);
    const res = await put(putScenes, projectId, { sceneIds: [extra.id] });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("exactly once");
  });

  it("answers 400 for a scene order carrying a duplicate", async () => {
    const scenes = listScenes(projectId, db);
    const res = await put(putScenes, projectId, { sceneIds: [scenes[0].id, scenes[0].id] });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("duplicates");
  });

  it("answers 400 for a shot order naming another project's shot", async () => {
    const mineScene = listScenes(projectId, db)[0];
    const mineShot = createShot({ project_id: projectId, scene_id: mineScene.id }, db);
    const theirScene = listScenes(otherProjectId, db)[0];
    const theirShot = createShot({ project_id: otherProjectId, scene_id: theirScene.id }, db);

    const res = await put(putShots, projectId, { shotIds: [mineShot.id, theirShot.id] });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("another project");
  });

  it("answers 400 for a target scene belonging to another project, and moves nothing", async () => {
    const mineScene = listScenes(projectId, db)[0];
    const mineShot = createShot({ project_id: projectId, scene_id: mineScene.id }, db);
    const theirScene = listScenes(otherProjectId, db)[0];

    const res = await put(putShots, projectId, {
      shotIds: [mineShot.id],
      targetSceneId: theirScene.id,
    });

    expect(res.status).toBe(400);
    expect(listShots(projectId, undefined, db).find((shot) => shot.id === mineShot.id)!.scene_id).toBe(mineScene.id);
  });
});
