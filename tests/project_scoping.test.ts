import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { addUnassignedVideo, createProject, generationOf, imageOf, stageFile, writeProjectMedia } from "./helpers/project";
import { createScene } from "../src/server/db/accessors/scenes";
import { createAsset, createAssetImage } from "../src/server/db/accessors/assets";
import { createShot, getShot } from "../src/server/db/accessors/shots";

/**
 * A route scoped by /api/projects/[id] must actually use that id.
 *
 * The ids come out of a request body or a query string, which makes them user
 * input; the project in the URL is the only thing that says which film they are
 * allowed to name. Without the check, a take from one project could be assigned
 * onto a shot in another, and a shot could be handed a reference belonging to a
 * different film — which quietly breaks the rule that projects import from each
 * other by copy and never share.
 */

let db: Database.Database;

vi.mock("../src/server/db/connection", () => ({
  getDb: () => db,
}));

// Imported after the mock so the routes resolve to the in-memory database.
const { PATCH: patchVideos } = await import("../app/api/projects/[id]/videos/route");
const { POST: attachAsset, DELETE: detachAsset } = await import(
  "../app/api/projects/[id]/shots/[shotId]/assets/route"
);

function seedFilm(name: string) {
  const project = createProject({ name }, db);
  const scene = createScene(project.id, "Act 1", undefined, null, db);
  const shot = createShot({ project_id: project.id, scene_id: scene.id }, db);
  return { projectId: project.id, shotId: shot.id };
}

function addTake(projectId: string) {
  return addUnassignedVideo(projectId, db);
}

describe("takes cannot be assigned across projects", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  it("refuses a take that belongs to another project", async () => {
    const mine = seedFilm("Mine");
    const theirs = seedFilm("Theirs");
    const theirTake = addTake(theirs.projectId);

    const res = await patchVideos(
      new Request("http://localhost/api/projects/x/videos", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: theirTake, shotId: mine.shotId }),
      }),
      { params: Promise.resolve({ id: mine.projectId }) }
    );

    expect(res.status).toBe(404);
    expect(getShot(mine.shotId, db)!.pinned_take_id).toBeNull();
  });

  it("refuses a shot that belongs to another project", async () => {
    const mine = seedFilm("Mine");
    const theirs = seedFilm("Theirs");
    const myTake = addTake(mine.projectId);

    const res = await patchVideos(
      new Request("http://localhost/api/projects/x/videos", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: myTake, shotId: theirs.shotId }),
      }),
      { params: Promise.resolve({ id: mine.projectId }) }
    );

    expect(res.status).toBe(404);
    expect(getShot(theirs.shotId, db)!.pinned_take_id).toBeNull();
  });

  it("assigns a take inside its own project", async () => {
    const mine = seedFilm("Mine");
    const myTake = addTake(mine.projectId);

    const res = await patchVideos(
      new Request("http://localhost/api/projects/x/videos", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: myTake, shotId: mine.shotId }),
      }),
      { params: Promise.resolve({ id: mine.projectId }) }
    );

    expect(res.status).toBe(200);
    expect(generationOf(mine.projectId, myTake, db)).toMatchObject({ shot_id: mine.shotId });
    expect(getShot(mine.shotId, db)!.pinned_take_id).toBeNull();
  });

  it("refuses to assign a still where a video take belongs", async () => {
    const mine = seedFilm("Mine");
    const still = writeProjectMedia(mine.projectId, "unassigned/images/still.jpg", {}, { db }).id;

    const res = await patchVideos(
      new Request("http://localhost/api/projects/x/videos", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: still, shotId: mine.shotId }),
      }),
      { params: Promise.resolve({ id: mine.projectId }) }
    );

    // A still is not a take: it is not among the project's videos at all.
    expect(res.status).toBe(404);
    expect(imageOf(mine.projectId, still, db)?.asset_id).toBeNull();
  });
});

describe("references cannot be attached across projects", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  it("refuses an asset from another project", async () => {
    const mine = seedFilm("Mine");
    const theirs = seedFilm("Theirs");
    const theirAsset = createAsset(
      { project_id: theirs.projectId, kind: "character", name: "Elaine" },
      db
    );

    const res = await attachAsset(
      new Request("http://localhost/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ asset_id: theirAsset.id }),
      }),
      { params: Promise.resolve({ id: mine.projectId, shotId: mine.shotId }) }
    );

    expect(res.status).toBe(404);
    expect(getShot(mine.shotId, db)!.attached_assets).toHaveLength(0);
  });

  it("refuses a still belonging to a different asset", async () => {
    const mine = seedFilm("Mine");
    const elaine = createAsset({ project_id: mine.projectId, kind: "character", name: "Elaine" }, db);
    const vault = createAsset({ project_id: mine.projectId, kind: "location", name: "The Vault" }, db);
    const vaultPlate = createAssetImage(
      { asset_id: vault.id, role: "view", file_path: stageFile(mine.projectId, "v.jpg") },
      db
    );

    const res = await attachAsset(
      new Request("http://localhost/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ asset_id: elaine.id, asset_image_id: vaultPlate.id }),
      }),
      { params: Promise.resolve({ id: mine.projectId, shotId: mine.shotId }) }
    );

    expect(res.status).toBe(400);
    expect(getShot(mine.shotId, db)!.attached_assets).toHaveLength(0);
  });

  it("attaches and detaches a still inside its own project", async () => {
    const mine = seedFilm("Mine");
    const elaine = createAsset({ project_id: mine.projectId, kind: "character", name: "Elaine" }, db);
    const portrait = createAssetImage(
      { asset_id: elaine.id, role: "face", file_path: stageFile(mine.projectId, "f.jpg") },
      db
    );

    const attached = await attachAsset(
      new Request("http://localhost/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ asset_id: elaine.id, asset_image_id: portrait.id }),
      }),
      { params: Promise.resolve({ id: mine.projectId, shotId: mine.shotId }) }
    );
    expect(attached.status).toBe(200);
    expect(getShot(mine.shotId, db)!.attached_assets).toHaveLength(1);

    const detached = await detachAsset(
      new Request(
        `http://localhost/x?assetId=${elaine.id}&assetImageId=${portrait.id}`,
        { method: "DELETE" }
      ),
      { params: Promise.resolve({ id: mine.projectId, shotId: mine.shotId }) }
    );
    expect(detached.status).toBe(200);
    expect(getShot(mine.shotId, db)!.attached_assets).toHaveLength(0);
  });
});

/**
 * Assignment is a pull from the destination, and there is exactly one of them.
 *
 * The old flow had four verbs across two screens — assign from the library,
 * change from the library, unassign from a card, unassign from a lightbox — and
 * they answered the same question in opposite directions, so "how do I file
 * this" depended on which screen you happened to be on. One verb now: open the
 * thing that should own it and choose an unassigned item. What leaves a slot
 * leaves it because something else arrived.
 */
const { PATCH: patchImages } = await import("../app/api/projects/[id]/images/route");

describe("only an unassigned image can be assigned", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  const patch = (projectId: string, body: unknown) =>
    patchImages(
      new Request("http://localhost/x", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: projectId }) }
    );

  it("refuses an image that already belongs to another asset", async () => {
    const { projectId } = seedFilm("Mine");
    const vault = createAsset({ project_id: projectId, kind: "location", name: "The Vault" }, db);
    const shelf = createAsset({ project_id: projectId, kind: "location", name: "The Shelf" }, db);
    const plate = createAssetImage(
      { asset_id: vault.id, role: "view", file_path: stageFile(projectId, "v.jpg") },
      db
    );

    const res = await patch(projectId, { imageId: plate.id, assetId: shelf.id });

    expect(res.status).toBe(409);
    // Neither slot moved: the vault keeps it, the shelf stays empty.
    expect(imageOf(projectId, plate.id, db)?.asset_id).toBe(vault.id);
  });

  it("assigns an unassigned image without evicting the folder's existing image", async () => {
    const { projectId } = seedFilm("Mine");
    const vault = createAsset({ project_id: projectId, kind: "location", name: "The Vault" }, db);
    const held = createAssetImage(
      { asset_id: vault.id, role: "view", file_path: stageFile(projectId, "old.jpg") },
      db
    );
    const loose = createAssetImage(
      { project_id: projectId, asset_id: null, role: "view", file_path: stageFile(projectId, "new.jpg") },
      db
    );

    const res = await patch(projectId, { imageId: loose.id, assetId: vault.id });
    expect(res.status).toBe(200);

    expect(imageOf(projectId, loose.id, db)?.asset_id).toBe(vault.id);
    expect(imageOf(projectId, held.id, db)?.asset_id).toBe(vault.id);
  });

  it("keeps the existing image and its framing when another is filed", async () => {
    const { projectId } = seedFilm("Mine");
    const elaine = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    const portrait = createAssetImage(
      { asset_id: elaine.id, role: "face", file_path: stageFile(projectId, "p1.jpg") },
      db
    );
    const loose = createAssetImage(
      { project_id: projectId, asset_id: null, role: "face", file_path: stageFile(projectId, "p2.jpg") },
      db
    );

    await patch(projectId, { imageId: loose.id, assetId: elaine.id, role: "face" });

    const released = imageOf(projectId, portrait.id, db)!;
    expect(released.asset_id).toBe(elaine.id);
    expect(released.role).toBe("face");
  });

  it("lets an image be re-framed within the asset that already owns it", async () => {
    const { projectId } = seedFilm("Mine");
    const elaine = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    const img = createAssetImage(
      { asset_id: elaine.id, role: "face", file_path: stageFile(projectId, "p.jpg") },
      db
    );

    // Not a move, so not refused.
    const res = await patch(projectId, { imageId: img.id, assetId: elaine.id, role: "body" });
    expect(res.status).toBe(200);

    expect(imageOf(projectId, img.id, db)?.role).toBe("body");
  });

  it("refuses to unassign, because there is no unassign", async () => {
    const { projectId } = seedFilm("Mine");
    const vault = createAsset({ project_id: projectId, kind: "location", name: "The Vault" }, db);
    const plate = createAssetImage(
      { asset_id: vault.id, role: "view", file_path: stageFile(projectId, "v.jpg") },
      db
    );

    const res = await patch(projectId, { imageId: plate.id, assetId: null });
    expect(res.status).toBe(400);

    expect(imageOf(projectId, plate.id, db)?.asset_id).toBe(vault.id);
  });
});

describe("image mutations stay inside the URL project", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  const patch = (projectId: string, body: unknown) =>
    patchImages(
      new Request("http://localhost/x", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: projectId }) }
    );

  it("cannot favorite another project's image", async () => {
    const mine = seedFilm("Mine");
    const theirs = seedFilm("Theirs");
    const asset = createAsset({ project_id: theirs.projectId, kind: "location", name: "Elsewhere" }, db);
    const image = createAssetImage({
      asset_id: asset.id,
      file_path: stageFile(theirs.projectId, "elsewhere.jpg"),
      is_favorite: false,
    }, db);
    // A second still takes the favorite, so the first is not it.
    const other = createAssetImage({ asset_id: asset.id, file_path: stageFile(theirs.projectId, "other.jpg"), is_favorite: true }, db);

    const { projectOp } = await import("./helpers/api");
    const response = await projectOp(mine.projectId, "set_favorite", { media_id: image.id, favorite: true });
    expect(response.status).toBe(404);
    expect(imageOf(theirs.projectId, image.id, db)?.is_favorite).toBe(false);
    expect(imageOf(theirs.projectId, other.id, db)?.is_favorite).toBe(true);
  });

  it("cannot file another project's unassigned image", async () => {
    const mine = seedFilm("Mine");
    const theirs = seedFilm("Theirs");
    const destination = createAsset({ project_id: mine.projectId, kind: "location", name: "Mine" }, db);
    const image = createAssetImage({
      project_id: theirs.projectId,
      file_path: stageFile(theirs.projectId, "loose.jpg"),
    }, db);

    const response = await patch(mine.projectId, { imageId: image.id, assetId: destination.id });
    expect(response.status).toBe(404);
    expect(imageOf(theirs.projectId, image.id, db)?.asset_id).toBeNull();
  });
});

describe("only an unassigned take can be assigned", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  const assign = (projectId: string, body: unknown) =>
    patchVideos(
      new Request("http://localhost/x", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: projectId }) }
    );

  it("refuses a take that already belongs to another shot", async () => {
    const a = seedFilm("Mine");
    const other = createShot({ project_id: a.projectId, scene_id: getShot(a.shotId, db)!.scene_id }, db);
    const take = addTake(a.projectId);

    expect((await assign(a.projectId, { mediaId: take, shotId: a.shotId })).status).toBe(200);

    const res = await assign(a.projectId, { mediaId: take, shotId: other.id });
    expect(res.status).toBe(409);
    expect(generationOf(a.projectId, take, db)).toMatchObject({ shot_id: a.shotId });
    expect(getShot(other.id, db)!.pinned_take_id).toBeNull();
  });

  it("refuses to unassign, because there is no unassign", async () => {
    const a = seedFilm("Mine");
    const take = addTake(a.projectId);
    await assign(a.projectId, { mediaId: take, shotId: a.shotId });

    const res = await assign(a.projectId, { mediaId: take, shotId: null });
    expect(res.status).toBe(400);
    expect(generationOf(a.projectId, take, db)).toMatchObject({ shot_id: a.shotId });
  });
});
