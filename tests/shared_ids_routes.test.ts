import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, projectRoot } from "./helpers/project";
import { createScene } from "../src/server/project/scenes";
import { createAsset } from "../src/server/project/assets";
import { createShot } from "../src/server/project/shots";
import { projectModel } from "../src/server/project-fs/model";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const { GET: getShotRoute, PATCH: patchShotRoute } = await import("../app/api/projects/[id]/shots/[shotId]/route");
const { POST: attachAssetRoute } = await import("../app/api/projects/[id]/shots/[shotId]/assets/route");
const { GET: getAssetRoute, PATCH: patchAssetRoute } = await import("../app/api/projects/[id]/assets/[assetId]/route");

/**
 * Project B is a copy of A's folder, so its shot and asset carry A's ids, and B
 * was opened last: an id-only lookup finds B first. A request on A must read
 * and write A alone.
 */
let A: string;
let B: string;
let shotId: string;
let assetId: string;

const json = (method: string, body?: unknown) =>
  new Request("http://127.0.0.1:3000/x", {
    method,
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const files = (projectId: string) => {
  const root = projectRoot(projectId, db);
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".json") && entry.name !== "valryn.json") out[path.relative(root, full)] = fs.readFileSync(full, "utf8");
    }
  };
  walk(root);
  return out;
};

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  A = createProject({ name: "Source" }, db).id;
  const sceneId = createScene(A, "Scene 1", undefined, null, db).id;
  shotId = createShot({ project_id: A, scene_id: sceneId }, db).id;
  assetId = createAsset({ project_id: A, kind: "character", name: "Mother" }, db).id;
  B = createProject({ name: "Copy" }, db).id;
  for (const folder of ["scenes", "characters"]) {
    fs.cpSync(path.join(projectRoot(A, db), folder), path.join(projectRoot(B, db), folder), { recursive: true });
  }
  db.prepare("UPDATE project_roots SET last_opened_at = ? WHERE project_id = ?").run("2000-01-01T00:00:00.000Z", A);
  db.prepare("UPDATE project_roots SET last_opened_at = ? WHERE project_id = ?").run("2099-01-01T00:00:00.000Z", B);
});
afterEach(() => db.close());

describe("project routes on a project whose ids another registered project shares", () => {
  it("reads and writes the shot in the project the URL names", async () => {
    const before = files(B);
    const shotParams = { params: Promise.resolve({ id: A, shotId }) };
    expect((await getShotRoute(json("GET"), shotParams)).status).toBe(200);
    expect((await patchShotRoute(json("PATCH", { description: "Only in A" }), { params: Promise.resolve({ id: A, shotId }) })).status).toBe(
      200,
    );
    expect((await attachAssetRoute(json("POST", { asset_id: assetId }), { params: Promise.resolve({ id: A, shotId }) })).status).toBe(200);
    const shot = projectModel(A, db)!.shots.find((item) => item.id === shotId)!;
    expect(shot.description).toBe("Only in A");
    expect(JSON.parse(files(A)[path.join(shot.folder, "shot.json")]).conditioning.references).toEqual(["Mother"]);
    expect(files(B)).toEqual(before);
  });

  it("reads and writes the asset in the project the URL names", async () => {
    const before = files(B);
    expect((await getAssetRoute(json("GET"), { params: Promise.resolve({ id: A, assetId }) })).status).toBe(200);
    expect(
      (await patchAssetRoute(json("PATCH", { appearance_notes: "Grey coat" }), { params: Promise.resolve({ id: A, assetId }) })).status,
    ).toBe(200);
    expect(projectModel(A, db)!.assets.find((item) => item.id === assetId)!.appearance_notes).toBe("Grey coat");
    expect(files(B)).toEqual(before);
  });
});
