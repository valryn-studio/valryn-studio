import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, stageFile, writeProjectMedia } from "./helpers/project";
import { createScene } from "../src/server/db/accessors/scenes";
import {
  createShot,
  getShot,
  attachReferenceToShot,
  detachReferenceFromShot,
  listShotReferences,
  attachAssetToShot,
} from "../src/server/db/accessors/shots";
import { createAsset, createAssetImage } from "../src/server/db/accessors/assets";

let db: Database.Database;

vi.mock("../src/server/db/connection", () => ({
  getDb: () => db,
}));

const { DELETE: deleteShotReference } = await import("../app/api/projects/[id]/shots/[shotId]/references/route");
const { DELETE: deleteShotAsset } = await import("../app/api/projects/[id]/shots/[shotId]/assets/route");

describe("shot reference detachment and API routing", () => {
  let project: any;
  let scene: any;
  let shot: any;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);

    project = createProject({ name: "Reference Test Film" }, db);
    scene = createScene(project.id, "Scene 1", undefined, null, db);
    shot = createShot(
      {
        project_id: project.id,
        scene_id: scene.id,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "Character cuts DNA" },
      },
      db
    );
  });

  afterEach(() => {
    db.close();
  });

  it("detaches reference by ref_id alone when file_path is different", () => {
    const video = writeProjectMedia(project.id, "unassigned/videos/video-take.mp4", {}, { db });
    attachReferenceToShot(shot.id, { ref_kind: "video", ref_id: video.id, file_path: video.stored, label: "Take 1" }, db);

    expect(listShotReferences(shot.id, db)).toHaveLength(1);

    // Detach by ref_id alone
    detachReferenceFromShot(shot.id, video.id, null, db);
    expect(listShotReferences(shot.id, db)).toHaveLength(0);
  });

  it("detaches reference by file_path alone", () => {
    const image = writeProjectMedia(project.id, "unassigned/images/concept-image.png", {}, { db });
    const filePath = image.stored;
    attachReferenceToShot(shot.id, { ref_kind: "image", ref_id: image.id, file_path: filePath, label: "Concept" }, db);

    expect(listShotReferences(shot.id, db)).toHaveLength(1);

    // Detach by file_path alone
    detachReferenceFromShot(shot.id, filePath, null, db);
    expect(listShotReferences(shot.id, db)).toHaveLength(0);
  });

  it("DELETE route detaches when refId is sent as filePath parameter (the client bug reproduction)", async () => {
    const video = writeProjectMedia(project.id, "unassigned/videos/take-01.mp4", {}, { db });
    const videoRefId = video.id;
    const videoFilePath = video.stored;

    attachReferenceToShot(
      shot.id,
      {
        ref_kind: "video",
        ref_id: videoRefId,
        file_path: videoFilePath,
        label: "04b",
      },
      db
    );

    expect(listShotReferences(shot.id, db)).toHaveLength(1);

    // In the old code, CreateBar passed ref.refId into ?filePath=
    const req = new Request(`http://localhost/api/projects/${project.id}/shots/${shot.id}/references?filePath=${videoRefId}`, {
      method: "DELETE",
    });

    const res = await deleteShotReference(req, {
      params: Promise.resolve({ id: project.id, shotId: shot.id }),
    });

    expect(res.status).toBe(200);
    expect(listShotReferences(shot.id, db)).toHaveLength(0);
  });

  it("DELETE route detaches when refId is sent as dedicated refId parameter", async () => {
    const image = writeProjectMedia(project.id, "unassigned/images/ref_a33c7312.png", {}, { db });
    const imageRefId = image.id;
    const imageFilePath = image.stored;

    attachReferenceToShot(
      shot.id,
      {
        ref_kind: "image",
        ref_id: imageRefId,
        file_path: imageFilePath,
        label: "DNA Reference",
      },
      db
    );

    expect(listShotReferences(shot.id, db)).toHaveLength(1);

    const req = new Request(
      `http://localhost/api/projects/${project.id}/shots/${shot.id}/references?filePath=${encodeURIComponent(imageFilePath)}&refId=${imageRefId}`,
      {
        method: "DELETE",
      }
    );

    const res = await deleteShotReference(req, {
      params: Promise.resolve({ id: project.id, shotId: shot.id }),
    });

    expect(res.status).toBe(200);
    expect(listShotReferences(shot.id, db)).toHaveLength(0);
  });

  it("DELETE asset route resolves image by file_path if assetImageId is a path", async () => {
    const asset = createAsset({ project_id: project.id, kind: "character", name: "Scientist" }, db);
    const image = createAssetImage(
      {
        asset_id: asset.id,
        role: "view",
        file_path: stageFile(project.id, "scientist.png"),
      },
      db
    );
    const stillPath = image.file_path;

    attachAssetToShot(shot.id, asset.id, { assetImageId: image.id }, db);
    expect(getShot(shot.id, db)?.attached_assets).toHaveLength(1);

    // Call DELETE with filePath instead of UUID
    const req = new Request(
      `http://localhost/api/projects/${project.id}/shots/${shot.id}/assets?assetId=${asset.id}&assetImageId=${encodeURIComponent(stillPath)}`,
      {
        method: "DELETE",
      }
    );

    const res = await deleteShotAsset(req, {
      params: Promise.resolve({ id: project.id, shotId: shot.id }),
    });

    expect(res.status).toBe(200);
    expect(getShot(shot.id, db)?.attached_assets).toHaveLength(0);
  });

  it("detaching one reference leaves the others in order", () => {
    const refs = ["a.png", "b.png", "c.png"].map((name) => writeProjectMedia(project.id, `unassigned/images/${name}`, {}, { db }));
    for (const ref of refs) attachReferenceToShot(shot.id, { ref_kind: "image", ref_id: ref.id, file_path: ref.stored }, db);

    detachReferenceFromShot(shot.id, refs[1].stored, null, db);

    expect(listShotReferences(shot.id, db).map((ref) => ref.file_path)).toEqual([refs[0].stored, refs[2].stored]);
  });
});

