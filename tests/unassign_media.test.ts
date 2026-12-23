import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createProject, projectRoot, readProjectJson, stageFile, writeProjectMedia } from "./helpers/project";
import { projectModel } from "../src/server/project-fs/model";
import { attachAssetToShot } from "../src/server/project/shots";
import { listAssets, setAssetFavoriteMedia } from "../src/server/project/assets";
import { createAsset, createAssetImage, moveImageToAsset, unassignImageFromAsset } from "../src/server/project/assets";
import { listProjectImages } from "../src/server/project/media-library";
import { createScene } from "../src/server/project/scenes";
import { createShot, getShot, setPinnedTake } from "../src/server/project/shots";
import { unassignGeneration, unassignGenerations } from "../src/server/project/filing";
import { listProjectVideos, listProjectAudio } from "../src/server/project/media-library";

describe("Remove / Unassign Media from Containers", () => {
  let db: Database.Database;
  let projectId: string;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);

    const project = createProject({ name: "Unassign Test Project" }, db);
    projectId = project.id;
  });

  afterEach(() => {
    db.close();
  });

  /** A video or audio file in a shot folder, made at a given time. */
  const inShot = (shotId: string, name: string, createdAt: string, sidecar: Record<string, unknown> = {}) => {
    const folder = projectModel(projectId, db)!.shots.find((shot) => shot.id === shotId)!.folder;
    const sub = name.endsWith(".mp4") ? "takes" : "audio";
    return writeProjectMedia(projectId, `${folder}/${sub}/${name}`, { created_at: createdAt, ...sidecar }, { db }).id;
  };

  describe("Images in Asset Folders (Character, Location, Object)", () => {
    it("unassigns an image from an asset back to unassigned and updates primary media", () => {
      const char = createAsset({ project_id: projectId, kind: "character", name: "Valryn" }, db);

      // Create two images in the asset
      const img1 = createAssetImage(
        {
          asset_id: char.id,
          file_path: stageFile(projectId, "valryn_portrait_1.jpg"),
          role: "face",
        },
        db,
      );

      const img2 = createAssetImage(
        {
          asset_id: char.id,
          file_path: stageFile(projectId, "valryn_portrait_2.jpg"),
          role: "face",
        },
        db,
      );

      // Verify both are in the character folder
      const initialAssigned = listProjectImages(projectId, "character", db);
      expect(initialAssigned).toHaveLength(2);

      // Unassign the first image
      const success = unassignImageFromAsset(img1.id, projectId, db);
      expect(success).toBe(true);

      // Verify img1 is now in unassigned
      const unassigned = listProjectImages(projectId, "unassigned", db);
      expect(unassigned).toHaveLength(1);
      expect(unassigned[0].id).toBe(img1.id);
      expect(unassigned[0].asset_id).toBeNull();

      // Verify character still has img2
      const remainingAssigned = listProjectImages(projectId, "character", db);
      expect(remainingAssigned).toHaveLength(1);
      expect(remainingAssigned[0].id).toBe(img2.id);

      // Unassign the second image (last image in asset)
      const success2 = unassignImageFromAsset(img2.id, projectId, db);
      expect(success2).toBe(true);

      // Now character has 0 images, both are in unassigned
      expect(listProjectImages(projectId, "character", db)).toHaveLength(0);
      expect(listProjectImages(projectId, "unassigned", db)).toHaveLength(2);

      // The favorite that named a still now in unassigned/ is cleared.
      const folder = projectModel(projectId, db)!.assets.find((asset) => asset.id === char.id)!.folder;
      expect(readProjectJson(projectId, `${folder}/character.json`, db).favorite).toBeUndefined();
    });

    it("clears shot_assets attachment when specific asset image is unassigned", () => {
      const loc = createAsset({ project_id: projectId, kind: "location", name: "Bridge" }, db);
      const img = createAssetImage(
        {
          asset_id: loc.id,
          file_path: stageFile(projectId, "bridge_plate.jpg"),
          role: "view",
        },
        db,
      );

      const scene = createScene(projectId, "Scene 1", undefined, undefined, db);
      const shot = createShot({ project_id: projectId, scene_id: scene.id }, db);

      // Attach asset with specific image to the shot
      attachAssetToShot(shot.id, loc.id, { assetImageId: img.id }, db);
      expect(getShot(shot.id, db)!.attached_assets.some((item) => item.asset_image_id === img.id)).toBe(true);

      // Unassign the image from the asset
      unassignImageFromAsset(img.id, projectId, db);

      // Attachment for that image should be removed
      expect(getShot(shot.id, db)!.attached_assets.some((item) => item.asset_image_id === img.id)).toBe(false);
    });

    it("allows re-assigning an unassigned image to another container", () => {
      const charA = createAsset({ project_id: projectId, kind: "character", name: "Alice" }, db);
      const charB = createAsset({ project_id: projectId, kind: "character", name: "Bob" }, db);

      const img = createAssetImage({ asset_id: charA.id, file_path: stageFile(projectId, "photo.jpg") }, db);

      // Unassign from Alice
      unassignImageFromAsset(img.id, projectId, db);
      expect(listProjectImages(projectId, "unassigned", db)).toHaveLength(1);

      // Pull into Bob
      moveImageToAsset(img.id, charB.id, "face", db);
      const bobImages = listProjectImages(projectId, "character", db);
      expect(bobImages).toHaveLength(1);
      expect(bobImages[0].asset_name).toBe("Bob");
    });
  });

  describe("Takes and Media in Shot Folders", () => {
    it("unassigns a video take from a shot and resyncs shot selection to previous take", () => {
      const scene = createScene(projectId, "Scene 1", undefined, undefined, db);
      const shot = createShot({ project_id: projectId, scene_id: scene.id }, db);

      const now = new Date().toISOString();
      const earlier = new Date(Date.now() - 60000).toISOString();

      // Earlier take, then the newest
      const gen1Id = inShot(shot.id, "take-01.mp4", earlier);
      const gen2Id = inShot(shot.id, "take-02.mp4", now);

      setPinnedTake(shot.id, gen2Id, db);
      let currentShot = getShot(shot.id, db);
      expect(currentShot?.pinned_take_id).toBe(gen2Id);
      expect(currentShot?.status).toBe("done");

      // Unassign the newest take (gen2)
      const success = unassignGeneration(gen2Id, projectId, db);
      expect(success).toBe(true);

      // gen2 is now unassigned
      const unassignedVideos = listProjectVideos(projectId, "unassigned", db);
      expect(unassignedVideos).toHaveLength(1);
      expect(unassignedVideos[0].id).toBe(gen2Id);
      expect(unassignedVideos[0].shot_id).toBeNull();

      // Shot resynced to gen1 as current
      currentShot = getShot(shot.id, db);
      expect(currentShot?.status).toBe("done");
      const remainingTakes = listProjectVideos(projectId, "assigned", db, { shotId: shot.id });
      expect(remainingTakes).toHaveLength(1);
      expect(remainingTakes[0].id).toBe(gen1Id);
      expect(remainingTakes[0].is_current).toBeTruthy();

      // Unassign gen1 (the last take)
      unassignGeneration(gen1Id, projectId, db);

      // Shot status should reset to ready with no takes
      currentShot = getShot(shot.id, db);
      expect(currentShot?.status).toBe("ready");
      expect(listProjectVideos(projectId, "assigned", db, { shotId: shot.id })).toHaveLength(0);
      expect(listProjectVideos(projectId, "unassigned", db)).toHaveLength(2);
    });

    it("bulk unassigns takes from a shot", () => {
      const scene = createScene(projectId, "Scene 1", undefined, undefined, db);
      const shot = createShot({ project_id: projectId, scene_id: scene.id }, db);

      const [g1, g2, g3] = [1, 2, 3].map((n) => inShot(shot.id, `take-0${n}.mp4`, new Date(Date.now() + n).toISOString()));

      setPinnedTake(shot.id, g3, db);

      const unassigned = unassignGenerations([g1, g2], projectId, db);
      expect(unassigned).toBe(2);

      const shotVideos = listProjectVideos(projectId, "assigned", db, { shotId: shot.id });
      expect(shotVideos).toHaveLength(1);
      expect(shotVideos[0].id).toBe(g3);

      expect(listProjectVideos(projectId, "unassigned", db)).toHaveLength(2);
    });

    it("unassigns audio track from a shot", () => {
      const scene = createScene(projectId, "Scene 1", undefined, undefined, db);
      const shot = createShot({ project_id: projectId, scene_id: scene.id }, db);

      const audioId = inShot(shot.id, "speech-01.m4a", new Date().toISOString(), { name: "Dialogue", settings: { duration_s: 12 } });

      expect(listProjectAudio(projectId, "assigned", db, { shotId: shot.id })).toHaveLength(1);

      unassignGeneration(audioId, projectId, db);

      expect(listProjectAudio(projectId, "assigned", db, { shotId: shot.id })).toHaveLength(0);
      const unassignedAudio = listProjectAudio(projectId, "unassigned", db);
      expect(unassignedAudio).toHaveLength(1);
      expect(unassignedAudio[0].id).toBe(audioId);
    });
  });

  describe("the fallback representative of an asset is the newest member", () => {
    const addStill = (assetId: string, name: string, createdAt: string) => {
      const folder = projectModel(projectId, db)!.assets.find((asset) => asset.id === assetId)!.folder;
      return writeProjectMedia(projectId, `${folder}/images/${name}.png`, { created_at: createdAt, origin: "imported" }, { db });
    };

    it("picks by creation time once the favorite leaves the folder", () => {
      const asset = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
      const favorite = addStill(asset.id, "zz-favorite", "2026-01-01T00:00:00.000Z");
      addStill(asset.id, "zz-older", "2026-02-01T00:00:00.000Z");
      const newest = addStill(asset.id, "aa-newest", "2026-03-01T00:00:00.000Z");
      setAssetFavoriteMedia(asset.id, favorite.id, "image", true, db);
      expect(listAssets(projectId, "character", db)[0].primary_thumb_path).toBe(favorite.stored);

      expect(unassignImageFromAsset(favorite.id, projectId, db)).toBe(true);

      // Not whichever file name sorts last: the newest still.
      expect(listAssets(projectId, "character", db)[0].primary_thumb_path).toBe(newest.stored);
    });

    it("applies the same rule when a video leaves the folder", () => {
      const asset = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
      const still = addStill(asset.id, "still", "2026-01-01T00:00:00.000Z");
      const folder = projectModel(projectId, db)!.assets.find((item) => item.id === asset.id)!.folder;
      const video = writeProjectMedia(projectId, `${folder}/videos/turnaround.mp4`, { created_at: "2026-01-02T00:00:00.000Z" }, { db });
      setAssetFavoriteMedia(asset.id, video.id, "video", true, db);

      expect(unassignGeneration(video.id, projectId, db)).toBe(true);

      expect(listAssets(projectId, "character", db)[0].primary_thumb_path).toBe(still.stored);
    });
  });

  describe("A refused move changes nothing", () => {
    it("keeps a take's pin and favorite when cut.json does not read and names it", () => {
      const scene = createScene(projectId, "Scene 1", undefined, undefined, db);
      const shot = createShot({ project_id: projectId, scene_id: scene.id }, db);
      const takeId = inShot(shot.id, "take-01.mp4", new Date().toISOString(), { favorite: true });
      setPinnedTake(shot.id, takeId, db);
      const takePath = projectModel(projectId, db)!.generations.find((item) => item.id === takeId)!.path;
      const root = projectRoot(projectId, db);
      writeFileSync(join(root, "cut.json"), `{ "edit": [ { "shot": "${takePath}" `);

      expect(() => unassignGeneration(takeId, projectId, db)).toThrow(/cut\.json does not read/);
      expect(getShot(shot.id, db)?.pinned_take_id).toBe(takeId);
      const sidecarPath = takePath.replace(/[.]mp4$/, ".json");
      expect(readProjectJson(projectId, sidecarPath, db).favorite).toBe(true);
    });
  });
});
