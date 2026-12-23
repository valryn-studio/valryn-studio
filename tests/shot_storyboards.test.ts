import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import Database from "better-sqlite3";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/fal/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/fal/client")>()),
  generateImageWithFal: vi.fn(),
  downloadMediaFile: vi.fn(),
  resolveFalApiKey: () => "test-key",
}));

const { migrate } = await import("../src/server/db/migrate");
const { createProject, projectRoot, stageFile, writeProjectMedia } = await import("./helpers/project");
const { projectModel } = await import("../src/server/project-fs/model");
const { createAsset, createAssetImage, listAssets } = await import("../src/server/project/assets");
const { countProjectImageStacks, listProjectImages } = await import("../src/server/project/media-library");
const { createScene } = await import("../src/server/project/scenes");
const { updateProject } = await import("../src/server/db/accessors/projects");
const { createShot, getShot, deleteShot, updateShot, attachAssetToShot } = await import("../src/server/project/shots");
const { enqueueFolderShotStoryboard } = await import("../src/server/queue/intake");
const { scanProjectSync } = await import("../src/server/project-fs/scan");
const { JobQueueWorker } = await import("../src/server/queue/worker");
const { validateWorkerDispatch } = await import("../src/server/queue/dispatch-rules");
const fal = await import("../src/server/fal/client");

let projectId: string;
let sceneId: string;

/** A drawn frame in the shot's storyboards/ folder, as a storyboard render leaves it. */
function writeFrame(shotId: string, name: string, role: "opening" | "closing" = "opening") {
  const folder = projectModel(projectId, db)!.shots.find((shot) => shot.id === shotId)!.folder;
  return writeProjectMedia(projectId, `${folder}/storyboards/${name}`, { role }, { db });
}

function plannedShot(extra: Record<string, unknown> = {}) {
  return createShot(
    {
      project_id: projectId,
      scene_id: sceneId,
      mode: "Ref2VA",
      duration_s: 6,
      description: "Mother holds the baby",
      intent: {
        action: "She holds him.",
        shot_size: "medium",
        storyboards: { first: "母亲 sits holding the baby.", last: "母亲 looks up." },
        ...extra,
      } as any,
      status: "ready",
    },
    db,
  );
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  projectId = createProject({ name: "Storyboards", aspect_ratio: "16:9", video_quality: "768p" }, db).id;
  sceneId = createScene(projectId, "Birth", undefined, null, db).id;
  vi.clearAllMocks();
});
afterEach(() => db.close());

describe("shot storyboard folders", () => {
  it("files frames as ordinary images in one storyboard folder per shot", () => {
    const shot = plannedShot();
    const a = writeFrame(shot.id, "opening-01.png");
    const b = writeFrame(shot.id, "closing-01.png", "closing");

    const folders = listAssets(projectId, "storyboard", db);
    expect(folders).toHaveLength(1);
    expect(folders[0]).toMatchObject({ shot_id: shot.id, image_count: 2 });
    const images = listProjectImages(projectId, "storyboard", db);
    const byId = (id: string) => images.find((image) => image.id === id)!;
    expect([byId(a.id).asset_id, byId(b.id).asset_id]).toEqual([folders[0].id, folders[0].id]);
    expect([byId(a.id).role, byId(b.id).role]).toEqual(["opening", "closing"]);
    expect(
      listProjectImages(projectId, "storyboard", db)
        .map((image) => image.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
    expect(countProjectImageStacks(projectId, db)).toMatchObject({ storyboard: 2, all: 2 });
  });

  it("never sets the shot's frames", () => {
    const shot = plannedShot();
    writeFrame(shot.id, "opening-01.png");
    expect(getShot(shot.id, db)!.intent.frame_anchors).toEqual({ start: null, end: null });
    expect(getShot(shot.id, db)!.mode).toBe("Ref2VA");
  });

  it("trashes a shot's storyboard folder and files before deleting the shot", () => {
    const shot = plannedShot();
    const frame = writeFrame(shot.id, "opening-01.png");
    deleteShot(shot.id, projectId, db);
    expect(fs.existsSync(path.join(projectRoot(projectId, db), ...frame.path.split("/")))).toBe(false);
    expect(listAssets(projectId, "storyboard", db)).toEqual([]);
    expect(listProjectImages(projectId, "storyboard", db)).toEqual([]);
  });
});

describe("storyboard jobs", () => {
  it("pass the worker's destination check", () => {
    const routing = { schema_version: 2, provider: "fal", model_id: "openai/gpt-image-2.6/sunburst/text-to-image" };
    const folder = { target_id: "s", target_kind: "shot", subfolder: "storyboards", role: "closing" };
    expect(() => validateWorkerDispatch("image_generate", { routing, folder }, "fal")).not.toThrow();
    expect(() => validateWorkerDispatch("image_generate", { routing }, "fal")).toThrow();
  });

  it("file their output into the shot's storyboard folder", async () => {
    const shot = plannedShot();
    const png = await sharp({ create: { width: 64, height: 36, channels: 3, background: "#333" } })
      .png()
      .toBuffer();
    vi.mocked(fal.generateImageWithFal).mockResolvedValue("https://fal.media/frame.png");
    vi.mocked(fal.downloadMediaFile).mockImplementation(async (_url: string, localPath: string) => {
      fs.writeFileSync(localPath, png);
    });
    const params = {
      routing: {
        schema_version: 2,
        provider: "fal",
        connection_id: "fal-default",
        model_id: "openai/gpt-image-2.6/sunburst/text-to-image",
      },
      folder: { target_id: shot.id, target_kind: "shot", subfolder: "storyboards", role: "opening" },
      prompt: "frame prompt",
      seed: 7,
      width: 1344,
      height: 768,
    };
    const jobId = crypto.randomUUID();
    db.prepare("INSERT INTO jobs(id,project_id,type,status,params_json,created_at) VALUES(?,?,'image_generate','queued',?,'now')").run(
      jobId,
      projectId,
      JSON.stringify(params),
    );
    const worker: any = new JobQueueWorker(false);
    await worker.processFalJob(db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId), db, "fal-default", "key");
    worker.stopPolling();

    const [frame] = listProjectImages(projectId, "storyboard", db);
    expect(frame).toMatchObject({
      role: "opening",
      prompt: "frame prompt",
      seed: 7,
      width: 64,
      height: 36,
      source_job_id: jobId,
      source: "generation",
    });
  });
});

describe("storyboard intake", () => {
  let mother: { id: string };
  let room: { id: string };

  beforeEach(() => {
    db.prepare("UPDATE backends SET last_status = 'connected' WHERE id = 'local-default'").run();
    mother = createAsset({ project_id: projectId, kind: "character", name: "母亲" }, db);
    room = createAsset({ project_id: projectId, kind: "location", name: "老屋卧房" }, db);
  });

  function attach(shotId: string, assetIds: string[]) {
    assetIds.forEach((assetId) => attachAssetToShot(shotId, assetId, {}, db));
  }
  const still = (assetId: string, name: string) =>
    createAssetImage({ asset_id: assetId, file_path: stageFile(projectId, name), source: "generation" }, db);
  // The cast rules, byte-for-byte prompts and refusals are covered through MCP; these pin the Local render.
  const enqueue = (shotId: string, slot: "start" | "end") =>
    enqueueFolderShotStoryboard({ scan: scanProjectSync(projectRoot(projectId, db)), shotId, slot, notify: false, db });

  it("renders at the image quality with the cast first and a tagged prompt on Local", () => {
    const shot = plannedShot();
    attach(shot.id, [room.id, mother.id]);
    const motherStill = still(mother.id, "mother.png");
    const roomStill = still(room.id, "room.png");

    const result = enqueue(shot.id, "start");
    const job = db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(result.jobIds[0]) as { params_json: string };
    const params = JSON.parse(job.params_json);

    expect(params.folder).toMatchObject({ target_id: shot.id, subfolder: "storyboards", role: "opening" });
    expect(params.shot_id).toBeUndefined();
    // The 1080p image frame, not the 768p video frame the project also has.
    expect([params.width, params.height]).toEqual([1920, 1088]);
    expect(params.routing.model_id).toBe("qwen-image-2.1");
    expect(params.reference_images).toEqual([motherStill.file_path, roomStill.file_path]);
    expect(params.prompt).toContain("<image1> is the character 母亲");
    expect(params.prompt).toContain("<image2> is the location 老屋卧房");
    const encoder = Object.values(params.promptGraph).find((node: any) => node.class_type === "TextEncodeQwenImage21") as any;
    expect(encoder.inputs.prompt).toBe(params.prompt);
  });

  it("draws a portrait storyboard at 1080p in a 2K project, not the project's image quality or the 768p video frame", () => {
    updateProject(projectId, { aspect_ratio: "9:16", image_quality: "2K" }, db);
    const shot = plannedShot();
    attach(shot.id, [mother.id]);
    still(mother.id, "mother.png");

    const result = enqueue(shot.id, "start");
    const params = JSON.parse(
      (db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(result.jobIds[0]) as { params_json: string }).params_json,
    );

    expect([params.width, params.height]).toEqual([1088, 1920]);
    expect(params.quality).toBe("1080p");
  });

  it("draws the closing frame from the shot's Start frame alone", () => {
    const shot = plannedShot();
    attach(shot.id, [mother.id, room.id]);
    still(mother.id, "mother.png");
    still(room.id, "room.png");
    // A drawn frame the user has not set is not the Start frame.
    writeFrame(shot.id, "opening-01.png");
    expect(() => enqueue(shot.id, "end")).toThrow(/opening still first/);
    const opening = writeProjectMedia(projectId, "unassigned/images/open.png", {}, { db }).stored;
    const current = getShot(shot.id, db)!;
    updateShot(shot.id, { mode: "I2VA", intent: { ...current.intent, frame_anchors: { start: opening } } }, db);
    const result = enqueue(shot.id, "end");
    // The cast's sheets are not sent again: the opening frame already has them,
    // and a person handed twice was drawn twice.
    expect(result.referenceImages).toEqual([opening]);
    expect(result.prompt).toContain("The same shot as <image1>, moments later");
    expect(result.prompt).not.toContain("is the character");
  });

  it("refuses a shot with no plan for the frame", () => {
    const shot = createShot(
      { project_id: projectId, scene_id: sceneId, mode: "Ref2VA", duration_s: 5, intent: { action: "x" } as any, status: "ready" },
      db,
    );
    expect(() => enqueue(shot.id, "start")).toThrow(/No opening frame is planned/);
  });
});
