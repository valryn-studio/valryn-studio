import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, readProjectJson } from "./helpers/project";
import { projectModel } from "../src/server/project-fs/model";
import { createScene } from "../src/server/db/accessors/scenes";
import { createShot, updateShot } from "../src/server/db/accessors/shots";
import { MAX_DURATION_S, MIN_DURATION_S } from "../src/server/comfy/dims";

/**
 * A shot's duration is a whole number of seconds, on every path that writes one.
 *
 * The folder format requires whole seconds within the render range, and a
 * shot.json that breaks that is skipped by the scan, so every door that writes
 * one has to round and clamp rather than one of them.
 */

let db: Database.Database;
let projectId: string;
let sceneId: string;

vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { PATCH: patchShot } = await import("../app/api/projects/[id]/shots/[shotId]/route");
const { POST: postShot } = await import("../app/api/projects/[id]/shots/route");

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  projectId = createProject({ name: "Durations" }, db).id;
  sceneId = createScene(projectId, "Scene 1", undefined, null, db).id;
});

afterEach(() => db.close());

/** What shot.json says, since that is what an agent and every render read. */
const durationOf = (shotId: string) => {
  const folder = projectModel(projectId, db)!.shots.find((shot) => shot.id === shotId)!.folder;
  return readProjectJson(projectId, `${folder}/shot.json`, db).duration_s;
};

describe("every write path stores a whole second", () => {
  it("rounds on create", () => {
    const shot = createShot({ project_id: projectId, scene_id: sceneId, duration_s: 4.5 }, db);
    expect(durationOf(shot.id)).toBe(5);
  });

  it("rounds on update — the path that had no clamp", () => {
    const shot = createShot({ project_id: projectId, scene_id: sceneId }, db);
    updateShot(shot.id, { duration_s: 7.4 }, db);
    expect(durationOf(shot.id)).toBe(7);
  });

  it("rounds through the shot PATCH route", async () => {
    const shot = createShot({ project_id: projectId, scene_id: sceneId }, db);
    const res = await patchShot(
      new Request("http://localhost/shot", { method: "PATCH", body: JSON.stringify({ duration_s: 6.6 }) }),
      { params: Promise.resolve({ id: projectId, shotId: shot.id }) }
    );

    expect(res.status).toBe(200);
    expect(durationOf(shot.id)).toBe(7);
  });

  it("rounds through the shot POST route", async () => {
    const res = await postShot(
      new Request("http://localhost/shots", {
        method: "POST",
        body: JSON.stringify({ scene_id: sceneId, duration_s: 9.5 }),
      }),
      { params: Promise.resolve({ id: projectId }) }
    );
    const body = await res.json();
    expect(durationOf(body.shot.id)).toBe(10);
  });

  it("keeps every stored duration inside the offered range", () => {
    const tooShort = createShot({ project_id: projectId, scene_id: sceneId, duration_s: 0.2 }, db);
    const tooLong = createShot({ project_id: projectId, scene_id: sceneId, duration_s: 42.7 }, db);
    expect(durationOf(tooShort.id)).toBe(MIN_DURATION_S);
    expect(durationOf(tooLong.id)).toBe(MAX_DURATION_S);
  });
});
