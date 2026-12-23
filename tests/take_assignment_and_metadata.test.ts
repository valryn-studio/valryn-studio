import { it, expect, beforeEach, afterEach, vi, describe, beforeAll, afterAll } from "vitest";
import Database from "better-sqlite3";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import os from "os";
import { execFileSync } from "child_process";
import { migrate } from "../src/server/db/migrate";
import { createProject, generationOf, writeProjectMedia } from "./helpers/project";
import { projectModel } from "../src/server/project-fs/model";
import { createAsset } from "../src/server/project/assets";
import { createScene } from "../src/server/project/scenes";
import { createShot, assignShotTake, setPinnedTake, getShot } from "../src/server/project/shots";
import { projectMediaDir } from "../src/server/media/paths";
import * as probeModule from "../src/server/media/probe";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/queue/worker", () => ({
  getQueueWorker: () => ({
    getBackendState: () => ({ active: "local-default", healthy: true }),
  }),
  queueJob: vi.fn(),
}));

const takesRoute = await import("../app/api/projects/[id]/shots/[shotId]/takes/route");
const videosRoute = await import("../app/api/projects/[id]/videos/route");
const referencesRoute = await import("../app/api/projects/[id]/references/route");
const queueRoute = await import("../app/api/queue/route");

/** A video or audio file in its owner's folder — a shot's, an asset's, or unassigned — as a render or upload leaves it. */
function insertGen(data: {
  id?: string;
  project_id: string;
  shot_id?: string | null;
  asset_id?: string | null;
  media_kind?: string;
  file_path?: string;
  name?: string;
  created_at?: string;
  duration_s?: number | null;
}) {
  const id = data.id || crypto.randomUUID();
  const audio = data.media_kind === "audio";
  const model = projectModel(data.project_id, db)!;
  const folder = data.shot_id
    ? `${model.shots.find((shot) => shot.id === data.shot_id)!.folder}/${audio ? "audio" : "takes"}`
    : data.asset_id
      ? `${model.assets.find((asset) => asset.id === data.asset_id)!.folder}/${audio ? "audio" : "videos"}`
      : `unassigned/${audio ? "audio" : "videos"}`;
  const written = writeProjectMedia(
    data.project_id,
    `${folder}/${id.slice(0, 8)}.${audio ? "wav" : "mp4"}`,
    {
      id,
      name: data.name || "Test Take",
      created_at: data.created_at || new Date().toISOString(),
      ...(data.duration_s !== null ? { settings: { duration_s: data.duration_s ?? 4 } } : {}),
    },
    { db },
  );
  return { ...data, id, file_path: written.stored };
}

describe("take assignment accessors respect project and single ownership", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  it("assignShotTake refuses cross-project assignment and leaves rows unchanged", () => {
    const projectA = createProject({ name: "Project A" }, db);
    const projectB = createProject({ name: "Project B" }, db);
    const sceneB = createScene(projectB.id, "Scene B", undefined, null, db);
    const shotB = createShot({ project_id: projectB.id, scene_id: sceneB.id }, db);

    const genA = insertGen({
      project_id: projectA.id,
      media_kind: "video",
      file_path: "/data/assets/a.mp4",
    });

    // Attempting to assign project A's video to project B's shot must throw 409
    expect(() => assignShotTake(shotB.id, genA.id, db)).toThrow(/different project/i);

    // Nothing moved: the video is still unassigned in its own project, and the shot has no take.
    const genAfter = generationOf(projectA.id, genA.id, db)!;
    expect(genAfter.shot_id).toBeNull();
    expect(genAfter.asset_id).toBeNull();

    const shotAfter = getShot(shotB.id, db)!;
    expect(shotAfter.status).toBe("ready");
    expect(shotAfter.pinned_take_id).toBeNull();
  });

  it("setPinnedTake refuses cross-project pinning and leaves rows unchanged", () => {
    const projectA = createProject({ name: "Project A" }, db);
    const projectB = createProject({ name: "Project B" }, db);
    const sceneB = createScene(projectB.id, "Scene B", undefined, null, db);
    const shotB = createShot({ project_id: projectB.id, scene_id: sceneB.id }, db);

    const genA = insertGen({
      project_id: projectA.id,
      media_kind: "video",
      file_path: "/data/assets/a.mp4",
    });

    expect(() => setPinnedTake(shotB.id, genA.id, db)).toThrow(/different project/i);

    expect(getShot(shotB.id, db)!.pinned_take_id).toBeNull();
  });

  it("assignShotTake refuses non-existent shot and non-existent generation", () => {
    const project = createProject({ name: "P" }, db);
    const scene = createScene(project.id, "Scene", undefined, null, db);
    const shot = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const gen = insertGen({ project_id: project.id, media_kind: "video" });

    expect(() => assignShotTake("non-existent-shot", gen.id, db)).toThrow(/shot not found/i);
    expect(shot.id).toBeTruthy();
    expect(() => assignShotTake(shot.id, "non-existent-gen", db)).toThrow(/generation not found/i);
  });

  it("assignShotTake enforces single-ownership and does NOT set pinned_take_id or is_favorite", () => {
    const project = createProject({ name: "Test P" }, db);
    const scene = createScene(project.id, "Scene 1", undefined, null, db);
    const shot1 = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const shot2 = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const asset = createAsset({ project_id: project.id, kind: "character", name: "Hero" }, db);

    // Generation owned by asset
    const genAsset = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/test1.mp4",
      asset_id: asset.id,
    });

    expect(() => assignShotTake(shot1.id, genAsset.id, db)).toThrow(/asset/i);

    // Generation owned by shot2
    const genShot2 = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/test2.mp4",
      shot_id: shot2.id,
    });

    expect(() => assignShotTake(shot1.id, genShot2.id, db)).toThrow(/another shot/i);

    // Unassigned video succeeds
    const genUnassigned = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/test3.mp4",
    });

    assignShotTake(shot1.id, genUnassigned.id, db);

    const updatedShot = getShot(shot1.id, db)!;
    expect(updatedShot.status).toBe("done");
    expect(updatedShot.pinned_take_id).toBeNull();

    const updatedGen = generationOf(project.id, genUnassigned.id, db)!;
    expect(updatedGen.shot_id).toBe(shot1.id);
    expect(updatedGen.is_favorite).toBe(0);
  });

  it("setPinnedTake refuses to steal media owned by an asset or another shot", () => {
    const project = createProject({ name: "Test P" }, db);
    const scene = createScene(project.id, "Scene 1", undefined, null, db);
    const shot1 = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const shot2 = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const asset = createAsset({ project_id: project.id, kind: "character", name: "Hero" }, db);

    const genAsset = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/asset_vid.mp4",
      asset_id: asset.id,
    });
    expect(() => setPinnedTake(shot1.id, genAsset.id, db)).toThrow(/asset/i);

    const genShot2 = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/shot2_vid.mp4",
      shot_id: shot2.id,
    });
    expect(() => setPinnedTake(shot1.id, genShot2.id, db)).toThrow(/another shot/i);
  });
});

describe("take assignment routes refuse owned media and keep favorites separate", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  it("takes route POST rejects asset-owned and other-shot media with 409", async () => {
    const project = createProject({ name: "Test P" }, db);
    const scene = createScene(project.id, "Scene 1", undefined, null, db);
    const shot1 = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const shot2 = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const asset = createAsset({ project_id: project.id, kind: "character", name: "Hero" }, db);

    const genAsset = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/vid1.mp4",
      asset_id: asset.id,
    });

    const params = { params: Promise.resolve({ id: project.id, shotId: shot1.id }) };
    const reqAsset = new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ media_id: genAsset.id }),
    });
    const resAsset = await takesRoute.POST(reqAsset, params);
    expect(resAsset.status).toBe(409);

    const genShot2 = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/vid2.mp4",
      shot_id: shot2.id,
    });

    const reqShot2 = new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ media_id: genShot2.id }),
    });
    const resShot2 = await takesRoute.POST(reqShot2, params);
    expect(resShot2.status).toBe(409);

    const genUnassigned = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/vid3.mp4",
    });

    // A body that is neither multipart nor JSON is refused before it is read, so a form post cannot assign a take.
    const reqPlain = new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ media_id: genUnassigned.id }),
    });
    expect((await takesRoute.POST(reqPlain, params)).status).toBe(415);
    expect(getShot(shot1.id, db)!.pinned_take_id).toBeNull();

    const reqUnassigned = new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ media_id: genUnassigned.id }),
    });
    const resUnassigned = await takesRoute.POST(reqUnassigned, params);
    expect(resUnassigned.status).toBe(200);

    expect(getShot(shot1.id, db)!.pinned_take_id).toBeNull();
  });

  it("videos route PATCH rejects asset-owned and other-shot media with 409", async () => {
    const project = createProject({ name: "Test P" }, db);
    const scene = createScene(project.id, "Scene 1", undefined, null, db);
    const shot1 = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const shot2 = createShot({ project_id: project.id, scene_id: scene.id }, db);
    const asset = createAsset({ project_id: project.id, kind: "character", name: "Hero" }, db);

    const genAsset = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/patch1.mp4",
      asset_id: asset.id,
    });

    const params = { params: Promise.resolve({ id: project.id }) };
    const reqAsset = new Request("http://localhost/api", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mediaId: genAsset.id, shotId: shot1.id }),
    });
    const resAsset = await videosRoute.PATCH(reqAsset, params);
    expect(resAsset.status).toBe(409);

    const genShot2 = insertGen({
      project_id: project.id,
      media_kind: "video",
      file_path: "/data/assets/patch2.mp4",
      shot_id: shot2.id,
    });

    const reqShot2 = new Request("http://localhost/api", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mediaId: genShot2.id, shotId: shot1.id }),
    });
    const resShot2 = await videosRoute.PATCH(reqShot2, params);
    expect(resShot2.status).toBe(409);
  });
});

describe("video upload records an unknown duration as unknown", () => {
  let testProject: any;
  let testScene: any;
  let testShot: any;
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-probe-fixture-"));
  const fixturePath = path.join(fixtureDir, "test.mp4");
  let videoBytes: Uint8Array;
  const createdFiles: string[] = [];

  beforeAll(() => {
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x64:r=24",
      "-t",
      "0.25",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      fixturePath,
    ]);
    videoBytes = Uint8Array.from(fs.readFileSync(fixturePath));
  });

  afterAll(() => {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);

    testProject = createProject({ name: "Probe Test Project", aspect_ratio: "16:9" }, db);
    testScene = createScene(testProject.id, "Scene 1", undefined, null, db);
    // Shot duration is 12s; prior buggy fallback would invent 12s or 5s!
    testShot = createShot({ project_id: testProject.id, scene_id: testScene.id, duration_s: 12 }, db);
  });

  afterEach(() => {
    for (const f of createdFiles) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {}
    }
    const pDir = projectMediaDir(testProject.id);
    if (fs.existsSync(pDir)) fs.rmSync(pDir, { recursive: true, force: true });
    db.close();
    vi.restoreAllMocks();
  });

  it("persists null duration_s on upload when probeVideoAsync reports null duration", async () => {
    // Spy on probeVideoAsync to return null duration_s (unmeasured probe)
    vi.spyOn(probeModule, "probeVideoAsync").mockResolvedValue({
      fps: 24,
      duration_s: null, // Unmeasured
      width: 1920,
      height: 1080,
      has_audio: false,
      has_alpha: false,
      probed: true,
    });

    const blob = new Blob([videoBytes as any], { type: "video/mp4" });
    const file = new File([blob], "unmeasured.mp4", { type: "video/mp4" });

    const formData = new FormData();
    formData.append("file", file);

    const request = new Request(`http://localhost/api/projects/${testProject.id}/shots/${testShot.id}/takes`, {
      method: "POST",
      body: formData,
    });

    const params = Promise.resolve({ id: testProject.id, shotId: testShot.id });
    const response = await takesRoute.POST(request, { params });
    expect(response.status).toBe(201);

    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.media_id).toBeDefined();

    // The take records no duration: NOT the shot's 12s and NOT a fabricated 5s.
    expect(generationOf(testProject.id, data.media_id, db)!.duration_s).toBeNull();
  });
});

describe("queue listing shows active work", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  it("GET /api/queue returns running and queued jobs even when finished jobs exceed the 50 limit", async () => {
    const project = createProject({ name: "Queue P" }, db);

    const insertJob = db.prepare(`
      INSERT INTO jobs (id, project_id, backend_id, type, status, params_json, created_at, finished_at)
      VALUES (?, ?, NULL, 'video_generate', ?, '{}', ?, ?)
    `);

    for (let i = 0; i < 60; i++) {
      const ts = new Date(Date.now() - (100 - i) * 1000).toISOString();
      insertJob.run(`comp-${i}`, project.id, "done", ts, ts);
    }

    const olderTs = new Date(Date.now() - 500 * 1000).toISOString();
    insertJob.run("running-1", project.id, "running", olderTs, null);
    insertJob.run("queued-1", project.id, "queued", olderTs, null);
    insertJob.run("queued-2", project.id, "queued", olderTs, null);

    const res = await queueRoute.GET(new Request(`http://localhost/api/queue?projectId=${project.id}`));
    expect(res.status).toBe(200);
    const data = await res.json();

    const jobIds = data.jobs.map((j: any) => j.id);
    expect(jobIds).toContain("running-1");
    expect(jobIds).toContain("queued-1");
    expect(jobIds).toContain("queued-2");

    expect(data.jobs[0].id).toBe("running-1");
    expect(["queued-1", "queued-2"]).toContain(data.jobs[1].id);
    expect(["queued-1", "queued-2"]).toContain(data.jobs[2].id);
  });
});

describe("reference listing sorts and pages on the server", () => {
  const ids = {
    a: crypto.randomUUID(),
    b: crypto.randomUUID(),
    c: crypto.randomUUID(),
    unassigned: crypto.randomUUID(),
    assigned: crypto.randomUUID(),
  };
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  it("sorts references by oldest, newest, and name", async () => {
    const project = createProject({ name: "Ref P" }, db);

    insertGen({
      id: ids.a,
      project_id: project.id,
      media_kind: "video",
      name: "Bravo",
      file_path: "/data/assets/b.mp4",
      created_at: "2026-01-02T00:00:00.000Z",
    });

    insertGen({
      id: ids.b,
      project_id: project.id,
      media_kind: "video",
      name: "Alpha",
      file_path: "/data/assets/a.mp4",
      created_at: "2026-01-01T00:00:00.000Z",
    });

    insertGen({
      id: ids.c,
      project_id: project.id,
      media_kind: "video",
      name: "Charlie",
      file_path: "/data/assets/c.mp4",
      created_at: "2026-01-03T00:00:00.000Z",
    });

    const params = { params: Promise.resolve({ id: project.id }) };

    const resOld = await referencesRoute.GET(new Request("http://localhost/api?kind=video&sort=oldest"), params);
    const dataOld = await resOld.json();
    expect(dataOld.items.map((i: any) => i.name)).toEqual(["Alpha", "Bravo", "Charlie"]);

    const resNew = await referencesRoute.GET(new Request("http://localhost/api?kind=video&sort=newest"), params);
    const dataNew = await resNew.json();
    expect(dataNew.items.map((i: any) => i.name)).toEqual(["Charlie", "Bravo", "Alpha"]);

    const resName = await referencesRoute.GET(new Request("http://localhost/api?kind=video&sort=name"), params);
    const dataName = await resName.json();
    expect(dataName.items.map((i: any) => i.name)).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("filters out assigned media when unassigned=true", async () => {
    const project = createProject({ name: "Ref P2" }, db);
    const scene = createScene(project.id, "Scene", undefined, null, db);
    const shot = createShot({ project_id: project.id, scene_id: scene.id }, db);

    insertGen({
      id: ids.unassigned,
      project_id: project.id,
      media_kind: "video",
      name: "Unassigned",
      file_path: "/data/assets/u.mp4",
    });

    insertGen({
      id: ids.assigned,
      project_id: project.id,
      media_kind: "video",
      shot_id: shot.id,
      name: "Assigned",
      file_path: "/data/assets/a.mp4",
    });

    const params = { params: Promise.resolve({ id: project.id }) };
    const res = await referencesRoute.GET(new Request("http://localhost/api?kind=video&unassigned=true"), params);
    const data = await res.json();
    expect(data.items.map((i: any) => i.id)).toEqual([ids.unassigned]);
  });

  it("says when the audio library was cut short by the limit", async () => {
    const project = createProject({ name: "Audio P" }, db);
    for (const day of ["01", "02", "03"]) {
      insertGen({ project_id: project.id, media_kind: "audio", name: `Track ${day}`, created_at: `2026-01-${day}T00:00:00.000Z` });
    }

    const params = { params: Promise.resolve({ id: project.id }) };
    const res = await referencesRoute.GET(new Request("http://localhost/api?kind=audio&limit=2"), params);
    const data = await res.json();
    expect(data.items.length).toBe(2);
    expect(data.has_more).toBe(true);
  });
});
