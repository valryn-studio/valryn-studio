import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { createShot, getShot, updateShot, attachReferenceToShot } from "../src/server/project/shots";
import { composeShot } from "../src/server/prompt/compose";
import { resolveShotMode, resolveBaseMode, generatorKindForMode } from "../src/prompt/shot-mode";
import { vi } from "vitest";
import { createScene } from "../src/server/project/scenes";
import { projectModel } from "../src/server/project-fs/model";
import { createProject, projectRoot, writeProjectMedia } from "./helpers/project";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

function setupInMemoryDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(fs.readFileSync(path.resolve(process.cwd(), "src/server/db/schema.sql"), "utf-8"));
  db.prepare("INSERT INTO backends (id, name, kind, url, is_active) VALUES (?, ?, 'local', ?, 0)").run(
    "test-local",
    "Test ComfyUI",
    "http://127.0.0.1:8188",
  );
  return db;
}

let PROJECT: string;
let sceneId: string;
let start: string;
let end: string;

describe("Frames generator — the frame-anchored H3 modes", () => {
  beforeEach(() => {
    db = setupInMemoryDb();
    PROJECT = createProject({ name: "Frames", aspect_ratio: "16:9", video_quality: "768p" }, db).id;
    sceneId = createScene(PROJECT, "Scene 1", undefined, null, db).id;
    start = writeProjectMedia(PROJECT, "unassigned/images/opening.png", {}, { db }).stored;
    end = writeProjectMedia(PROJECT, "unassigned/images/closing.png", {}, { db }).stored;
  });

  const makeShot = (anchors: { start?: string | null; end?: string | null }, mode = "T2VA") =>
    createShot(
      {
        project_id: PROJECT,
        scene_id: sceneId,
        mode: mode as any,
        duration_s: 5,
        intent: { action: "The platform empties.", frame_anchors: anchors },
      },
      db,
    );

  it("previews a shot's references in a 1080p project, whose frame H3 itself refuses", async () => {
    const project = createProject({ name: "Tall", aspect_ratio: "9:16", video_quality: "1080p" }, db).id;
    const scene = createScene(project, "Scene 1", undefined, null, db).id;
    const image = writeProjectMedia(project, "unassigned/images/tram.png", {}, { db }).stored;
    const shot = createShot({ project_id: project, scene_id: scene, mode: "Ref2VA", duration_s: 5, intent: { action: "It leaves." } }, db);
    attachReferenceToShot(shot.id, { ref_kind: "image", file_path: image }, db);
    // The refusal still stands where a graph is built.
    expect(() => composeShot(shot.id, { db, prompt: "x" })).toThrow(/multiples of 32/);
    const { GET } = await import("../app/api/projects/[id]/shots/[shotId]/prompt/route");
    const response = await GET(new Request("http://localhost"), { params: Promise.resolve({ id: project, shotId: shot.id }) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.dimensions).toEqual({ width: 1080, height: 1920 });
    expect(body.ref_labels.map((label: { file_path: string }) => label.file_path)).toEqual([image]);
  });

  it("maps which anchors are filled onto the four base modes", () => {
    expect(resolveBaseMode({})).toBe("T2VA");
    expect(resolveBaseMode({ start })).toBe("I2VA");
    expect(resolveBaseMode({ start, end })).toBe("FL2VA");
    expect(resolveBaseMode({ end })).toBe("L2VA");
    expect(resolveShotMode("references", { start, end })).toBe("Ref2VA");
    expect(generatorKindForMode("L2VA")).toBe("frames");
    expect(generatorKindForMode("Ref2VA")).toBe("references");
  });

  it("wires an anchor that belongs to no asset straight into first_frame", () => {
    const shot = makeShot({ start }, "I2VA");
    const composed = composeShot(shot.id, { db, prompt: "The platform empties from <Picture 1>." });

    expect(composed.shot.mode).toBe("I2VA");
    expect(composed.checkpoint).toBe("minimax_h3_fl2va_pruned_int8_convrot.safetensors");

    const node = composed.graph["30"];
    expect(node.class_type).toBe("MiniMaxH3ImageToVideo");
    const loader = composed.graph[node.inputs.first_frame[0]];
    expect(loader.class_type).toBe("LoadImage");
    // The stored path, so the worker's upload pass can find and push the file.
    expect(loader.inputs.image).toBe(start);
    expect(node.inputs.last_frame).toBeUndefined();
  });

  it("derives the mode from the frames that resolved, not from what shot.json says", () => {
    // start_end, but the closing still is gone — what a trashed frame or a hand edit leaves behind.
    const shot = makeShot({ start, end }, "FL2VA");
    const folder = projectModel(PROJECT, db)!.shots.find((item) => item.id === shot.id)!.folder;
    const file = path.join(projectRoot(PROJECT, db), ...folder.split("/"), "shot.json");
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...json, conditioning: { ...json.conditioning, end: "storyboards/stolen.png" } }));
    const composed = composeShot(shot.id, { db, prompt: "x" });

    expect(composed.shot.mode).toBe("I2VA");
    expect(composed.graph["30"].inputs.last_frame).toBeUndefined();
    expect(JSON.stringify(composed.graph)).not.toContain("stolen.png");
  });

  it("renders text-to-video when both slots are empty", () => {
    const composed = composeShot(makeShot({}).id, { db, prompt: "x" });
    expect(composed.shot.mode).toBe("T2VA");
    expect(composed.graph["30"].inputs.first_frame).toBeUndefined();
    expect(composed.graph["30"].inputs.last_frame).toBeUndefined();
    expect(composed.draft.ref_labels).toEqual([]);
  });

  it("names both anchors under FL2VA and puts them in prompt order", () => {
    const composed = composeShot(makeShot({ start, end }, "FL2VA").id, { db, prompt: "x" });
    expect(composed.shot.mode).toBe("FL2VA");
    const labels = composed.draft.ref_labels.map((l) => [l.label, l.file_path]);
    expect(labels).toEqual([
      ["<Picture 1>", start],
      ["<Picture 2>", end],
    ]);
  });

  /*
    The base node has two image inputs and no reference slots at all. A label
    the graph cannot honour is the uncited-reference bug in reverse: the prompt
    promises the model a picture that is never loaded.
  */
  it("cites no reference under a frame-anchored mode, because none can be wired", () => {
    const shot = makeShot({ start }, "I2VA");
    const backdrop = writeProjectMedia(PROJECT, "unassigned/images/backdrop.png", {}, { db }).stored;
    // A Frames shot keeps no references in shot.json, so adding one is refused rather than dropped.
    expect(() => attachReferenceToShot(shot.id, { ref_kind: "image", file_path: backdrop, label: "Backdrop" }, db)).toThrow(/References/);

    const composed = composeShot(shot.id, { db, prompt: "x" });
    const wired = JSON.stringify(composed.graph);

    expect(composed.draft.ref_labels.map((l) => l.file_path)).toEqual([start]);
    expect(composed.prompt_text).not.toContain("<Picture 2>");
    expect(wired).not.toContain("backdrop.png");

    // Under References the same still is both labelled and wired.
    updateShot(shot.id, { mode: "Ref2VA", intent: { action: "x" } }, db);
    attachReferenceToShot(shot.id, { ref_kind: "image", file_path: backdrop, label: "Backdrop" }, db);
    const asRef = composeShot(getShot(shot.id, db)!.id, { db, prompt: "x" });
    expect(asRef.draft.ref_labels.map((l) => l.file_path)).toContain(backdrop);
    expect(JSON.stringify(asRef.graph)).toContain("backdrop.png");
  });
});
