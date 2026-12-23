import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, writeAsset, writeScene, writeShot } from "./helpers/project";
import { listShots } from "../src/server/project/shots";

let db: Database.Database;

vi.mock("../src/server/db/connection", () => ({
  getDb: () => db,
}));

describe("a shot's cast", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  it("lists who its file names, even when it renders from its storyboard alone", () => {
    const project = createProject({ name: "Cast Film" }, db);
    const narrator = writeAsset(project.id, "character", "The Narrator", {}, db);
    const cell = writeAsset(project.id, "location", "The Cell", {}, db);
    // A location sharing a character's name is not that character.
    writeAsset(project.id, "location", "The Narrator", {}, db);
    const scene = writeScene(project.id, "Resolve", {}, db);
    writeShot(
      project.id,
      scene.folder,
      {
        cast: { characters: ["the narrator", "Nobody"], locations: ["The Cell"], objects: [] },
        conditioning: { mode: "references", references: ["storyboards/opening-01.png"] },
      },
      db,
    );

    const [shot] = listShots(project.id, undefined, db);
    // It renders from the storyboard, so no reference is attached; its cast is still there.
    expect(shot.attached_assets).toEqual([]);
    expect(shot.cast_ids).toEqual([narrator.id, cell.id]);
  });
});
