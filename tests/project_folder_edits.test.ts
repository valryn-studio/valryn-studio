import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  The workspace reads a project folder and writes its edits straight into its
  files. These tests drive the same accessors the screens use and check the
  files, and that a change made to the files is what the accessors return.
*/

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
// Deleting sends folders to the OS Trash; in tests they are removed instead.
vi.mock("../src/server/media/system-trash", async () => {
  const fs = await import("node:fs");
  return {
    moveManyToSystemTrash: (paths: string[]) => {
      for (const p of paths) fs.rmSync(p, { recursive: true, force: true });
      return [];
    },
  };
});

const { MEDIA_ROOT } = await import("../src/server/media/paths");
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { fileStagedMedia } = await import("../src/server/project-fs/file-media");
const shots = await import("../src/server/project/shots");
const scenes = await import("../src/server/project/scenes");
const assets = await import("../src/server/project/assets");

const roots: string[] = [];
let root: string;
let projectId: string;
const ids = {
  hero: crypto.randomUUID(),
  house: crypto.randomUUID(),
  sceneA: crypto.randomUUID(),
  sceneB: crypto.randomUUID(),
  shot1: crypto.randomUUID(),
  shot2: crypto.randomUUID(),
  sheet: crypto.randomUUID(),
  take: crypto.randomUUID(),
  speech: crypto.randomUUID(),
};
const shot1 = () => join(root, "scenes", "01-arrival", "shots", "01-door");
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

async function put(file: string, content: string) {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
}

async function writeJson(file: string, value: unknown) {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, JSON.stringify(value, null, 2));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-folder-"));
  roots.push(root);
  projectId = crypto.randomUUID();
  await writeJson(join(root, "valryn.json"), {
    format: 1,
    id: projectId,
    name: "Folder Film",
    aspect_ratio: "16:9",
    video_quality: "768p",
    image_quality: "1080p",
    style_preset: "cinematic",
  });
  await writeFile(join(root, "script.md"), "INT. HOUSE - NIGHT");
  await writeJson(join(root, "characters", "hero", "character.json"), {
    id: ids.hero,
    name: "Hero",
    description: "A tall woman",
    favorite: "images/sheet-01.png",
    voice: { id: "English_expressive_narrator", name: "Narrator" },
    agent_note: "keep me",
  });
  await put(join(root, "characters", "hero", "images", "sheet-01.png"), "sheet");
  await writeJson(join(root, "characters", "hero", "images", "sheet-01.json"), {
    id: ids.sheet,
    kind: "image",
    role: "sheet",
    created_at: "2026-09-01T00:00:00.000Z",
    origin: "valryn",
    prompt: "sheet prompt",
  });
  await writeJson(join(root, "locations", "house", "location.json"), { id: ids.house, name: "House" });
  await writeJson(join(root, "scenes", "01-arrival", "scene.json"), { id: ids.sceneA, name: "Arrival" });
  await writeJson(join(root, "scenes", "02-departure", "scene.json"), { id: ids.sceneB, name: "Departure" });
  await writeJson(join(shot1(), "shot.json"), {
    id: ids.shot1,
    description: "Door",
    action: "Hero opens the door.",
    shot_size: "medium",
    duration_s: 5,
    cast: { characters: ["Hero"], locations: ["House"], objects: [] },
    dialogue: [{ speaker: "Hero", language: "English", text: "Hello." }],
    storyboard_plan: { first: "Hero at the door.", last: null, continues_previous: false },
    conditioning: { mode: "start", start: "storyboards/opening-01.png" },
    pinned_take: "takes/take-01.mp4",
    agent_note: "untouched",
  });
  await put(join(shot1(), "storyboards", "opening-01.png"), "opening");
  await put(join(shot1(), "takes", "take-01.mp4"), "take");
  await writeJson(join(shot1(), "takes", "take-01.json"), {
    id: ids.take,
    kind: "video",
    role: "take",
    created_at: "2026-09-02T00:00:00.000Z",
    origin: "valryn",
    prompt: "take prompt",
  });
  await put(join(shot1(), "audio", "speech-01.mp3"), "speech");
  await writeJson(join(shot1(), "audio", "speech-01.json"), {
    id: ids.speech,
    kind: "audio",
    role: "speech",
    created_at: "2026-09-03T00:00:00.000Z",
    origin: "valryn",
    prompt: "Hello.",
    settings: { voice_id: "English_expressive_narrator" },
  });
  await writeJson(join(root, "scenes", "02-departure", "shots", "01-road", "shot.json"), {
    id: ids.shot2,
    description: "Road",
    action: "Hero walks away.",
    duration_s: 5,
  });

  db = new Database(":memory:");
  db.exec(getSchemaSql());
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db.close();
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
  await rm(join(MEDIA_ROOT, projectId), { recursive: true, force: true });
});

test("the screens read a folder as its files say", async () => {
  const list = shots.listShots(projectId, undefined, db);
  expect(list.map((shot) => shot.id)).toEqual([ids.shot1, ids.shot2]);
  const door = shots.getShot(ids.shot1, db)!;
  expect(door.mode).toBe("I2VA");
  expect(door.intent.frame_anchors?.start).toBe(`/project-media/${projectId}/scenes/01-arrival/shots/01-door/storyboards/opening-01.png`);
  expect(door.pinned_take_id).toBe(ids.take);
  expect(door.attached_assets.map((item) => item.asset_name)).toEqual(["Hero", "House"]);
  expect(assets.getAssetImages(ids.hero, db)).toMatchObject([{ id: ids.sheet, is_favorite: true }]);
  const { getProject } = await import("../src/server/db/accessors/projects");
  expect(getProject(projectId, db)!.script_text).toBe("INT. HOUSE - NIGHT");
});

test("a shot with nothing to render from keeps its generator through the file", async () => {
  const road = join(root, "scenes", "02-departure", "shots", "01-road", "shot.json");
  // No cast would otherwise mean Frames.
  await writeFile(road, JSON.stringify({ ...json(road), generator: "references" }, null, 2));
  expect(shots.getShot(ids.shot2, db)!.mode).toBe("Ref2VA");

  shots.updateShot(ids.shot2, { mode: "T2VA" }, db);
  expect(json(road)).toMatchObject({ generator: "frames", conditioning: null });
});

test("an asset still's framing round-trips through its sidecar", async () => {
  const sidecar = join(root, "characters", "hero", "images", "sheet-01.json");
  await writeFile(sidecar, JSON.stringify({ ...json(sidecar), image_role: "face" }, null, 2));
  expect(assets.getAssetImage(ids.sheet, db)!.role).toBe("face");
});

test("a UI edit reaches the file and leaves every other field the agent wrote alone", () => {
  shots.updateShot(ids.shot1, { prompt_override: "Exactly this prompt." }, db);
  const file = json(join(shot1(), "shot.json"));
  expect(file.video_prompt).toBe("Exactly this prompt.");
  expect(file.agent_note).toBe("untouched");
  expect(file.cast).toEqual({ characters: ["Hero"], locations: ["House"], objects: [] });
  expect(file.conditioning).toEqual({ mode: "start", start: "storyboards/opening-01.png" });
});

test("an edit rereads the file, so a field the agent wrote a moment before is kept", async () => {
  const file = json(join(shot1(), "shot.json"));
  await writeFile(join(shot1(), "shot.json"), JSON.stringify({ ...file, action: "The agent rewrote the action." }, null, 2));
  shots.updateShot(ids.shot1, { description: "UI description" }, db);
  expect(json(join(shot1(), "shot.json"))).toMatchObject({ description: "UI description", action: "The agent rewrote the action." });
  expect(shots.getShot(ids.shot1, db)!.intent.action).toBe("The agent rewrote the action.");
});

test("an edit that would make the file invalid is refused and the file is left as it was", () => {
  const before = readFileSync(join(shot1(), "shot.json"), "utf8");
  expect(() => shots.updateShot(ids.shot1, { intent: { action: "x", shot_size: "extreme" as never } }, db)).toThrow(/shot_size/);
  expect(readFileSync(join(shot1(), "shot.json"), "utf8")).toBe(before);
});

test("favorite and pinned take chosen in the UI are written relative to their folder", async () => {
  shots.setPinnedTake(ids.shot1, null, db);
  await writeFile(join(root, "characters", "hero", "images", "sheet-02.png"), "sheet two");
  const second = assets.getAssetImages(ids.hero, db).find((image) => image.file_path.endsWith("sheet-02.png"))!;
  assets.setAssetFavoriteMedia(ids.hero, second.id, "image", true, db);
  expect(json(join(root, "characters", "hero", "character.json"))).toMatchObject({
    favorite: "images/sheet-02.png",
    agent_note: "keep me",
  });
  expect(json(join(shot1(), "shot.json")).pinned_take).toBeUndefined();

  shots.setPinnedTake(ids.shot1, ids.take, db);
  expect(json(join(shot1(), "shot.json")).pinned_take).toBe("takes/take-01.mp4");
});

test("media staged in the app media folder is filed into the shot folder with a sidecar", async () => {
  const staged = join(MEDIA_ROOT, projectId);
  await mkdir(staged, { recursive: true });
  await writeFile(join(staged, "new-take.mp4"), "rendered");
  const filed = fileStagedMedia(
    projectId,
    join(staged, "new-take.mp4"),
    "video",
    { shotId: ids.shot1 },
    { prompt: "queued prompt", model: "MiniMax-H3" },
    db,
  );
  expect(existsSync(join(staged, "new-take.mp4"))).toBe(false);
  expect(readFileSync(join(shot1(), "takes", "take-02.mp4"), "utf8")).toBe("rendered");
  expect(json(join(shot1(), "takes", "take-02.json"))).toMatchObject({
    id: filed.id,
    kind: "video",
    role: "take",
    prompt: "queued prompt",
    model: "MiniMax-H3",
  });
  expect(filed.file_path).toBe(`/project-media/${projectId}/scenes/01-arrival/shots/01-door/takes/take-02.mp4`);
});

test("a scene and shot created in the UI get folders; deleting a shot trashes its folder", async () => {
  const scene = scenes.createScene(projectId, "Epilogue", undefined, "After.", db);
  const created = shots.createShot({ project_id: projectId, scene_id: scene.id, description: "Last look", duration_s: 6 }, db);
  const sceneFolder = (await readdir(join(root, "scenes"))).find((name) => name.startsWith("03-"))!;
  expect(json(join(root, "scenes", sceneFolder, "scene.json"))).toMatchObject({ id: scene.id, name: "Epilogue", description: "After." });
  const shotFolder = (await readdir(join(root, "scenes", sceneFolder, "shots")))[0];
  expect(shotFolder).toMatch(/^01-/);
  expect(json(join(root, "scenes", sceneFolder, "shots", shotFolder, "shot.json"))).toMatchObject({
    id: created.id,
    description: "Last look",
    duration_s: 6,
  });

  shots.deleteShot(ids.shot2, projectId, db);
  expect(existsSync(join(root, "scenes", "02-departure", "shots", "01-road"))).toBe(false);
  expect(shots.listShots(projectId, undefined, db).map((shot) => shot.id)).toEqual([ids.shot1, created.id]);
});

test("reordering scenes in the UI renumbers their folders and the media paths follow", async () => {
  scenes.reorderScenes(projectId, [ids.sceneB, ids.sceneA], db);
  expect((await readdir(join(root, "scenes"))).sort()).toEqual(["01-departure", "02-arrival"]);
  const door = shots.getShot(ids.shot1, db)!;
  expect(door.intent.frame_anchors?.start).toBe(`/project-media/${projectId}/scenes/02-arrival/shots/01-door/storyboards/opening-01.png`);
  expect(existsSync(join(root, "scenes", "02-arrival", "shots", "01-door", "takes", "take-01.mp4"))).toBe(true);
});

test("moving a shot to another scene moves its folder and renumbers both scenes", async () => {
  shots.reorderShots(projectId, [ids.shot2, ids.shot1], ids.sceneB, db);
  expect(await readdir(join(root, "scenes", "01-arrival", "shots"))).toEqual([]);
  expect((await readdir(join(root, "scenes", "02-departure", "shots"))).sort()).toEqual(["01-road", "02-door"]);
  expect(shots.getShot(ids.shot1, db)!.scene_id).toBe(ids.sceneB);
});

test("a folder left under a temporary reorder name gets its own name back on the next renumber", async () => {
  // A reorder cut off between its two rename passes strands the folder under its temporary name.
  const stranded = `01-.valryn-reorder-${crypto.randomUUID()}`;
  await rename(join(root, "scenes", "01-arrival"), join(root, "scenes", stranded));
  scenes.reorderScenes(projectId, [ids.sceneB, ids.sceneA], db);
  expect((await readdir(join(root, "scenes"))).sort()).toEqual(["01-departure", `02-arrival-${ids.sceneA.slice(0, 8)}`]);
});

test("a shot the agent adds or removes on disk appears in or leaves the lists", async () => {
  const added = crypto.randomUUID();
  await writeJson(join(root, "scenes", "02-departure", "shots", "02-horizon", "shot.json"), {
    id: added,
    description: "Horizon",
    duration_s: 5,
  });
  await rm(join(root, "scenes", "02-departure", "shots", "01-road"), { recursive: true });
  expect(shots.listShots(projectId, ids.sceneB, db).map((shot) => shot.id)).toEqual([added]);
});

test("renaming a character follows through every shot that casts it", async () => {
  assets.updateAsset(ids.hero, { name: "Heroine" }, db);
  expect(json(join(root, "characters", "hero", "character.json"))).toMatchObject({ name: "Heroine", agent_note: "keep me" });
  expect(json(join(shot1(), "shot.json")).cast.characters).toEqual(["Heroine"]);
  expect(shots.getShot(ids.shot1, db)!.attached_assets.map((item) => item.asset_name)).toEqual(["Heroine", "House"]);
});

test("a character saves one Qwen voice, only from an audio sample in the project with its transcript", async () => {
  const file = join(root, "characters", "hero", "character.json");
  const sample = "characters/hero/audio/sample.wav";
  expect(() =>
    assets.updateAsset(ids.hero, { qwen_voice: { reference_audio: "characters/hero/audio/missing.wav", reference_text: "Hi." } }, db),
  ).toThrow("The voice sample must be an audio file in this project.");
  expect(() => assets.updateAsset(ids.hero, { qwen_voice: { reference_audio: "../outside.wav", reference_text: "Hi." } }, db)).toThrow(
    /sample in this project and its exact transcript/,
  );

  await mkdir(join(root, "characters", "hero", "audio"), { recursive: true });
  await writeFile(join(root, sample), "wav");
  expect(() => assets.updateAsset(ids.hero, { qwen_voice: { reference_audio: sample, reference_text: "  " } }, db)).toThrow(
    /exact transcript/,
  );
  assets.updateAsset(ids.hero, { qwen_voice: { reference_audio: sample, reference_text: "Hi.", description: "A low, steady voice" } }, db);
  expect(json(file).qwen_voice).toEqual({ reference_audio: sample, reference_text: "Hi.", description: "A low, steady voice" });
  expect(assets.getAsset(ids.hero, db)!.qwen_voice).toEqual(json(file).qwen_voice);

  assets.updateAsset(ids.hero, { qwen_voice: null }, db);
  expect(json(file).qwen_voice).toBeNull();
});

test("valryn.json and script.md follow the project settings and script", async () => {
  const projects = await import("../src/server/db/accessors/projects");
  projects.updateProject(projectId, { name: "Renamed Film", script_text: "New script." }, db);
  expect(json(join(root, "valryn.json"))).toMatchObject({ id: projectId, name: "Renamed Film", format: 1 });
  expect(await readFile(join(root, "script.md"), "utf8")).toBe("New script.");
});

test("the workspace routes read a folder project and their edits reach its files", async () => {
  const shotsRoute = await import("../app/api/projects/[id]/shots/route");
  const shotRoute = await import("../app/api/projects/[id]/shots/[shotId]/route");
  const listed = await (
    await shotsRoute.GET(new Request(`http://127.0.0.1/api/projects/${projectId}/shots`), { params: Promise.resolve({ id: projectId }) })
  ).json();
  expect(listed.shots.map((shot: { id: string }) => shot.id)).toEqual([ids.shot1, ids.shot2]);

  const response = await shotRoute.PATCH(
    new Request(`http://127.0.0.1/api/projects/${projectId}/shots/${ids.shot1}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt_override: "Typed in the create bar." }),
    }),
    { params: Promise.resolve({ id: projectId, shotId: ids.shot1 }) },
  );
  expect(response.status).toBe(200);
  expect(json(join(shot1(), "shot.json")).video_prompt).toBe("Typed in the create bar.");
});

test("a stale copy left by an interrupted reorder does not show as a second shot", async () => {
  // Sorted by name, the copy comes first; the properly named folder still wins.
  await writeJson(join(root, "scenes", "01-arrival", "shots", "01-.valryn-reorder-0000", "shot.json"), {
    id: ids.shot1,
    description: "Stale door",
    action: "",
    duration_s: 5,
  });
  const list = shots.listShots(projectId, undefined, db);
  expect(list.map((shot) => shot.id)).toEqual([ids.shot1, ids.shot2]);
  expect(list[0].description).toBe("Door");
});

test("an edit never follows a junction out of the project folder", async () => {
  const outside = await mkdtemp(join(tmpdir(), "valryn-outside-"));
  roots.push(outside);
  const sceneId = crypto.randomUUID();
  await writeJson(join(root, "scenes", "03-edge", "scene.json"), { id: sceneId, name: "Edge" });
  symlinkSync(outside, join(root, "scenes", "03-edge", "shots"), "junction");
  expect(() => shots.createShot({ project_id: projectId, scene_id: sceneId }, db)).toThrow(/leaves project folder/);
  expect(await readdir(outside)).toEqual([]);
});

test("reordering keeps a frame that another scene's shot names", async () => {
  // The road shot continues from the door shot's opening frame, named from the project root.
  const road = join(root, "scenes", "02-departure", "shots", "01-road", "shot.json");
  await writeJson(road, {
    ...json(road),
    conditioning: { mode: "start", start: "scenes/01-arrival/shots/01-door/storyboards/opening-01.png" },
  });
  expect(shots.getShot(ids.shot2, db)!.intent.frame_anchors?.start).not.toBeNull();

  scenes.reorderScenes(projectId, [ids.sceneB, ids.sceneA], db);

  const moved = shots.getShot(ids.shot2, db)!;
  expect(moved.intent.frame_anchors?.start).toMatch(/\/storyboards\/opening-01\.png$/);
  const file = json(join(root, "scenes", "01-departure", "shots", "01-road", "shot.json"));
  expect(file.conditioning.start).toBe("scenes/02-arrival/shots/01-door/storyboards/opening-01.png");
});

test("a frame given to a References shot is sent as a reference image, not dropped", async () => {
  const road = join(root, "scenes", "02-departure", "shots", "01-road", "shot.json");
  await writeJson(road, { ...json(road), cast: { characters: ["Hero"], locations: [], objects: [] }, generator: "references" });
  const frame = `/project-media/${projectId}/scenes/01-arrival/shots/01-door/storyboards/opening-01.png`;
  const current = shots.getShot(ids.shot2, db)!;
  shots.updateShot(ids.shot2, { mode: "Ref2VA", intent: { ...current.intent, frame_anchors: { start: frame, end: null } } }, db);
  expect(json(road).conditioning).toEqual({
    mode: "references",
    references: ["scenes/01-arrival/shots/01-door/storyboards/opening-01.png", "Hero"],
  });
  const shot = shots.getShot(ids.shot2, db)!;
  expect(shot.mode).toBe("Ref2VA");
  expect(shot.attached_references!.map((ref) => ref.file_path)).toEqual([frame]);
});
