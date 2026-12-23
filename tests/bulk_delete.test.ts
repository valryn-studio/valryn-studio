import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import crypto from "crypto";
import { migrate } from "../src/server/db/migrate";
import { createProject, imageOf, writeProjectMedia } from "./helpers/project";
import { projectModel } from "../src/server/project-fs/model";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { createAsset } = await import("../src/server/project/assets");
const { deleteMediaBatch } = await import("../src/server/ops/lib/selections");

/* delete_media with media_ids: the app's bulk delete of selected stills. */
describe("bulk delete of selected images", () => {
  let projectId: string;
  let otherProjectId: string;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    projectId = createProject({ name: "Bulk Delete Project" }, db).id;
    otherProjectId = createProject({ name: "Other Project" }, db).id;
  });

  afterEach(() => db.close());

  const addImage = (project: string, assetId: string | null = null) => {
    const folder = assetId
      ? `${projectModel(project, db)!.assets.find((asset) => asset.id === assetId)!.folder}/images`
      : "unassigned/images";
    return writeProjectMedia(project, `${folder}/${crypto.randomUUID().slice(0, 8)}.png`, { origin: "imported" }, { db }).id;
  };
  const imagesOf = (project: string) => projectModel(project, db)!.images.map((image) => image.id);

  it("trashes the chosen assigned and unassigned stills of this project, and refuses another project's", async () => {
    const charAsset = createAsset({ project_id: projectId, kind: "character", name: "Alice" }, db);
    const assignedImg = addImage(projectId, charAsset.id);
    const unassignedImg1 = addImage(projectId, null);
    const unassignedImg2 = addImage(projectId, null);
    const unassignedImg3 = addImage(projectId, null);
    const otherUnassignedImg = addImage(otherProjectId, null);

    const result = await deleteMediaBatch(projectId, [unassignedImg1, unassignedImg2, assignedImg, otherUnassignedImg], db);
    expect(result).toMatchObject({ deleted: 3, refused: 1 });
    expect(result.results.find((item) => item.media_id === otherUnassignedImg)).toMatchObject({ deleted: false });

    const remainingIds = imagesOf(projectId);
    expect(remainingIds).toEqual([unassignedImg3]);
    expect(imageOf(otherProjectId, otherUnassignedImg, db)).toBeTruthy();
  });

  it("refuses a still a shot's conditioning names, and trashes the rest of the selection", async () => {
    const charAsset = createAsset({ project_id: projectId, kind: "character", name: "Alice" }, db);
    const kept = writeProjectMedia(projectId, "unassigned/images/start.png", { origin: "imported" }, { db });
    const gone = addImage(projectId, charAsset.id);
    const { createScene } = await import("../src/server/project/scenes");
    const { createShot, updateShot } = await import("../src/server/project/shots");
    const scene = createScene(projectId, "Scene 1", undefined, null, db);
    const shot = createShot({ project_id: projectId, scene_id: scene.id, mode: "I2VA" }, db);
    updateShot(shot.id, { intent: { action: "x", frame_anchors: { start: kept.stored } } as any }, db);

    const result = await deleteMediaBatch(projectId, [kept.id, gone], db);
    expect(result).toMatchObject({ deleted: 1, refused: 1 });
    expect(result.results.find((item) => item.media_id === kept.id)).toMatchObject({
      deleted: false,
      reason: expect.stringContaining("conditioning"),
    });
    expect(imagesOf(projectId)).toEqual([kept.id]);
  });

  it("a dry run reports what a real call would trash and refuse, and moves nothing", async () => {
    const charAsset = createAsset({ project_id: projectId, kind: "character", name: "Alice" }, db);
    const kept = writeProjectMedia(projectId, "unassigned/images/start.png", { origin: "imported" }, { db });
    const gone = addImage(projectId, charAsset.id);
    const { createScene } = await import("../src/server/project/scenes");
    const { createShot, updateShot } = await import("../src/server/project/shots");
    const scene = createScene(projectId, "Scene 1", undefined, null, db);
    const shot = createShot({ project_id: projectId, scene_id: scene.id, mode: "I2VA" }, db);
    updateShot(shot.id, { intent: { action: "x", frame_anchors: { start: kept.stored } } as any }, db);
    const before = imagesOf(projectId).sort();

    const preview = await deleteMediaBatch(projectId, [kept.id, gone, "missing.png"], db, { dryRun: true });
    expect(preview).toMatchObject({ dry_run: true, would_delete: 1, refused: 2 });
    expect(preview.results.find((item) => item.media_id === gone)).toMatchObject({ would_delete: true });
    expect(preview.results.find((item) => item.media_id === kept.id)).toMatchObject({
      would_delete: false,
      reason: expect.stringContaining("conditioning"),
    });
    expect(preview.results.every((item) => !("deleted" in item) && !("destination" in item))).toBe(true);
    expect(imagesOf(projectId).sort()).toEqual(before);

    // The real call does exactly what the dry run said.
    const result = await deleteMediaBatch(projectId, [kept.id, gone, "missing.png"], db);
    expect(result).toMatchObject({ deleted: 1, refused: 2 });
    expect(imagesOf(projectId)).toEqual([kept.id]);
  });
});
