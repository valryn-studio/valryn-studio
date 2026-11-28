import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { migrate } from "../src/server/db/migrate";
import { createProject, generationOf, imageOf, projectRoot, writeProjectMedia } from "./helpers/project";
import { createScene } from "../src/server/db/accessors/scenes";
import { createShot, getShot, setPinnedTake } from "../src/server/db/accessors/shots";
import { projectModel } from "../src/server/project-fs/model";

/**
 * A media file and its sidecar go to Trash together, or not at all.
 *
 * The folder is the record: a file that is deleted must take the sidecar that
 * describes it, and a file the Trash refused must stay where it is and stay
 * listed, so nothing is ever named that is not there.
 */

let db: Database.Database;
let refuse = new Set<string>();

vi.mock("../src/server/db/connection", () => ({
  getDb: () => db,
}));
/*
  Only the OS backend is stubbed: it removes what it is given, except a file a
  test marks as refused, which it leaves in place as a failed Trash would.
*/
vi.mock("../src/server/media/system-trash", async () => {
  const nodeFs = await import("fs");
  return {
    moveManyToSystemTrash: (paths: string[]) => {
      for (const p of paths) if (![...refuse].some((name) => p.endsWith(name))) nodeFs.rmSync(p, { force: true });
      return paths.filter((p) => nodeFs.existsSync(p));
    },
  };
});

const { projectOp } = await import("./helpers/api");
const { PATCH: patchShot } = await import("../app/api/projects/[id]/shots/[shotId]/route");

let projectId: string;
const inFolder = (relative: string) => path.join(projectRoot(projectId, db), ...relative.split("/"));

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  refuse = new Set();
  projectId = createProject({ name: "Lifecycle" }, db).id;
});

afterEach(() => {
  db.close();
});

describe("deleting generated media", () => {
  // delete_media, as the app's Delete calls it.
  const removeGeneration = (mediaId: string, project = projectId) => projectOp(project, "delete_media", { media_id: mediaId });

  it("moves the clip and its sidecar to OS Trash together", async () => {
    const take = writeProjectMedia(projectId, "unassigned/videos/take.mp4", {}, { db });

    const res = await removeGeneration(take.id);

    expect(res.status).toBe(200);
    expect(fs.existsSync(inFolder("unassigned/videos/take.mp4"))).toBe(false);
    expect(fs.existsSync(inFolder("unassigned/videos/take.json"))).toBe(false);
    expect(generationOf(projectId, take.id, db)).toBeUndefined();
  });

  it("keeps a clip the Trash refused, and keeps it listed", async () => {
    const take = writeProjectMedia(projectId, "unassigned/videos/locked.mp4", {}, { db });
    refuse.add("locked.mp4");

    const res = await removeGeneration(take.id);

    expect(res.status).toBe(500);
    expect(fs.existsSync(inFolder("unassigned/videos/locked.mp4"))).toBe(true);
    expect(generationOf(projectId, take.id, db)).toBeDefined();
  });

  it("refuses media that belongs to another project", async () => {
    const other = createProject({ name: "Other" }, db).id;
    const theirs = writeProjectMedia(other, "unassigned/videos/theirs.mp4", {}, { db });

    const res = await removeGeneration(theirs.id);

    expect(res.status).toBe(404);
    expect(generationOf(other, theirs.id, db)).toBeDefined();
  });

  it("refuses a pinned take; once unpinned, deleting it lets the shot show its newest", async () => {
    const scene = createScene(projectId, "Scene 1", undefined, null, db);
    const shot = createShot({ project_id: projectId, scene_id: scene.id }, db);
    const folder = projectModel(projectId, db)!.shots.find((item) => item.id === shot.id)!.folder;
    const older = writeProjectMedia(projectId, `${folder}/takes/take-01.mp4`, { created_at: "2026-01-01T00:00:00.000Z" }, { db });
    const newer = writeProjectMedia(projectId, `${folder}/takes/take-02.mp4`, { created_at: "2026-01-02T00:00:00.000Z" }, { db });
    setPinnedTake(shot.id, older.id, db);

    expect(await removeGeneration(older.id)).toMatchObject({ status: 409, error: { message: expect.stringContaining("Unpin") } });
    expect(generationOf(projectId, older.id, db)).toBeDefined();
    setPinnedTake(shot.id, null, db);
    expect((await removeGeneration(older.id)).status).toBe(200);

    const after = getShot(shot.id, db)!;
    expect(after.pinned_take_id).toBeNull();
    expect(after.current_take?.id).toBe(newer.id);
    expect(JSON.parse(fs.readFileSync(inFolder(`${folder}/shot.json`), "utf8")).pinned_take).toBeUndefined();
  });
});

describe("deleting unsorted stills", () => {
  it("deletes the chosen stills and nothing else", async () => {
    const a = writeProjectMedia(projectId, "unassigned/images/a.png", {}, { db });
    const b = writeProjectMedia(projectId, "unassigned/images/b.png", {}, { db });

    const result = await projectOp(projectId, "delete_media", { media_ids: [a.id, "not-an-image"] });
    expect(result.result).toMatchObject({ deleted: 1, refused: 1 });
    expect(imageOf(projectId, a.id, db)).toBeUndefined();
    expect(imageOf(projectId, b.id, db)).toBeDefined();
    expect(fs.existsSync(inFolder("unassigned/images/a.json"))).toBe(false);
  });
});

describe("editing a shot's prompt", () => {
  function seedShot() {
    const scene = createScene(projectId, "Scene 1", undefined, null, db);
    const shot = createShot({ project_id: projectId, scene_id: scene.id }, db);
    return shot.id;
  }

  const patch = (shotId: string, body: any) =>
    patchShot(new Request("http://localhost/shot", { method: "PATCH", body: JSON.stringify(body) }), {
      params: Promise.resolve({ id: projectId, shotId }),
    });

  it("leaves a shot that already has a take marked done", async () => {
    const shotId = seedShot();
    const folder = projectModel(projectId, db)!.shots.find((item) => item.id === shotId)!.folder;
    const take = writeProjectMedia(projectId, `${folder}/takes/take-01.mp4`, {}, { db });
    setPinnedTake(shotId, take.id, db);

    const res = await patch(shotId, { prompt_override: "A different opening line." });
    expect(res.status).toBe(200);

    const shot = getShot(shotId, db)!;
    expect(shot.status).toBe("done");
    expect(shot.pinned_take_id).toBe(take.id);
  });

  it("leaves a shot with nothing to show ready", async () => {
    const shotId = seedShot();

    await patch(shotId, { prompt_override: "Try again." });

    expect(getShot(shotId, db)!.status).toBe("ready");
  });

  it("refuses to write a shot's selection or status directly", async () => {
    const shotId = seedShot();
    const res = await patch(shotId, { pinned_take_id: null, status: "done" });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Not writable");
  });
});
