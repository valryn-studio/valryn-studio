import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import fs from "node:fs";
import path from "node:path";
import { createProject, projectRoot, writeProjectMedia } from "./helpers/project";
import { getShot } from "../src/server/project/shots";
import { projectModel } from "../src/server/project-fs/model";
import { createScene } from "../src/server/project/scenes";
import { createShot, listShots, setPinnedTake } from "../src/server/project/shots";
import { listProjectVideos } from "../src/server/project/media-library";

/**
 * A shot's videos are a folder, and the newest one is what the scene uses.
 *
 * This replaces a version/step model that turned out to be more machinery than
 * the job needs. There is no chain, no ordering to maintain and nothing that is
 * load-bearing for anything else: clips go in, the newest wins, and pinning one
 * is the only override.
 *
 * `pinned_take` in shot.json is that pin (`pinned_take_id` here).
 * None is the ordinary case, not a missing value — which is the part every
 * read path has to agree about.
 */

let db: Database.Database;
let projectId: string;
let shotId: string;

vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

/** Clip ids by the name a test calls them. */
let ids: Record<string, string> = {};
let paths: Record<string, string> = {};
const v = (name: string) => ids[name];

function addVideo(name: string, options: { shot?: string | null; at?: string } = {}) {
  const created = options.at ?? new Date(Date.now() + Number(name.replace(/\D/g, "") || 0) * 1000).toISOString();
  const folder = options.shot
    ? `${projectModel(projectId, db)!.shots.find((shot) => shot.id === options.shot)!.folder}/takes`
    : "unassigned/videos";
  const written = writeProjectMedia(projectId, `${folder}/${name}.mp4`, { created_at: created }, { db });
  ids[name] = written.id;
  paths[name] = written.path;
  return written.id;
}

const favoriteOf = (shot: string) => getShot(shot, db)!.pinned_take_id;

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  ids = {};
  paths = {};
  projectId = createProject({ name: "Folder" }, db).id;
  const scene = createScene(projectId, "Scene 1", undefined, null, db);
  shotId = createShot({ project_id: projectId, scene_id: scene.id }, db).id;
});

afterEach(() => db.close());

describe("the newest clip is the one the scene uses", () => {
  it("resolves to the newest when nothing is pinned", () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });
    addVideo("g3", { shot: shotId });

    const [shot] = listShots(projectId, undefined, db);
    expect(shot.current_take?.id).toBe(v("g3"));
    expect(favoriteOf(shotId)).toBeNull();
  });

  it("keeps every clip in the folder — nothing is evicted", () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });

    const kept = projectModel(projectId, db)!
      .generations.filter((item) => item.shot_id === shotId)
      .map((item) => item.id)
      .sort();
    expect(kept).toEqual([ids.g1, ids.g2].sort());
  });

  it("shows one card per clip, because there is no chain to collapse", () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });
    addVideo("g3", { shot: shotId });

    expect(listProjectVideos(projectId, "all", db)).toHaveLength(3);
  });

  it("badges only the current clip", () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });

    const videos = listProjectVideos(projectId, "all", db);
    expect(videos.filter((v) => v.is_current).map((v) => v.id)).toEqual([ids.g2]);
    expect(videos.some((v) => v.is_selected)).toBe(false);
  });
});

describe("pinning a favorite", () => {
  it("overrides the newest", () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });

    setPinnedTake(shotId, v("g1"), db);

    const [shot] = listShots(projectId, undefined, db);
    expect(shot.current_take?.id).toBe(v("g1"));
    expect(favoriteOf(shotId)).toBe(v("g1"));
  });

  it("survives a newer clip arriving, which is the point of pinning", () => {
    addVideo("g1", { shot: shotId });
    setPinnedTake(shotId, v("g1"), db);
    addVideo("g2", { shot: shotId });

    const [shot] = listShots(projectId, undefined, db);
    expect(shot.current_take?.id).toBe(v("g1"));
  });

  it("marks the pinned clip as both current and chosen by hand", () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });
    setPinnedTake(shotId, v("g1"), db);

    const videos = listProjectVideos(projectId, "all", db);
    const pinned = videos.find((v) => v.id === ids["g1"])!;
    expect(pinned.is_current).toBe(true);
    expect(pinned.is_selected).toBe(true);
    expect(videos.find((v) => v.id === ids["g2"])!.is_current).toBe(false);
  });

  it("gives a take the poster frame the media route renders, so a card never loads the clip to show it", () => {
    addVideo("g1", { shot: shotId });
    const take = listShots(projectId, undefined, db)[0].current_take!;
    expect(take.thumb_path).toBe(`${take.file_path}?thumbnail=1`);
  });

  it("hands the choice back to the newest when the pin is cleared", () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });
    setPinnedTake(shotId, v("g1"), db);

    setPinnedTake(shotId, null, db);

    expect(listShots(projectId, undefined, db)[0].current_take?.id).toBe(v("g2"));
  });

  it("drops a pin whose clip has gone, rather than leaving the shot pointing at nothing", () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });
    setPinnedTake(shotId, v("g1"), db);
    // The pinned file left the folder (moved away by hand); shot.json still names it.
    fs.rmSync(path.join(projectRoot(projectId, db), ...paths.g1.split("/")));

    expect(listShots(projectId, undefined, db)[0].current_take?.id).toBe(v("g2"));
    expect(favoriteOf(shotId)).toBeNull();
  });
});

describe("a shot with no take", () => {
  it("a shot with no video reports none", () => {
    expect(listShots(projectId, undefined, db)[0].current_take).toBeFalsy();
  });
});
