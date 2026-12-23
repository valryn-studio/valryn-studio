import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import path from "path";
import { migrate } from "../src/server/db/migrate";
import { createProject, generationOf, writeProjectMedia } from "./helpers/project";
import { getShot } from "../src/server/project/shots";
import { projectModel } from "../src/server/project-fs/model";
import { createScene } from "../src/server/project/scenes";
import { createShot, listShots, setPinnedTake } from "../src/server/project/shots";
import { resolveCut } from "../src/server/project-fs/cut";
import { getProjectRoot } from "../src/server/project-fs/registry";

/**
 * One rule answers "which clip does this shot show" — `currentTake()`: the pin,
 * else the newest take that is not a cutout — and every surface binds it.
 *
 * The spine and the assembled film once had their own versions and disagreed,
 * which is the kind of difference you only find at export. This file drives
 * both rather than reading the rule.
 */

let db: Database.Database;
let projectId: string;
let shotId: string;

vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

/** Clip ids by the name a test gives them. */
const ids: Record<string, string> = {};

/** A take in the shot's takes/ folder, named `<name>.mp4`; `mode` is what made it when not a render. */
function addVideo(name: string, options: { shot?: string | null; at?: string; mode?: string | null } = {}) {
  const created = options.at ?? new Date(Date.now() + Number(name.replace(/\D/g, "") || 0) * 1000).toISOString();
  const folder = `${projectModel(projectId, db)!.shots.find((shot) => shot.id === options.shot)!.folder}/takes`;
  ids[name] = writeProjectMedia(
    projectId,
    `${folder}/${name}.mp4`,
    {
      created_at: created,
      ...(options.mode ? { prompt_mode: options.mode } : {}),
    },
    { db },
  ).id;
  return ids[name];
}

const spineClip = () => {
  const id = listShots(projectId, undefined, db)[0].current_take?.id ?? null;
  return Object.keys(ids).find((name) => ids[name] === id) ?? id;
};
const assembledClips = async () =>
  (await resolveCut(getProjectRoot(projectId, db)!.absolute_path)).items.map((item) => path.basename(item.path ?? ""));

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  projectId = createProject({ name: "Agreement" }, db).id;
  const scene = createScene(projectId, "Scene 1", undefined, null, db);
  shotId = createShot({ project_id: projectId, scene_id: scene.id }, db).id;
});

afterEach(() => {
  db.close();
  for (const key of Object.keys(ids)) delete ids[key];
});

describe("a transparent cutout is not the clip the shot shows", () => {
  it("leaves the render current when a background is removed from it", async () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId, mode: "remove_bg" });

    // Newest by date is the cutout, and it is still visible in the folder.
    expect(projectModel(projectId, db)!.generations.filter((item) => item.shot_id === shotId)).toHaveLength(2);

    expect(spineClip()).toBe("g1");
    expect(await assembledClips()).toEqual(["g1.mp4"]);
  });

  it("hands the slot to the composite that follows, with nothing pinned", async () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId, mode: "remove_bg" });
    addVideo("g3", { shot: shotId, mode: "add_bg" });

    expect(spineClip()).toBe("g3");
    expect(await assembledClips()).toEqual(["g3.mp4"]);
    /*
      And no pin was written to achieve it. The worker used to pin the parent
      take so the cutout could not displace it, which froze the shot: the
      composite never claimed the slot and no later render did either.
    */
    expect(getShot(shotId, db)!.pinned_take_id).toBeNull();
  });

  it("still shows a cutout the user pinned by hand", async () => {
    addVideo("g1", { shot: shotId });
    const cutout = addVideo("g2", { shot: shotId, mode: "remove_bg" });
    setPinnedTake(shotId, cutout, db);

    expect(spineClip()).toBe("g2");
    expect(await assembledClips()).toEqual(["g2.mp4"]);
  });
});

describe("the spine and the film agree", () => {
  it("agrees on the newest when nothing is pinned", async () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });

    expect(spineClip()).toBe("g2");
    expect(await assembledClips()).toEqual(["g2.mp4"]);
  });

  it("agrees on a pin", async () => {
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });
    setPinnedTake(shotId, ids.g1, db);

    expect(spineClip()).toBe("g1");
    expect(await assembledClips()).toEqual(["g1.mp4"]);
  });
});

describe("pinning a video take", () => {
  it("does not disturb the shot's audio", async () => {
    /*
      A shot folder holds audio too — an extracted track, a replacement line —
      and it keeps its own favorite. Pinning a video must not touch it.
    */
    addVideo("g1", { shot: shotId });
    addVideo("g2", { shot: shotId });
    const folder = projectModel(projectId, db)!.shots.find((shot) => shot.id === shotId)!.folder;
    const audio = writeProjectMedia(projectId, `${folder}/audio/a1.wav`, { favorite: true }, { db });

    setPinnedTake(shotId, ids.g1, db);

    expect(generationOf(projectId, audio.id, db)!.is_favorite).toBe(1);
  });
});
