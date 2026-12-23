import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createAsset, createAssetImage, moveImageToAsset } from "../src/server/project/assets";
import { listProjectImages } from "../src/server/project/media-library";
import fs from "node:fs";
import path from "node:path";
import { createProject, projectRoot, stageFile, writeProjectMedia, writeScene, trashFile } from "./helpers/project";
import { editProject } from "../src/server/project-fs/edit";
import { getShot, setPinnedTake } from "../src/server/project/shots";
import { projectModel } from "../src/server/project-fs/model";
import { createScene } from "../src/server/project/scenes";
import { createShot } from "../src/server/project/shots";
import { listProjectVideos } from "../src/server/project/media-library";

describe("stable media names", () => {
  it("names stills when they are created and keeps the name through assignment", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    const project = createProject({ name: "Names" }, db);
    const character = createAsset({ project_id: project.id, kind: "character", name: "Elaine" }, db);

    const generated = createAssetImage(
      {
        asset_id: character.id,
        role: "face",
        file_path: stageFile(project.id, "face.png"),
        source: "generation",
      },
      db,
    );
    expect(generated.name).toBe("Elaine");

    const uploaded = createAssetImage(
      {
        project_id: project.id,
        file_path: stageFile(project.id, "upload.png"),
        label: "wardrobe-reference.png",
        source: "upload",
      },
      db,
    );
    expect(uploaded.name).toBe("wardrobe-reference");
    editProject(project.id, db).updateSidecar(uploaded.id, { name: "Red coat" });
    moveImageToAsset(uploaded.id, character.id, "body", db);

    const listed = listProjectImages(project.id, "all", db);
    expect(listed.find((image) => image.id === uploaded.id)?.name).toBe("Red coat");
    db.close();
  });

  it("lists each named video in a shot folder and keeps the shot done when one is trashed", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    const project = createProject({ name: "Names" }, db);
    const scene = createScene(project.id, "Scene 1", undefined, null, db);
    const shot = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const folder = projectModel(project.id, db)!.shots.find((item) => item.id === shot.id)!.folder;
    writeProjectMedia(project.id, `${folder}/takes/take-01.mp4`, { name: "Wide take", created_at: new Date().toISOString() }, { db });
    const second = writeProjectMedia(
      project.id,
      `${folder}/takes/take-02.mp4`,
      { name: "Close take", created_at: new Date(Date.now() + 1).toISOString() },
      { db },
    ).id;
    setPinnedTake(shot.id, second, db);

    expect(listProjectVideos(project.id, "assigned", db).map((video) => video.name)).toEqual(["Close take", "Wide take"]);
    expect(trashFile(second, project.id, db)).toBe(true);
    const after = getShot(shot.id, db)!;
    expect({ status: after.status, pinned_take_id: after.pinned_take_id }).toEqual({ status: "done", pinned_take_id: null });
    db.close();
  });
});

describe("Generated media names", () => {
  it("tell every file apart by its owner and its own number, keeping an uploaded file's name", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const projectId = createProject({ name: "Names" }, db).id;
    const scene = writeScene(projectId, "Dawn", {}, db);
    const shot = `${scene.folder}/shots/01-wake`;
    fs.mkdirSync(path.join(projectRoot(projectId, db), shot), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot(projectId, db), shot, "shot.json"),
      JSON.stringify({ id: "33333333-3333-4333-8333-333333333333", description: "Wake", action: "wakes", duration_s: 4 }),
    );
    for (const file of [
      `${shot}/takes/take-01.mp4`,
      `${shot}/takes/take-02.mp4`,
      `${shot}/audio/speech-01.mp3`,
      `${shot}/audio/speech-02.mp3`,
      `${scene.folder}/audio/music-01.mp3`,
      "unassigned/audio/music-01.mp3",
      "unassigned/audio/music-02.mp3",
      "cut/audio/music-01.mp3",
    ]) {
      writeProjectMedia(projectId, file, file.includes("music") ? { role: "music" } : {}, { db });
    }
    writeProjectMedia(projectId, "unassigned/audio/speech-03.mp3", { prompt_mode: "upload", original_name: "my take.wav" }, { db });

    const names = projectModel(projectId, db)!
      .generations.map((item) => item.name)
      .sort();
    expect(names).toEqual([
      "Cut · Music 01",
      "Music 01",
      "Music 02",
      "S01 · Music 01",
      "S01 · Shot 01 · Speech 01",
      "S01 · Shot 01 · Speech 02",
      "S01 · Shot 01 · Take 01",
      "S01 · Shot 01 · Take 02",
      "my take",
    ]);
    db.close();
  });
});
