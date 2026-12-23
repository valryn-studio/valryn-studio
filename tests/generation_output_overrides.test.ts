import { createScene } from "../src/server/project/scenes";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, readProjectJson } from "./helpers/project";
import { createShot } from "../src/server/project/shots";
import { resolveShotInputs } from "../src/server/prompt/snapshot";

describe("per-generation video output overrides", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => db.close());

  it("uses the requested shot output without changing the project defaults", () => {
    const project = createProject(
      {
        name: "Defaults",
        aspect_ratio: "16:9",
        video_quality: "768p",
      },
      db,
    );
    const scene = { id: createScene(project.id, "Scene 1", undefined, null, db).id } as { id: string };
    const shot = createShot({ project_id: project.id, scene_id: scene.id, mode: "T2VA", duration_s: 5 }, db);

    const inputs = resolveShotInputs(shot.id, {
      aspect_ratio: "9:16",
      video_quality: "480p",
      db,
    });

    expect(inputs.project.aspect_ratio).toBe("9:16");
    expect(inputs.project.video_quality).toBe("480p");
    expect(inputs.dims).toMatchObject({ width: 480, height: 864 });
    const stored = readProjectJson(project.id, "valryn.json", db);
    expect({ aspect_ratio: stored.aspect_ratio, video_quality: stored.video_quality }).toEqual({
      aspect_ratio: "16:9",
      video_quality: "768p",
    });
  });
});
