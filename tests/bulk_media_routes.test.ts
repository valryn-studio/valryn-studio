import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, generationOf, imageOf, stageFile, writeProjectMedia } from "./helpers/project";
import { getShot, setPinnedTake } from "../src/server/project/shots";
import { projectModel } from "../src/server/project-fs/model";
import { createAsset, createAssetImage } from "../src/server/project/assets";
import { createScene } from "../src/server/project/scenes";
import { createShot } from "../src/server/project/shots";

let db: Database.Database;

vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const { projectOp } = await import("./helpers/api");

describe("named media and bulk library actions", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  it("renames only media belonging to the project in the URL", async () => {
    const mine = createProject({ name: "Mine" }, db);
    const theirs = createProject({ name: "Theirs" }, db);
    const image = createAssetImage(
      {
        project_id: mine.id,
        file_path: stageFile(mine.id, "still.png"),
        label: "still.png",
      },
      db,
    );
    const video = writeProjectMedia(mine.id, "unassigned/videos/video.mp4", { name: "Render" }, { db }).id;

    expect((await projectOp(mine.id, "rename_media", { media_id: image.id, name: "  Hero frame " })).result).toEqual({
      media_id: image.id,
      name: "Hero frame",
    });
    expect((await projectOp(mine.id, "rename_media", { media_id: video, name: "Hero take" })).status).toBe(200);

    expect((await projectOp(theirs.id, "rename_media", { media_id: image.id, name: "Stolen" })).status).toBe(404);
    expect((await projectOp(mine.id, "rename_media", { media_id: image.id, name: "   " })).status).toBe(400);
    expect((await projectOp(mine.id, "rename_media", { media_id: image.id, name: "x".repeat(121) })).status).toBe(400);
    expect(imageOf(mine.id, image.id, db)!.name).toBe("Hero frame");
    expect(generationOf(mine.id, video, db)!.name).toBe("Hero take");
  });

  it("bulk-deletes filed images and takes, refusing a pinned take until it is unpinned, and resyncs the shot", async () => {
    const project = createProject({ name: "Film" }, db);
    const asset = createAsset({ project_id: project.id, kind: "location", name: "Hall" }, db);
    const image = createAssetImage(
      {
        asset_id: asset.id,
        file_path: stageFile(project.id, "hall.png"),
        source: "generation",
      },
      db,
    );
    const scene = createScene(project.id, "Scene 1", undefined, null, db);
    const shot = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const folder = projectModel(project.id, db)!.shots.find((item) => item.id === shot.id)!.folder;
    writeProjectMedia(project.id, `${folder}/takes/take-01.mp4`, { name: "Keep", created_at: new Date().toISOString() }, { db });
    const remove = writeProjectMedia(
      project.id,
      `${folder}/takes/take-02.mp4`,
      { name: "Remove", created_at: new Date(Date.now() + 1).toISOString() },
      { db },
    ).id;
    setPinnedTake(shot.id, remove, db);

    // The pinned take is refused on its own; the still in the same selection still goes.
    const first = await projectOp(project.id, "delete_media", { media_ids: [image.id, remove] });
    expect(first.result).toMatchObject({ deleted: 1, refused: 1 });
    expect(first.result.results[1]).toMatchObject({ deleted: false, reason: expect.stringContaining("Unpin") });
    expect(imageOf(project.id, image.id, db)).toBeUndefined();
    expect(generationOf(project.id, remove, db)).toBeDefined();

    await projectOp(project.id, "pin_take", { shot_id: shot.id, take_id: null });
    expect((await projectOp(project.id, "delete_media", { media_ids: [remove] })).result).toMatchObject({ deleted: 1 });
    const after = getShot(shot.id, db)!;
    expect({ status: after.status, pinned_take_id: after.pinned_take_id }).toEqual({ status: "done", pinned_take_id: null });
  });
});
