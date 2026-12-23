import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import os from "os";
import { execFileSync } from "child_process";
import { migrate } from "../src/server/db/migrate";
import { createProject, generationOf } from "./helpers/project";
import { createScene } from "../src/server/project/scenes";
import { createShot, getShot } from "../src/server/project/shots";
import { listProjectVideos } from "../src/server/project/media-library";
// MEDIA_ROOT honours VALRYN_MEDIA_DIR; a hand-built data/assets path does not,
// so an assertion against one was checking a directory nothing ever writes to.
import { projectMediaDir } from "../src/server/media/paths";

let db: Database.Database;

vi.mock("../src/server/db/connection", () => ({
  getDb: () => db,
}));

// Imported after the mock so the routes resolve to the in-memory database.
const { POST: handleShotTakePost } = await import("../app/api/projects/[id]/shots/[shotId]/takes/route");
const { POST: handleVideoPost } = await import("../app/api/projects/[id]/videos/route");

describe("shot and video upload", () => {
  let testProject: any;
  let testScene: any;
  let testShot: any;
  const createdFiles: string[] = [];
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-video-fixture-"));
  const fixturePath = path.join(fixtureDir, "valid.mp4");
  let videoContent: Uint8Array<ArrayBuffer>;

  beforeAll(() => {
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x64:r=24",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=32000:cl=stereo",
      "-t",
      "0.25",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      fixturePath,
    ]);
    videoContent = Uint8Array.from(fs.readFileSync(fixturePath));
  });

  afterAll(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);

    testProject = createProject({ name: "Upload Test Film", aspect_ratio: "16:9" }, db);
    testScene = createScene(testProject.id, "Act 1", undefined, null, db);
    testShot = createShot({ project_id: testProject.id, scene_id: testScene.id, duration_s: 5 }, db);
  });

  afterEach(() => {
    for (const f of createdFiles) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {}
    }
    const projectDir = projectMediaDir(testProject.id);
    if (fs.existsSync(projectDir)) fs.rmSync(projectDir, { recursive: true, force: true });
    db.close();
  });

  it("uploads a video file for a shot, creates generation, and assigns it", async () => {
    const blob = new Blob([videoContent], { type: "video/mp4" });
    const file = new File([blob], "test_take.mp4", { type: "video/mp4" });

    const formData = new FormData();
    formData.append("file", file);

    const request = new Request(`http://localhost:3000/api/projects/${testProject.id}/shots/${testShot.id}/takes`, {
      method: "POST",
      body: formData,
    });

    const params = Promise.resolve({ id: testProject.id, shotId: testShot.id });
    const response = await handleShotTakePost(request, { params });
    expect(response.status).toBe(201);

    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.media_id).toBeDefined();

    /*
      The clip is what the shot shows, and no pin was written to make it so.

      This used to assert `pinned_take_id === media_id`, which is
      the column meaning "the user pinned this by hand". An upload is not a hand
      pin, and writing one froze the shot: the next render was newer and still
      never became current, because a pin outranks it forever.
    */
    const shotAfter = getShot(testShot.id, db);
    expect(shotAfter?.pinned_take_id).toBeNull();
    expect(shotAfter?.current_take?.id).toBe(data.media_id);
    expect(shotAfter?.status).toBe("done");
    expect(shotAfter?.current_take?.file_path).toContain(testProject.id);
    expect(shotAfter?.current_take?.fps).toBeCloseTo(24, 1);
    expect(generationOf(testProject.id, data.media_id, db)!.has_audio).toBe(1);

    // Clean up created file
    if (data.generation?.file_path) {
      const diskPath = path.resolve(process.cwd(), data.generation.file_path.replace(/^\//, ""));
      createdFiles.push(diskPath);
    }
  });

  it("keeps the prior version on the shot when a new one is uploaded", async () => {
    const file1 = new File([videoContent], "take1.mp4", { type: "video/mp4" });
    const form1 = new FormData();
    form1.append("file", file1);

    const req1 = new Request(`http://localhost:3000/api/projects/${testProject.id}/shots/${testShot.id}/takes`, {
      method: "POST",
      body: form1,
    });
    const res1 = await handleShotTakePost(req1, { params: Promise.resolve({ id: testProject.id, shotId: testShot.id }) });
    const data1 = await res1.json();
    const firstGenId = data1.media_id;

    if (data1.generation?.file_path) {
      createdFiles.push(path.resolve(process.cwd(), data1.generation.file_path.replace(/^\//, "")));
    }

    const file2 = new File([videoContent], "take2.mp4", { type: "video/mp4" });
    const form2 = new FormData();
    form2.append("file", file2);

    const req2 = new Request(`http://localhost:3000/api/projects/${testProject.id}/shots/${testShot.id}/takes`, {
      method: "POST",
      body: form2,
    });
    const res2 = await handleShotTakePost(req2, { params: Promise.resolve({ id: testProject.id, shotId: testShot.id }) });
    const data2 = await res2.json();
    const secondGenId = data2.media_id;

    if (data2.generation?.file_path) {
      createdFiles.push(path.resolve(process.cwd(), data2.generation.file_path.replace(/^\//, "")));
    }

    const shotAfter = getShot(testShot.id, db);
    // The newest is in scene, still with nothing pinned.
    expect(shotAfter?.current_take?.id).toBe(secondGenId);
    expect(shotAfter?.pinned_take_id).toBeNull();

    /*
      The first upload stays on the shot, and this reverses what the test
      asserted before. A shot holds every version it has been given; uploading
      another moves which one is in scene and evicts nothing.
    */
    expect(generationOf(testProject.id, firstGenId, db)!.shot_id).toBe(testShot.id);
    expect(generationOf(testProject.id, secondGenId, db)!.shot_id).toBe(testShot.id);
  });

  it("uploads an unassigned video to the project video library", async () => {
    const file = new File([videoContent], "broll.mp4", { type: "video/mp4" });
    const formData = new FormData();
    formData.append("file", file);

    const request = new Request(`http://localhost:3000/api/projects/${testProject.id}/videos`, {
      method: "POST",
      body: formData,
    });

    const response = await handleVideoPost(request, { params: Promise.resolve({ id: testProject.id }) });
    expect(response.status).toBe(201);
    const data = await response.json();
    expect(data.success).toBe(true);

    if (data.generation?.file_path) {
      createdFiles.push(path.resolve(process.cwd(), data.generation.file_path.replace(/^\//, "")));
    }

    const videos = listProjectVideos(testProject.id, "unassigned", db);
    const uploadedVideo = videos.find((v) => v.id === data.media_id);
    expect(uploadedVideo).toBeDefined();
    expect(uploadedVideo?.original_filename).toBe("broll.mp4");
  });
});
