import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

/**
 * A still and its sidecar are deleted together, or not at all.
 *
 * The failure mode is not a leak - it is the worst of both: the record gone and
 * the bytes kept. So a file the OS refuses to take must stop the delete and stay
 * listed, and a still of another project is never deleted through this one.
 */

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

/** Whether the OS backend is currently pretending it cannot take a file. */
let trashRefuses = false;

vi.mock("../src/server/media/system-trash", async () => {
  const nodeFs = await import("fs");
  return {
    moveManyToSystemTrash: (paths: string[]) => {
      if (trashRefuses) return paths.filter((p) => nodeFs.existsSync(p));
      for (const p of paths) nodeFs.rmSync(p, { force: true, recursive: true });
      return paths.filter((p) => nodeFs.existsSync(p));
    },
  };
});

const { migrate } = await import("../src/server/db/migrate");
const { createProject, imageOf, projectRoot, writeProjectMedia } = await import("./helpers/project");
const { deleteMediaBatch } = await import("../src/server/ops/lib/selections");
const { writeAsset, writeScene, writeShot, readProjectJson } = await import("./helpers/project");
const { createAsset, deleteAsset, deleteAssetImage } = await import("../src/server/project/assets");
const { projectModel } = await import("../src/server/project-fs/model");

describe("deleting a still never loses its record while keeping the file", () => {
  let projectId: string;
  let otherProjectId: string;

  const addImage = (project: string, assetId: string | null) => {
    const folder = assetId
      ? `${projectModel(project, db)!.assets.find((asset) => asset.id === assetId)!.folder}/images`
      : "unassigned/images";
    const written = writeProjectMedia(project, `${folder}/${crypto.randomUUID().slice(0, 8)}.png`, {}, { db });
    return { ...written, absolute: path.join(projectRoot(project, db), ...written.path.split("/")) };
  };

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    projectId = createProject({ name: "Trash Guard" }, db).id;
    otherProjectId = createProject({ name: "Someone Else" }, db).id;
    trashRefuses = false;
  });

  afterEach(() => {
    trashRefuses = false;
    db.close();
  });

  it("keeps the still and its sidecar when the operating system refuses the file", () => {
    const asset = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    const image = addImage(projectId, asset.id);

    trashRefuses = true;
    expect(() => deleteAssetImage(image.id, projectId, db)).toThrow(/Trash/i);

    // Both survive together: the still is listed under its own id, beside its sidecar.
    expect(imageOf(projectId, image.id, db)).toBeTruthy();
    expect(fs.existsSync(image.absolute)).toBe(true);
  });

  it("removes the still and its sidecar together when the trash accepts it", () => {
    const asset = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    const image = addImage(projectId, asset.id);

    expect(deleteAssetImage(image.id, projectId, db)).toBe(true);
    expect(imageOf(projectId, image.id, db)).toBeFalsy();
    expect(fs.existsSync(image.absolute)).toBe(false);
    expect(fs.existsSync(image.absolute.replace(/\.png$/, ".json"))).toBe(false);
  });

  it("refuses a still that belongs to another project", () => {
    const theirs = addImage(otherProjectId, null);

    expect(deleteAssetImage(theirs.id, projectId, db)).toBe(false);
    expect(imageOf(otherProjectId, theirs.id, db)).toBeTruthy();
  });

  it("applies the same rule to a bulk removal, reporting each still the Trash kept", async () => {
    const asset = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    const a = addImage(projectId, asset.id);
    const b = addImage(projectId, null);

    trashRefuses = true;
    expect(await deleteMediaBatch(projectId, [a.id, b.id], db)).toMatchObject({ deleted: 0, refused: 2 });
    expect(projectModel(projectId, db)!.images).toHaveLength(2);

    trashRefuses = false;
    expect(await deleteMediaBatch(projectId, [a.id, b.id], db)).toMatchObject({ deleted: 2, refused: 0 });
    expect(projectModel(projectId, db)!.images).toHaveLength(0);
  });

  it("keeps the shots and scenes that name an asset when the Trash refuses its folder", () => {
    const place = writeAsset(projectId, "location", "Harbor", {}, db);
    const still = writeProjectMedia(projectId, `${place.folder}/images/view-01.png`, {}, { db });
    const scene = writeScene(projectId, "Dock", { location: "Harbor" }, db);
    const shot = writeShot(
      projectId,
      scene.folder,
      { cast: { locations: ["Harbor"] }, conditioning: { mode: "start", start: still.path } },
      db,
    );

    trashRefuses = true;
    expect(() => deleteAsset(place.id, projectId, db)).toThrow(/Trash/i);
    expect(readProjectJson(projectId, `${shot.folder}/shot.json`, db)).toMatchObject({
      cast: { locations: ["Harbor"] },
      conditioning: { mode: "start", start: still.path },
    });
    expect(readProjectJson(projectId, `${scene.folder}/scene.json`, db).location).toBe("Harbor");
  });

  it("refuses delete_asset while a shot's conditioning names a still in the asset's folder", async () => {
    const { deleteAssetFolder } = await import("../src/server/ops/lib/selections");
    const place = writeAsset(projectId, "location", "Harbor", {}, db);
    const still = writeProjectMedia(projectId, `${place.folder}/images/view-01.png`, {}, { db });
    const scene = writeScene(projectId, "Dock", {}, db);
    const shot = writeShot(projectId, scene.folder, { conditioning: { mode: "start", start: still.path } }, db);

    await expect(deleteAssetFolder(projectId, place.id, db)).rejects.toThrow(/still used by/);
    expect(readProjectJson(projectId, `${shot.folder}/shot.json`, db).conditioning).toEqual({ mode: "start", start: still.path });
  });
});
