import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import crypto from "crypto";
import { migrate } from "../src/server/db/migrate";
import { vi } from "vitest";
import { createProject, generationOf, writeProjectMedia } from "./helpers/project";
import { getShot, setPinnedTake } from "../src/server/db/accessors/shots";
import { projectModel } from "../src/server/project-fs/model";
import {
  listScenes,
  createScene,
  getScene,
  updateScene,
  deleteScene,
  getSceneDeletionImpact,
} from "../src/server/db/accessors/scenes";
import { createShot } from "../src/server/db/accessors/shots";
import { sceneDeletionDetail } from "../components/workspace/scene-deletion";

/**
 * Deleting a scene sends its folder — its shots, their takes, and its own cues
 * — to Trash together, and the confirm says beforehand what that is.
 */
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

describe("scene deletion", () => {
  let projectId: string;
  let otherProjectId: string;
  void db;
  let sceneId: string;

  const addTake = (shotId: string, projectIdForTake: string) => {
    const folder = projectModel(projectIdForTake, db)!.shots.find((shot) => shot.id === shotId)!.folder;
    return writeProjectMedia(projectIdForTake, `${folder}/takes/${crypto.randomUUID().slice(0, 8)}.mp4`, {}, { db }).id;
  };

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);

    projectId = createProject({ name: "Cascade" }, db).id;
    otherProjectId = createProject({ name: "Elsewhere" }, db).id;
    sceneId = createScene(projectId, "Scene 2", undefined, null, db).id;
  });

  afterEach(() => db.close());

  it("sends the scene's shots and their takes to OS Trash with it", () => {
    const shot = createShot({ project_id: projectId, scene_id: sceneId }, db);
    const takeId = addTake(shot.id, projectId);
    setPinnedTake(shot.id, takeId, db);

    expect(deleteScene(sceneId, projectId, db)).toBe(true);

    expect(getShot(shot.id, db)).toBeNull();
    expect(generationOf(projectId, takeId, db)).toBeUndefined();
  });

  it("counts what a delete would take with it, before it happens", () => {
    const shot = createShot({ project_id: projectId, scene_id: sceneId }, db);
    addTake(shot.id, projectId);
    addTake(shot.id, projectId);

    expect(getSceneDeletionImpact(sceneId, projectId, db)).toEqual({ shots: 1, takes: 2, cues: 0 });
    // Counting is not doing.
    expect(getScene(sceneId, projectId, db)).toBeTruthy();
  });

  it("counts and trashes the scene's own music and sound cues, never leaving them unassigned", () => {
    const folder = projectModel(projectId, db)!.scenes.find((scene) => scene.id === sceneId)!.folder;
    const cueId = writeProjectMedia(projectId, `${folder}/audio/music-01.wav`, { role: "music" }, { db }).id;

    const impact = getSceneDeletionImpact(sceneId, projectId, db)!;
    expect(impact).toEqual({ shots: 0, takes: 0, cues: 1 });
    expect(sceneDeletionDetail(impact)).toBe("This will move 1 music or sound cue to the trash.");

    expect(deleteScene(sceneId, projectId, db)).toBe(true);
    // It goes with the scene; it never stays behind as unassigned audio.
    expect(generationOf(projectId, cueId, db)).toBeUndefined();
  });

  it("describes every part of a scene delete in one sentence", () => {
    expect(sceneDeletionDetail({ shots: 0, takes: 0, cues: 0 })).toBe("This scene has no shots.");
    expect(sceneDeletionDetail({ shots: 2, takes: 0, cues: 0 })).toBe("This will delete 2 shots.");
    expect(sceneDeletionDetail({ shots: 1, takes: 3, cues: 2 })).toBe("This will delete 1 shot and move 3 takes and 2 music or sound cues to the trash.");
  });

  it("refuses to touch a scene addressed under the wrong project", () => {
    const shot = createShot({ project_id: projectId, scene_id: sceneId }, db);

    expect(getSceneDeletionImpact(sceneId, otherProjectId, db)).toBeNull();
    expect(deleteScene(sceneId, otherProjectId, db)).toBe(false);
    expect(updateScene(sceneId, otherProjectId, { name: "Hijacked" }, db)).toBe(false);

    expect(getScene(sceneId, projectId, db)?.name).toBe("Scene 2");
    expect(getShot(shot.id, db)).not.toBeNull();
  });

  it("renames within its own project", () => {
    expect(updateScene(sceneId, projectId, { name: "The Meeting" }, db)).toBe(true);
    expect(getScene(sceneId, projectId, db)?.name).toBe("The Meeting");
  });

  it("leaves the project able to hold shots again after its last scene goes", () => {
    // Creating a shot never requires creating a scene first, so losing every
    // scene has to be recoverable rather than terminal.
    for (const s of listScenes(projectId, db)) deleteScene(s.id, projectId, db);
    expect(listScenes(projectId, db)).toHaveLength(0);

    const fresh = createScene(projectId, "Scene 1", undefined, null, db);
    expect(createShot({ project_id: projectId, scene_id: fresh.id }, db).id).toBeTruthy();
  });
});
