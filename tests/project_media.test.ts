import { createScene } from "../src/server/project/scenes";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, readProjectJson, stageFile, writeProjectMedia } from "./helpers/project";
import { createShot, setPinnedTake } from "../src/server/project/shots";
import { projectModel } from "../src/server/project-fs/model";
import { createAsset, createAssetImage, listAssets, moveImageToAsset, setAssetFavoriteMedia } from "../src/server/project/assets";
import { countProjectImageStacks, listProjectImages, listProjectImageStacksAt } from "../src/server/project/media-library";
import {
  countProjectVideoStacks,
  countProjectAudio,
  listProjectAudioAt,
  listProjectVideos,
  listProjectVideoStacksAt,
} from "../src/server/project/media-library";
import { pageWindow } from "../components/ui/MediaPager";

describe("Project Images & Videos Accessors", () => {
  let db: Database.Database;
  let projectId: string;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);

    const project = createProject({ name: "Media Test Film" }, db);
    projectId = project.id;
  });

  afterEach(() => {
    db.close();
  });

  it("lists project images with filtering across unassigned and assigned assets", () => {
    const char = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    const loc = createAsset({ project_id: projectId, kind: "location", name: "Corridor" }, db);

    // Insert an unassigned image
    createAssetImage(
      {
        project_id: projectId,
        file_path: stageFile(projectId, "img_unassigned.jpg"),
        role: "view",
        label: "Concept sketch",
        seed: 12345,
      },
      db,
    );

    // Insert a character face image
    createAssetImage(
      {
        asset_id: char.id,
        file_path: stageFile(projectId, "img_elaine_face.jpg"),
        role: "face",
        label: "Elaine portrait",
        seed: 54321,
      },
      db,
    );

    // Insert a location image
    createAssetImage(
      {
        asset_id: loc.id,
        file_path: stageFile(projectId, "img_corridor.jpg"),
        role: "view",
        label: "Corridor plate",
      },
      db,
    );

    // All images
    const all = listProjectImages(projectId, "all", db);
    expect(all.length).toBe(3);

    // Unassigned only
    const unassigned = listProjectImages(projectId, "unassigned", db);
    expect(unassigned.length).toBe(1);
    expect(unassigned[0].label).toBe("Concept sketch");

    // Character only
    const characters = listProjectImages(projectId, "character", db);
    expect(characters.length).toBe(1);
    expect(characters[0].asset_name).toBe("Elaine");
    expect(characters[0].role).toBe("face");

    // Filing another image adds it to the location folder.
    moveImageToAsset(unassigned[0].id, loc.id, "view", db);
    const locationsAfter = listProjectImages(projectId, "location", db);
    expect(locationsAfter.length).toBe(2);
    expect(locationsAfter.map((image) => image.id)).toContain(unassigned[0].id);

    const unassignedNow = listProjectImages(projectId, "unassigned", db);
    expect(unassignedNow.length).toBe(0);

    // Filing another still adds to the folder; nothing already there leaves it.
    const replacement = createAssetImage(
      { project_id: projectId, asset_id: null, file_path: stageFile(projectId, "replacement.jpg"), role: "view" },
      db,
    );
    moveImageToAsset(replacement.id, loc.id, "view", db);

    const unassignedAfter = listProjectImages(projectId, "unassigned", db);
    expect(unassignedAfter.length).toBe(0);
    expect(listProjectImages(projectId, "location", db).filter((image) => image.asset_id === loc.id)).toHaveLength(3);
  });

  it("lists project videos with scene and shot associations and unassigns previous takes", () => {
    const sceneId = createScene(projectId, "Scene 1", undefined, null, db).id;

    const shot = createShot({ project_id: projectId, scene_id: sceneId, intent: { action: "Elaine steps out into rain" } }, db);
    const folder = projectModel(projectId, db)!.shots.find((item) => item.id === shot.id)!.folder;
    const take = writeProjectMedia(
      projectId,
      `${folder}/takes/take-01.mp4`,
      {
        model: "minimax-h3",
        seed: 9999,
        settings: { duration_s: 5, fps: 24, width: 1280, height: 720, aspect_ratio: "16:9" },
      },
      { db },
    );
    setPinnedTake(shot.id, take.id, db);

    const videos = listProjectVideos(projectId, "all", db);
    expect(videos.length).toBe(1);
    expect(videos[0].id).toBe(take.id);
    expect(videos[0].shot_action).toBe("Elaine steps out into rain");
    expect(videos[0].is_selected).toBe(true);
    expect(videos[0].scene_name).toBe("Scene 1");
  });

  it("keeps previous images when generating another image for an asset", () => {
    const loc = createAsset({ project_id: projectId, kind: "location", name: "Vault Room" }, db);

    // Initial generation
    const img1 = createAssetImage(
      {
        asset_id: loc.id,
        file_path: stageFile(projectId, "vault_v1.jpg"),
        role: "view",
        prompt: "A vault room with steel blast door",
        source: "generation",
      },
      db,
    );

    const initialList = listProjectImages(projectId, "location", db).filter((img) => img.asset_id === loc.id);
    expect(initialList.length).toBe(1);
    expect(initialList[0].file_path).toBe(img1.file_path);
    expect(initialList[0].file_path).toMatch(/^\/project-media\//);

    // Regenerate / new image on same location
    const img2 = createAssetImage(
      {
        asset_id: loc.id,
        file_path: stageFile(projectId, "vault_v2.jpg"),
        role: "view",
        prompt: "A vault room with steel blast door v2",
        source: "generation",
      },
      db,
    );

    // Both renders remain in the location folder.
    const afterList = listProjectImages(projectId, "location", db).filter((img) => img.asset_id === loc.id);
    expect(afterList.length).toBe(2);
    expect(afterList.map((image) => image.id).sort()).toEqual([img1.id, img2.id].sort());

    const unassignedList = listProjectImages(projectId, "unassigned", db).filter((img) => img.id === img1.id);
    expect(unassignedList.length).toBe(0);
  });

  it("scopes an asset folder rather than returning the whole project library", () => {
    const first = createAsset({ project_id: projectId, kind: "location", name: "First" }, db);
    const second = createAsset({ project_id: projectId, kind: "location", name: "Second" }, db);
    createAssetImage({ asset_id: first.id, file_path: stageFile(projectId, "first.jpg") }, db);
    createAssetImage({ asset_id: second.id, file_path: stageFile(projectId, "second.jpg") }, db);

    const scoped = listProjectImages(projectId, "all", db, { assetId: first.id });
    expect(scoped).toHaveLength(1);
    expect(scoped[0].asset_id).toBe(first.id);
  });

  it("keeps one canonical asset favorite across image and video", () => {
    const asset = createAsset({ project_id: projectId, kind: "object", name: "Relic" }, db);
    const image = createAssetImage(
      {
        asset_id: asset.id,
        file_path: stageFile(projectId, "relic.jpg"),
        is_favorite: true,
      },
      db,
    );
    const folder = projectModel(projectId, db)!.assets.find((item) => item.id === asset.id)!.folder;
    const video = writeProjectMedia(
      projectId,
      `${folder}/videos/relic.webm`,
      { name: "Relic spin", created_at: "2099-01-01T00:00:00.000Z" },
      { db },
    );

    setAssetFavoriteMedia(asset.id, video.id, "video", true, db);
    expect(readProjectJson(projectId, `${folder}/object.json`, db).favorite).toBe("videos/relic.webm");
    expect(listProjectImages(projectId, "object", db).find((item) => item.id === image.id)!.is_favorite).toBe(false);
    // A video stands in for the asset as its poster.
    expect(listAssets(projectId, undefined, db)[0].primary_thumb_path).toBe(`${video.stored}?thumbnail=1`);

    setAssetFavoriteMedia(asset.id, video.id, "video", false, db);
    expect(readProjectJson(projectId, `${folder}/object.json`, db).favorite).toBeUndefined();
    // With no pick, the newest media stands in.
    expect(listAssets(projectId, undefined, db)[0].primary_thumb_path).toBe(`${video.stored}?thumbnail=1`);
  });

  it("pages image libraries by number without overlap, with full counts", () => {
    const character = createAsset({ project_id: projectId, kind: "character", name: "Hero" }, db);
    const location = createAsset({ project_id: projectId, kind: "location", name: "Roof" }, db);
    const created = [
      createAssetImage({ asset_id: character.id, file_path: stageFile(projectId, "hero-1.jpg") }, db),
      createAssetImage({ asset_id: character.id, file_path: stageFile(projectId, "hero-2.jpg") }, db),
      createAssetImage({ asset_id: location.id, file_path: stageFile(projectId, "roof.jpg") }, db),
      createAssetImage({ project_id: projectId, file_path: stageFile(projectId, "loose.jpg") }, db),
    ];
    expect(created).toHaveLength(4);

    const first = listProjectImageStacksAt(projectId, "all", 2, 0, db);
    const second = listProjectImageStacksAt(projectId, "all", 2, 2, db);
    expect([first.total, second.total]).toEqual([4, 4]);
    expect(new Set([...first.images, ...second.images].map((image) => image.id)).size).toBe(4);
    expect(countProjectImageStacks(projectId, db)).toEqual({
      all: 4,
      unassigned: 1,
      character: 2,
      location: 1,
      object: 0,
      storyboard: 0,
    });
  });

  it("serves any numbered page of videos directly, newest first, with the query's total", () => {
    for (let index = 1; index <= 5; index += 1) {
      writeProjectMedia(
        projectId,
        `unassigned/videos/video-${index}.mp4`,
        { name: index % 2 ? `Harbour ${index}` : `Diner ${index}`, created_at: `2026-02-0${index}T00:00:00.000Z` },
        { db },
      );
    }
    const third = listProjectVideoStacksAt(projectId, "all", 2, 4, db);
    expect(third).toMatchObject({ total: 5 });
    expect(third.videos.map((video) => video.name)).toEqual(["Harbour 1"]);
    expect(listProjectVideoStacksAt(projectId, "all", 2, 0, db).videos.map((video) => video.name)).toEqual(["Harbour 5", "Diner 4"]);
    const searched = listProjectVideoStacksAt(projectId, "all", 2, 2, db, "harbour");
    expect(searched).toMatchObject({ total: 3 });
    expect(searched.videos.map((video) => video.name)).toEqual(["Harbour 1"]);
    expect(listProjectVideoStacksAt(projectId, "all", 2, 10, db)).toEqual({ videos: [], total: 5 });
  });

  it("serves any numbered page of one audio kind, each track saying its kind", () => {
    for (let index = 1; index <= 4; index += 1) {
      writeProjectMedia(
        projectId,
        `unassigned/audio/music-${index}.wav`,
        { name: `Theme ${index}`, prompt_mode: "music", created_at: `2026-02-0${index}T00:00:00.000Z` },
        { db },
      );
    }
    writeProjectMedia(
      projectId,
      "unassigned/audio/line.wav",
      { name: "Line", prompt_mode: "tts", created_at: "2026-02-09T00:00:00.000Z" },
      { db },
    );

    const second = listProjectAudioAt(projectId, "all", 3, 3, db, undefined, "music");
    expect(second.total).toBe(4);
    expect(second.audio.map((track) => [track.name, track.audio_kind])).toEqual([["Theme 1", "music"]]);
    expect(listProjectAudioAt(projectId, "all", 2, 0, db).audio.map((track) => [track.name, track.audio_kind])).toEqual([
      ["Line", "speech"],
      ["Theme 4", "music"],
    ]);
    expect(listProjectAudioAt(projectId, "all", 2, 0, db, "theme 2")).toMatchObject({ total: 1 });
  });

  it("searches the whole image library on the server, so a page holds every match", () => {
    const character = createAsset({ project_id: projectId, kind: "character", name: "Hero" }, db);
    const location = createAsset({ project_id: projectId, kind: "location", name: "Roof" }, db);
    createAssetImage({ asset_id: character.id, file_path: stageFile(projectId, "hero-1.jpg") }, db);
    createAssetImage({ asset_id: character.id, file_path: stageFile(projectId, "hero-2.jpg") }, db);
    createAssetImage({ asset_id: location.id, file_path: stageFile(projectId, "roof.jpg") }, db);
    createAssetImage({ project_id: projectId, file_path: stageFile(projectId, "loose.jpg") }, db);

    const page = listProjectImageStacksAt(projectId, "all", 1, 1, db, "hero");
    expect(page.total).toBe(2);
    expect(page.images.map((image) => image.asset_name)).toEqual(["Hero"]);
    expect(listProjectImageStacksAt(projectId, "all", 10, 0, db, "ROOF").images.map((image) => image.asset_name)).toEqual(["Roof"]);
    expect(listProjectImageStacksAt(projectId, "location", 10, 0, db, "hero").total).toBe(0);
    expect(countProjectImageStacks(projectId, db, "hero")).toEqual({
      all: 2,
      unassigned: 0,
      character: 2,
      location: 0,
      object: 0,
      storyboard: 0,
    });
  });

  it("names only the references still in the project, so no card asks for a deleted file", () => {
    const sha256 = "0".repeat(64);
    writeProjectMedia(projectId, "unassigned/images/photo.png", { name: "Photo" }, { db });
    writeProjectMedia(
      projectId,
      "unassigned/images/sheet.png",
      {
        name: "Sheet",
        references: [
          { path: "unassigned/images/photo.png", sha256 },
          { path: "unassigned/images/deleted.png", sha256 },
        ],
      },
      { db },
    );

    const sheet = listProjectImageStacksAt(projectId, "all", 10, 0, db).images.find((image) => image.name === "Sheet");
    expect(sheet?.reference_images).toEqual([`/project-media/${projectId}/unassigned/images/photo.png`]);
  });

  it("offers the first, the last and the pages around the current one", () => {
    expect(pageWindow(0, 1)).toEqual([0]);
    expect(pageWindow(0, 4)).toEqual([0, 1, 2, 3]);
    expect(pageWindow(5, 12)).toEqual([0, "gap", 3, 4, 5, 6, 7, "gap", 11]);
    expect(pageWindow(11, 12)).toEqual([0, "gap", 9, 10, 11]);
  });
});

/** The count and the listing are the same folder, read the same way. */
describe("the image count and the image listing agree", () => {
  it("counts every still the libraries list", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    const projectId = createProject({ name: "Counted" }, db).id;
    const asset = createAsset({ project_id: projectId, kind: "character", name: "Elaine" }, db);
    createAssetImage({ asset_id: asset.id, file_path: stageFile(projectId, "i1.png") }, db);
    createAssetImage({ project_id: projectId, file_path: stageFile(projectId, "i2.png") }, db);

    const counts = countProjectImageStacks(projectId, db);
    const listed = listProjectImages(projectId, "all", db);

    expect(counts.all).toBe(2);
    expect(counts.all).toBe(listed.length);
    db.close();
  });

  it("treats a clip in an asset folder as assigned, in the list and the count", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    const project = createProject({ name: "Film" }, db);
    const asset = createAsset({ project_id: project.id, kind: "character", name: "Elaine" }, db);
    const now = new Date().toISOString();

    const folder = projectModel(project.id, db)!.assets.find((item) => item.id === asset.id)!.folder;
    const inAsset = writeProjectMedia(project.id, `${folder}/videos/a.mp4`, { name: "In an asset", created_at: now }, { db }).id;
    const loose = writeProjectMedia(project.id, "unassigned/videos/b.mp4", { name: "Unfiled", created_at: now }, { db }).id;

    const unassigned = listProjectVideos(project.id, "unassigned", db);
    expect(unassigned.map((video) => video.id)).toEqual([loose]);

    const assigned = listProjectVideos(project.id, "assigned", db);
    expect(assigned.map((video) => video.id)).toEqual([inAsset]);

    expect(countProjectVideoStacks(project.id, db)).toEqual({ all: 2, assigned: 1, unassigned: 1 });
    db.close();
  });

  it("counts the active search rather than the whole library", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    const project = createProject({ name: "Film" }, db);
    const now = new Date().toISOString();
    writeProjectMedia(project.id, "unassigned/videos/a.mp4", { name: "Harbour wide", created_at: now }, { db });
    writeProjectMedia(project.id, "unassigned/videos/b.mp4", { name: "Diner close", created_at: now }, { db });
    writeProjectMedia(project.id, "unassigned/audio/a.wav", { name: "Harbour tone", created_at: now }, { db });

    expect(countProjectVideoStacks(project.id, db)).toMatchObject({ all: 2 });
    expect(countProjectVideoStacks(project.id, db, "harbour")).toMatchObject({ all: 1 });
    expect(countProjectAudio(project.id, db, "harbour")).toMatchObject({ all: 1 });
    expect(countProjectAudio(project.id, db, "diner")).toMatchObject({ all: 0 });
    db.close();
  });
});
