import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import crypto from "crypto";
import { migrate } from "../src/server/db/migrate";
import { vi } from "vitest";
import { createProject, generationOf, writeProjectMedia, trashFile } from "./helpers/project";
import { getShot, setPinnedTake } from "../src/server/db/accessors/shots";
import { projectModel } from "../src/server/project-fs/model";
import { createScene } from "../src/server/db/accessors/scenes";
import { createShot } from "../src/server/db/accessors/shots";

/**
 * Trashing a take must not leave a shot pointing at it: the pin in shot.json
 * that named it is cleared, or the shot would claim a take that is not there.
 */
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

describe("deleting a take", () => {
  let projectId: string;
  let otherProjectId: string;
  let shotId: string;

  const addTake = (project: string, shot: string) => {
    const folder = projectModel(project, db)!.shots.find((item) => item.id === shot)!.folder;
    return writeProjectMedia(project, `${folder}/takes/${crypto.randomUUID().slice(0, 8)}.mp4`, {}, { db }).id;
  };

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    projectId = createProject({ name: "Takes" }, db).id;
    otherProjectId = createProject({ name: "Elsewhere" }, db).id;
    const scene = createScene(projectId, "Scene 1", undefined, null, db);
    shotId = createShot({ project_id: projectId, scene_id: scene.id }, db).id;
  });

  afterEach(() => db.close());

  it("releases the shot's selection when the selected take is trashed", () => {
    const takeId = addTake(projectId, shotId);
    setPinnedTake(shotId, takeId, db);

    expect(trashFile(takeId, projectId, db)).toBe(true);

    expect(getShot(shotId, db)!.pinned_take_id).toBeNull();
    expect(generationOf(projectId, takeId, db)).toBeUndefined();
  });

  it("leaves other shots' selections alone", () => {
    const keep = addTake(projectId, shotId);
    const drop = addTake(projectId, shotId);
    setPinnedTake(shotId, keep, db);

    trashFile(drop, projectId, db);

    expect(getShot(shotId, db)!.pinned_take_id).toBe(keep);
  });

  it("refuses a take from another project and a take already gone", () => {
    const takeId = addTake(projectId, shotId);

    expect(trashFile(takeId, otherProjectId, db)).toBe(false);
    expect(trashFile(takeId, projectId, db)).toBe(true);
    // Second call is not a no-op that reports success: the take is already gone.
    expect(trashFile(takeId, projectId, db)).toBe(false);
  });
});
