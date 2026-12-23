import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const { migrate } = await import("../src/server/db/migrate");
const { createProject } = await import("./helpers/project");
const { getProject, updateProject } = await import("../src/server/db/accessors/projects");
const { getProjectRoot } = await import("../src/server/project-fs/registry");
const fs = await import("node:fs");
const path = await import("node:path");

/*
  Settings › Project writes the project's default models to valryn.json through
  the project route's updateProject. The default engine is written as no key,
  so FAL keeps its own models for a project that never chose one; a chosen one
  is written, and the generation ops then refuse it on FAL by name.
*/
describe("a project's default models", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
  });
  afterEach(() => db.close());

  const file = (id: string) => JSON.parse(fs.readFileSync(path.join(getProjectRoot(id, db)!.absolute_path, "valryn.json"), "utf8"));

  it("reads ACE Music Flash, Qwen Image 2.1 and MiniMax H3 when valryn.json names none", () => {
    const project = createProject({ name: "Defaults" }, db);
    expect(getProject(project.id, db)).toMatchObject({ music_engine: "ace", image_engine: "qwen", video_engine: "h3" });
    expect(file(project.id)).not.toHaveProperty("music_engine");
  });

  it("writes a chosen engine, and removes the key when the default is chosen again", () => {
    const project = createProject({ name: "Chosen" }, db);
    expect(updateProject(project.id, { music_engine: "yue2", image_engine: "qwen-turbo", video_engine: "h3-turbo" }, db)).toMatchObject({
      music_engine: "yue2",
      image_engine: "qwen-turbo",
      video_engine: "h3-turbo",
    });
    expect(file(project.id)).toMatchObject({ music_engine: "yue2", image_engine: "qwen-turbo", video_engine: "h3-turbo" });
    updateProject(project.id, { music_engine: "ace", video_engine: "h3" }, db);
    const written = file(project.id);
    expect(written).not.toHaveProperty("music_engine");
    expect(written).not.toHaveProperty("video_engine");
    expect(written.image_engine).toBe("qwen-turbo");
  });

  it("refuses an engine it does not know, writing nothing", () => {
    const project = createProject({ name: "Unknown" }, db);
    expect(() => updateProject(project.id, { music_engine: "musicgen" }, db)).toThrow(/music_engine must be one of ace, yue2/);
    expect(file(project.id)).not.toHaveProperty("music_engine");
  });
});
