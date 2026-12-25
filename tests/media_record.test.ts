import { describe, it, expect, beforeEach, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const { migrate } = await import("../src/server/db/migrate");
const { createProject, projectRoot, stageFile, writeProjectMedia } = await import("./helpers/project");
const { projectModel } = await import("../src/server/project-fs/model");
const { createAsset, createAssetImage } = await import("../src/server/project/assets");
const { createScene } = await import("../src/server/project/scenes");
const { createShot, listShots, attachAssetToShot } = await import("../src/server/project/shots");
const { getMediaRecord, getMediaInputs, MAX_INPUT_IDS } = await import("../src/server/media/record");
const { GET: getInputs } = await import("../app/api/projects/[id]/media/inputs/route");
const { GET } = await import("../app/api/projects/[id]/media/[mediaId]/route");

let projectId: string;
let sceneId: string;

const sha = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

/** An unsorted still in the project folder with these bytes. */
function writeMedia(name: string, content: string): string {
  return writeProjectMedia(projectId, `unassigned/images/${name}`, {}, { db, bytes: content }).stored;
}
const shotFolder = (shotId: string) => projectModel(projectId, db)!.shots.find((item) => item.id === shotId)!.folder;
const sidecarOf = (relative: string) => path.join(projectRoot(projectId, db), ...relative.replace(/\.[a-z0-9]+$/, ".json").split("/"));
function editSidecar(relative: string, fields: Record<string, unknown>) {
  const file = sidecarOf(relative);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...fields }));
}

function shot() {
  return createShot(
    {
      project_id: projectId,
      scene_id: sceneId,
      mode: "Ref2VA",
      duration_s: 6,
      description: "Mother waits",
      intent: { action: "She waits." } as any,
      status: "ready",
    },
    db,
  );
}

function insertJob(
  params: Record<string, unknown>,
  extra: { cost_usd?: number | null; cost_basis?: string | null; request?: string | null } = {},
): string {
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, remote_id, cost_usd, cost_basis, created_at)
    VALUES (?, ?, 'video_generate', 'done', ?, ?, ?, ?, ?)`,
  ).run(
    id,
    projectId,
    JSON.stringify(params),
    extra.request ?? null,
    extra.cost_usd ?? null,
    extra.cost_basis ?? null,
    new Date().toISOString(),
  );
  return id;
}

/** A take in the shot folder: rendered by `jobId`, else uploaded. */
function insertTake(shotId: string, name: string, jobId: string | null): string {
  return writeProjectMedia(projectId, `${shotFolder(shotId)}/takes/${name}`, jobId ? { job_id: jobId } : { origin: "imported" }, { db }).id;
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  projectId = createProject({ name: "Record", aspect_ratio: "16:9", video_quality: "768p" }, db).id;
  sceneId = createScene(projectId, "Birth", undefined, null, db).id;
});

describe("opening storyboard", () => {
  it("is the favorite opening still, else the newest, never a closing one", () => {
    const s = shot();
    expect(listShots(projectId, undefined, db)[0].opening_storyboard).toBeNull();

    const frame = (name: string, role: string, created_at: string) =>
      writeProjectMedia(projectId, `${shotFolder(s.id)}/storyboards/${name}`, { role, created_at }, { db });
    const older = frame("opening-01.png", "opening", "2026-01-01T00:00:00.000Z");
    const newer = frame("opening-02.png", "opening", "2026-01-02T00:00:00.000Z");
    const closing = frame("closing-01.png", "closing", "2026-01-03T00:00:00.000Z");

    expect(listShots(projectId, undefined, db)[0].opening_storyboard).toMatchObject({ id: newer.id, is_favorite: false });

    editSidecar(older.path, { favorite: true });
    expect(listShots(projectId, undefined, db)[0].opening_storyboard).toMatchObject({ id: older.id, is_favorite: true });

    // A favorited closing frame is not a storyboard still.
    editSidecar(older.path, { favorite: false });
    editSidecar(closing.path, { favorite: true });
    expect(listShots(projectId, undefined, db)[0].opening_storyboard?.id).toBe(newer.id);
  });

  it("lists every opening storyboard of the shot in file order, the favorite marked, never a closing frame", () => {
    const s = shot();
    const frame = (name: string, role: string) =>
      writeProjectMedia(projectId, `${shotFolder(s.id)}/storyboards/${name}`, { role, created_at: "2026-01-01T00:00:00.000Z" }, { db });
    const tenth = frame("opening-10.png", "opening");
    const second = frame("opening-02.png", "opening");
    frame("closing-01.png", "closing");
    editSidecar(tenth.path, { favorite: true });
    const listed = listShots(projectId, undefined, db)[0].storyboards!;
    expect(listed.map((item) => [item.id, item.is_favorite])).toEqual([
      [second.id, false],
      [tenth.id, true],
    ]);
    expect(listShots(projectId, undefined, db)[0].takes).toEqual([]);
  });
});

describe("media record", () => {
  it("reads a take's prompt, frames and references from its job, not from the shot", async () => {
    const s = shot();
    const character = createAsset({ project_id: projectId, kind: "character", name: "Mother" } as any, db);
    const refImage = createAssetImage(
      { asset_id: character.id, file_path: stageFile(projectId, "mother.png", "mother"), source: "upload" },
      db,
    );
    const refPath = refImage.file_path;
    const changedPath = writeMedia("room.png", "room-now");
    const startPath = writeMedia("start.png", "start");
    const gonePath = `/project-media/${projectId}/unassigned/images/gone.png`;

    const jobId = insertJob(
      {
        routing: { provider: "fal", model_id: "alibaba/happy-wan/image-to-video" },
        seed: 42,
        snapshot: {
          text: { prompt: "the prompt that was rendered" },
          media: {
            frame_anchors: { start: startPath, start_fingerprint: sha("start"), end: null },
            references: [
              { file_path: refPath, fingerprint: sha("mother"), asset_name: "Mother", kind: "image" },
              { file_path: changedPath, fingerprint: sha("room-then"), kind: "image" },
              { file_path: gonePath, fingerprint: sha("gone"), kind: "image" },
            ],
          },
        },
      },
      { cost_usd: 0.42, cost_basis: "estimated", request: "req-1" },
    );
    const takeId = insertTake(s.id, "take-01.mp4", jobId);

    const record = await getMediaRecord(projectId, takeId, db);
    expect(record).toMatchObject({
      origin: "generated",
      prompt: "the prompt that was rendered",
      provider: "fal",
      model: "alibaba/happy-wan/image-to-video",
      seed: 42,
      cost: { usd: 0.42, basis: "estimated" },
      request_id: "req-1",
    });
    expect(record!.frames.start).toMatchObject({ file_path: startPath, status: "ok" });
    expect(record!.frames.end).toBeNull();
    expect(record!.references.map((ref) => [ref.file_path, ref.status])).toEqual([
      [refPath, "ok"],
      [changedPath, "changed"],
      [gonePath, "missing"],
    ]);
    // A reference still in the library can be opened from the panel.
    expect(record!.references[0]).toMatchObject({ id: refImage.id, name: "Mother" });
  });

  it("has no prompt or references for an upload", async () => {
    const s = shot();
    const takeId = insertTake(s.id, "upload.mp4", null);
    const record = await getMediaRecord(projectId, takeId, db);
    expect(record).toMatchObject({ origin: "uploaded", prompt: null, references: [], frames: { start: null, end: null } });
    expect(record).not.toHaveProperty("cost");
  });

  it("keeps unknown cost null rather than zero", async () => {
    const s = shot();
    const jobId = insertJob({ routing: { provider: "modal", model_id: "wan" } });
    const record = await getMediaRecord(projectId, insertTake(s.id, "m.mp4", jobId), db);
    expect(record!.cost).toBeNull();
  });

  it("prices local work at zero, even when nothing wrote a cost", async () => {
    const s = shot();
    const jobId = insertJob({ routing: { provider: "local", model_id: "qwen" } });
    const record = await getMediaRecord(projectId, insertTake(s.id, "l.mp4", jobId), db);
    expect(record!.cost).toEqual({ usd: 0, basis: "measured" });
  });

  it("does not answer for another project's media", async () => {
    const s = shot();
    const takeId = insertTake(s.id, "t.mp4", null);
    const other = createProject({ name: "Other" }, db).id;
    expect(await getMediaRecord(other, takeId, db)).toBeNull();
    const res = await GET(new Request("http://127.0.0.1/x"), { params: Promise.resolve({ id: other, mediaId: takeId }) });
    expect(res.status).toBe(404);
  });

  it("reads folder media from its sidecar", async () => {
    writeProjectMedia(projectId, "unassigned/images/mother.png", {}, { db, bytes: "mother" });
    const s = shot();
    const image = writeProjectMedia(
      projectId,
      `${shotFolder(s.id)}/storyboards/opening-01.png`,
      {
        role: "opening",
        created_at: "2026-09-26T00:00:00.000Z",
        job_id: insertJob({ snapshot: { text: { prompt: "stale" } } }),
        provider: "fal",
        model: "nano",
        prompt: "sidecar prompt",
        seed: 7,
        request_id: "req-folder",
        cost: { usd: 0.03, basis: "estimated" },
        references: [{ path: "unassigned/images/mother.png", sha256: sha("mother") }],
      },
      { db, bytes: "frame" },
    );

    const record = await getMediaRecord(projectId, image.id, db);
    expect(record).toMatchObject({
      origin: "generated",
      prompt: "sidecar prompt",
      provider: "fal",
      model: "nano",
      seed: 7,
      request_id: "req-folder",
      cost: { usd: 0.03, basis: "estimated" },
    });
    expect(record!.references).toEqual([
      expect.objectContaining({ file_path: `/project-media/${projectId}/unassigned/images/mother.png`, status: "ok" }),
    ]);
  });
});

describe("media inputs for board cards", () => {
  it("lists what a take was made from, not what the shot has attached today", async () => {
    const s = shot();
    const character = createAsset({ project_id: projectId, kind: "character", name: "Mother" } as any, db);
    createAssetImage({ asset_id: character.id, file_path: stageFile(projectId, "mother.png", "mother"), source: "upload" }, db);
    attachAssetToShot(s.id, character.id, {}, db);

    const startPath = writeMedia("start.png", "start");
    const gonePath = `/project-media/${projectId}/unassigned/images/gone.png`;
    const framed = insertTake(
      s.id,
      "framed.mp4",
      insertJob({
        snapshot: {
          text: { prompt: "p" },
          media: { frame_anchors: { start: startPath }, references: [{ file_path: gonePath, kind: "image" }] },
        },
      }),
    );
    const uploaded = insertTake(s.id, "up.mp4", null);

    const inputs = await getMediaInputs(projectId, [framed, uploaded, "not-a-media-id"], db);
    expect(inputs[framed].map((ref) => [ref.file_path, ref.status])).toEqual([
      [startPath, "ok"],
      [gonePath, "missing"],
    ]);
    expect(inputs[uploaded]).toEqual([]);
    expect(inputs).not.toHaveProperty("not-a-media-id");
  });

  it("refuses more ids than the cap rather than trimming", async () => {
    const ids = Array.from({ length: MAX_INPUT_IDS + 1 }, (_, i) => `id-${i}`);
    await expect(getMediaInputs(projectId, ids, db)).rejects.toThrow(/At most/);
    const res = await getInputs(new Request(`http://127.0.0.1/x?ids=${ids.join(",")}`), { params: Promise.resolve({ id: projectId }) });
    expect(res.status).toBe(400);
  });
});
