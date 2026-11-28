import { createScene } from "../src/server/db/accessors/scenes";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, readProjectJson, stageFile } from "./helpers/project";
import { createAsset, createAssetImage, getAssetImages, setAssetFavoriteMedia } from "../src/server/db/accessors/assets";
import { attachAssetToShot, createShot, getShot } from "../src/server/db/accessors/shots";
import { resolveAssetsForShot } from "../src/server/prompt/snapshot";
import { projectModel } from "../src/server/project-fs/model";

let db: Database.Database;
let projectId: string;
let shotId: string;
let assetId: string;

vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

let clock = Date.parse("2026-01-01T00:00:00.000Z");

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  projectId = createProject({ name: "Stills" }, db).id;
  const sceneId = createScene(projectId, "Scene 1", undefined, null, db).id;
  shotId = createShot({ project_id: projectId, scene_id: sceneId }, db).id;
  assetId = createAsset({ project_id: projectId, kind: "character", name: "Mother" }, db).id;
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
});

/** A still filed into the asset, each one a second newer than the last. */
const still = (name: string) => {
  vi.useFakeTimers({ now: (clock += 1000), toFake: ["Date"] });
  try {
    return createAssetImage({ asset_id: assetId, role: "view", file_path: stageFile(projectId, `${name}.png`) }, db);
  } finally {
    vi.useRealTimers();
  }
};
const sent = () => resolveAssetsForShot(getShot(shotId, db)!, db)[0].images.map((image) => image.id);

describe("which still a whole-asset attachment sends", () => {
  it("sends only the favorite, not every still the asset owns", () => {
    still("old-grid");
    const replacement = still("new-row");
    setAssetFavoriteMedia(assetId, replacement.id, "image", true, db);
    attachAssetToShot(shotId, assetId, {}, db);
    expect(sent()).toEqual([replacement.id]);
  });

  it("falls back to the newest still when nothing is favorited, as an agent's render does", () => {
    const first = still("first");
    const second = still("second");
    setAssetFavoriteMedia(assetId, first.id, "image", false, db);
    attachAssetToShot(shotId, assetId, {}, db);
    expect(sent()).toEqual([second.id]);
  });

  it("leaves a still picked for the shot by id alone", () => {
    still("first");
    const picked = still("second");
    attachAssetToShot(shotId, assetId, { assetImageId: picked.id }, db);
    expect(sent()).toEqual([picked.id]);
  });
});

describe("automatic favorite", () => {
  const favorites = () => getAssetImages(assetId, db).filter((image) => image.is_favorite).map((image) => image.id);
  const favoriteFile = () => {
    const folder = projectModel(projectId, db)!.assets.find((asset) => asset.id === assetId)!.folder;
    return readProjectJson(projectId, `${folder}/character.json`, db).favorite;
  };

  it("favorites a new still only when the asset has no favorite", () => {
    const first = still("first");
    still("second");
    expect(favorites()).toEqual([first.id]);
    expect(favoriteFile()).toBe(first.file_path.split("/").slice(-2).join("/"));
  });

  it("lets the next still become the favorite after the user clears it", () => {
    const first = still("first");
    setAssetFavoriteMedia(assetId, first.id, "image", false, db);
    expect(favoriteFile()).toBeUndefined();
    const second = still("second");
    expect(favorites()).toEqual([second.id]);
    expect(favoriteFile()).toBe(second.file_path.split("/").slice(-2).join("/"));
  });
});
