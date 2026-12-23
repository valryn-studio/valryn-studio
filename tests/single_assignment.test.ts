import { createScene } from "../src/server/project/scenes";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, generationOf, projectRoot, stageFile, writeProjectMedia, trashFile } from "./helpers/project";
import fs from "node:fs";
import path from "node:path";
import { createAsset, createAssetImage } from "../src/server/project/assets";
import { listProjectImages } from "../src/server/project/media-library";
import { attachAssetToShot, createShot, detachAssetFromShot, getShot, setPinnedTake } from "../src/server/project/shots";
import { listProjectVideos } from "../src/server/project/media-library";
import { formatShotIdentifier, formatTakeIdentifier } from "../components/ui/identifiers";

/**
 * Images and videos live in folders; adding one never evicts another.
 *
 * Every assertion here covers something the suite was green through. The rules
 * were implemented and documented; nothing checked that a shot still pointed at
 * a picture that existed, that the repair migration ever ran, or that a shot
 * with no take stopped calling itself done.
 */
function seed(db: Database.Database) {
  const project = createProject({ name: "Single Assignment" }, db);
  // Creating a shot must never require creating a scene first, so every project
  // arrives with one. Using it keeps the act numbering in these fixtures honest.
  const scene = { id: createScene(project.id, "Scene 1", undefined, null, db).id } as { id: string };
  const shot = createShot({ project_id: project.id, scene_id: scene.id }, db);
  return { projectId: project.id, sceneId: scene.id, shotId: shot.id };
}

/** An unassigned video in the project folder; newer calls are newer takes. */
let clock = Date.parse("2026-01-01T00:00:00.000Z");
function addTake(db: Database.Database, projectId: string, name: string) {
  clock += 1000;
  return writeProjectMedia(projectId, `unassigned/videos/${name}.mp4`, { created_at: new Date(clock).toISOString() }, { db }).id;
}

describe("asset image folders", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  it("keeps an explicit shot attachment on its image when another is generated", () => {
    const { projectId, shotId } = seed(db);
    const location = createAsset({ project_id: projectId, kind: "location", name: "The Vault" }, db);

    const first = createAssetImage(
      { asset_id: location.id, role: "view", file_path: stageFile(projectId, "vault_v1.jpg"), source: "generation" },
      db,
    );
    attachAssetToShot(shotId, location.id, { assetImageId: first.id }, db);

    // Another render joins the location folder; it does not replace the first.
    const second = createAssetImage(
      { asset_id: location.id, role: "view", file_path: stageFile(projectId, "vault_v2.jpg"), source: "generation" },
      db,
    );

    const attachments = getShot(shotId, db)!.attached_assets;
    expect(attachments).toHaveLength(1);

    /*
      The failure this catches is invisible on screen: the card shows the new
      picture while the emitted prompt still resolves the old one, because the
      attachment kept naming a row that had just left the asset.
    */
    expect(attachments[0].asset_image_id).toBe(first.id);
    expect(attachments[0].image_path).toBe(first.file_path);
    expect(attachments[0].image_count).toBe(1);

    expect(
      listProjectImages(projectId, "location", db)
        .map((i) => i.id)
        .sort(),
    ).toEqual([first.id, second.id].sort());
  });

  it("keeps several images with the same character framing", () => {
    const { projectId } = seed(db);
    const elaine = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);

    const face1 = createAssetImage({ asset_id: elaine.id, role: "face", file_path: stageFile(projectId, "face1.jpg") }, db);
    const body = createAssetImage({ asset_id: elaine.id, role: "body", file_path: stageFile(projectId, "body.jpg") }, db);
    const face2 = createAssetImage({ asset_id: elaine.id, role: "face", file_path: stageFile(projectId, "face2.jpg") }, db);

    const assigned = listProjectImages(projectId, "character", db).filter((i) => i.asset_id === elaine.id);
    expect(assigned.map((i) => i.id).sort()).toEqual([face1.id, body.id, face2.id].sort());

    const unassigned = listProjectImages(projectId, "unassigned", db);
    expect(unassigned).toHaveLength(0);
  });

  it("keeps framing metadata on every image in the folder", () => {
    const { projectId } = seed(db);
    const elaine = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    createAssetImage({ asset_id: elaine.id, role: "face", file_path: stageFile(projectId, "f1.jpg") }, db);
    createAssetImage({ asset_id: elaine.id, role: "face", file_path: stageFile(projectId, "f2.jpg") }, db);

    /*
      The superseded portrait is still a portrait. Resetting its role to 'view'
      on the way out meant re-filing it later could not restore what it was.
    */
    const assigned = listProjectImages(projectId, "character", db);
    expect(assigned).toHaveLength(2);
    expect(assigned.every((image) => image.role === "face")).toBe(true);
  });
});

describe("attachments are keyed by the picture, not the slot", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  it("holds two framings of one character at once", () => {
    const { projectId, shotId } = seed(db);
    const elaine = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    const face = createAssetImage({ asset_id: elaine.id, role: "face", file_path: stageFile(projectId, "f.jpg") }, db);
    const body = createAssetImage({ asset_id: elaine.id, role: "body", file_path: stageFile(projectId, "b.jpg") }, db);

    attachAssetToShot(shotId, elaine.id, { assetImageId: face.id }, db);
    attachAssetToShot(shotId, elaine.id, { assetImageId: body.id }, db);

    const attachments = getShot(shotId, db)!.attached_assets;
    expect(attachments.map((a) => a.asset_image_id).sort()).toEqual([body.id, face.id].sort());
    expect(attachments.map((a) => a.role).sort()).toEqual(["body", "face"]);
  });

  it("does not lose another asset's reference when one framing is detached", () => {
    const { projectId, shotId } = seed(db);
    const elaine = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    const vault = createAsset({ project_id: projectId, kind: "location", name: "The Vault" }, db);

    const face = createAssetImage({ asset_id: elaine.id, role: "face", file_path: stageFile(projectId, "f.jpg") }, db);
    createAssetImage({ asset_id: elaine.id, role: "body", file_path: stageFile(projectId, "b.jpg") }, db);
    createAssetImage({ asset_id: vault.id, role: "view", file_path: stageFile(projectId, "v.jpg") }, db);

    // The character is attached whole; the location has its own row.
    attachAssetToShot(shotId, elaine.id, {}, db);
    attachAssetToShot(shotId, vault.id, {}, db);

    /*
      Detaching one framing expands the whole-asset row into its survivors. The
      expansion used to continue numbering from the old row's slot, which
      collided with the location's row — and the INSERT OR IGNORE that resolved
      the collision dropped the reference without a word.
    */
    detachAssetFromShot(shotId, elaine.id, face.id, db);

    const attachments = getShot(shotId, db)!.attached_assets;
    expect(attachments.map((a) => a.asset_id)).toContain(vault.id);
    expect(attachments.filter((a) => a.asset_id === elaine.id).map((a) => a.role)).toEqual(["body"]);
  });

  it("resolves a whole-asset attachment in framing order, identity first", () => {
    const { projectId, shotId } = seed(db);
    const elaine = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);

    // Inserted out of order on purpose: the order that matters is the framing's.
    createAssetImage({ asset_id: elaine.id, role: "full", file_path: stageFile(projectId, "full.jpg") }, db);
    createAssetImage({ asset_id: elaine.id, role: "face", file_path: stageFile(projectId, "face.jpg") }, db);
    createAssetImage({ asset_id: elaine.id, role: "body", file_path: stageFile(projectId, "body.jpg") }, db);

    attachAssetToShot(shotId, elaine.id, {}, db);

    const attachment = getShot(shotId, db)!.attached_assets[0];
    expect(attachment.all_images.map((i) => i.role)).toEqual(["face", "body", "full"]);
  });
});

describe("a shot with no take is not done", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  it("returns the shot to ready when its take is trashed", () => {
    const { projectId, shotId } = seed(db);
    const take = addTake(db, projectId, "gen-1");

    setPinnedTake(shotId, take, db);
    expect(getShot(shotId, db)!.status).toBe("done");

    /*
      Trash is the way a shot loses its take — there is no unassign —
      so it is the one place that has to put the status back.
    */
    expect(trashFile(take, projectId, db)).toBe(true);

    const shot = getShot(shotId, db)!;
    expect(shot.pinned_take_id).toBeNull();
    expect(shot.status).toBe("ready");
  });

  it("deletes a take immediately because OS Trash owns restoration", () => {
    const { projectId, shotId } = seed(db);
    const take = addTake(db, projectId, "gen-1");
    setPinnedTake(shotId, take, db);

    expect(trashFile(take, projectId, db)).toBe(true);
    expect(getShot(shotId, db)!.status).toBe("ready");

    expect(generationOf(projectId, take, db)).toBeUndefined();
  });

  it("numbers an added take after the highest take, never in a gap a deleted one left", () => {
    const { projectId, shotId } = seed(db);
    const takes = ["gen-1", "gen-2", "gen-3"].map((name) => addTake(db, projectId, name));
    for (const take of takes) setPinnedTake(shotId, take, db);
    expect(trashFile(takes[1], projectId, db)).toBe(true);
    const added = addTake(db, projectId, "gen-4");
    setPinnedTake(shotId, added, db);
    expect(generationOf(projectId, added, db)?.file_path).toMatch(/\/takes\/take-04\.mp4$/);
  });

  it("keeps every version on the shot and moves only what is in scene", () => {
    const { projectId, shotId } = seed(db);
    const first = addTake(db, projectId, "gen-1");
    const second = addTake(db, projectId, "gen-2");

    setPinnedTake(shotId, first, db);
    setPinnedTake(shotId, second, db);

    expect(generationOf(projectId, first, db)?.shot_id).toBe(shotId);
    expect(generationOf(projectId, second, db)?.shot_id).toBe(shotId);
    expect(getShot(shotId, db)!.pinned_take_id).toBe(second);
  });
});

/**
 * A shot's number is its rank, not its `order_index`.
 *
 * `order_index` only has to sort. Import writes it 1-based and the add path
 * writes it 0-based, so `order_index + 1` announced "Act 8" on the last of seven
 * acts — on every take badge — while the scene list, numbering by position,
 * called that same scene 07. Two numbers for one thing, and the wrong one on the
 * artefact that cost money to render.
 */
describe("acts and shots are numbered by position", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });
  afterEach(() => db.close());

  it("numbers from 1 regardless of the numbers the folders happen to carry", () => {
    const project = createProject({ name: "Imported" }, db);
    // Folder numbers only sort; gaps are what a hand-edited or reordered folder leaves.
    const root = projectRoot(project.id, db);
    const write = (relative: string, value: object) => {
      fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      fs.writeFileSync(path.join(root, relative), JSON.stringify(value));
    };
    for (const [folder, id, name] of [
      ["02-a", crypto.randomUUID(), "Act 1"],
      ["05-b", crypto.randomUUID(), "Act 2"],
      ["09-c", crypto.randomUUID(), "Act 3"],
    ]) {
      write(`scenes/${folder}/scene.json`, { id, name });
    }
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    write("scenes/09-c/shots/03-a/shot.json", { id: a, duration_s: 5 });
    write("scenes/09-c/shots/07-b/shot.json", { id: b, duration_s: 5 });

    const last = getShot(b, db)!;
    // Three acts, so the last one is Act 3 — not Act 9.
    expect(last.scene_number).toBe(3);
    expect(last.shot_number).toBe(2);

    const first = getShot(a, db)!;
    expect(first.shot_number).toBe(1);
  });

  it("gives a take the same number as the shot it belongs to", () => {
    const { projectId, shotId } = seed(db);
    const take = addTake(db, projectId, "gen-1");
    setPinnedTake(shotId, take, db);

    const shot = getShot(shotId, db)!;
    const [video] = listProjectVideos(projectId, "all", db);

    expect(video.scene_number).toBe(shot.scene_number);
    expect(video.shot_number).toBe(shot.shot_number);
    expect(formatTakeIdentifier(video)).toBe(formatShotIdentifier(shot));
    expect(formatTakeIdentifier(video)).toBe("Scene 1 - Shot 1");
  });

  it("reads a take with no shot as unassigned", () => {
    const { projectId } = seed(db);
    addTake(db, projectId, "loose");

    const [video] = listProjectVideos(projectId, "unassigned", db);
    expect(formatTakeIdentifier(video)).toBe("Unassigned");
  });
});
