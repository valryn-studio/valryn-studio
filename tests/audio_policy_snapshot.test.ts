import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";

const testMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-audio-policy-test-"));
process.env.VALRYN_MEDIA_DIR = testMediaDir;

// Remove only this file's unique mkdtemp fixture directory after its tests finish.
afterAll(() => {
  delete process.env.VALRYN_MEDIA_DIR;
  fs.rmSync(testMediaDir, { recursive: true, force: true });
});

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const { migrate } = await import("../src/server/db/migrate");
const { getProject } = await import("../src/server/db/accessors/projects");
const { createProject } = await import("./helpers/project");
const { createScene } = await import("../src/server/project/scenes");
const { createShot } = await import("../src/server/project/shots");
const { resolveShotInputs, buildShotGenerationSnapshot } = await import("../src/server/prompt/snapshot");

/**
 * Task 10 — `has_audio` is derived from the project's own audio policy, never
 * hardcoded. An older project with no stored policy yields `undefined`
 * (unknown stays unknown) rather than a guessed `true`.
 */
describe("snapshot has_audio honesty", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  function makeShot(audioOverrides?: {
    audio_dialogue?: "native" | "post";
    audio_music?: "native" | "post";
    audio_sfx?: "native" | "post";
  }) {
    const project = createProject({ name: "Audio Test", aspect_ratio: "16:9", ...audioOverrides }, db);
    const scene = createScene(project.id, "Scene 1", undefined, "desc", db);
    const shot = createShot(
      {
        project_id: project.id,
        scene_id: scene.id,
        mode: "T2VA",
        duration_s: 5,
        description: "A shot",
        intent: { action: "Something happens." },
      },
      db,
    );
    return { project, shot };
  }

  it("yields has_audio: true for a project with a native-audio policy", () => {
    const { shot } = makeShot({ audio_dialogue: "native" });
    const inputs = resolveShotInputs(shot.id, { db });
    const snapshot = buildShotGenerationSnapshot(inputs, { profile: "release", provider: "fal" } as any);
    expect(snapshot.output.has_audio).toBe(true);
  });

  it("yields undefined when the project's audio policy is unset (an older project), and never touches the stored settings", () => {
    const { project, shot } = makeShot();
    const inputs = resolveShotInputs(shot.id, { db });
    // Simulate an older project row that predates the audio-policy columns:
    // the fields are genuinely absent from the object, not merely "post"/"native" defaults.
    delete (inputs.project as any).audio_dialogue;
    delete (inputs.project as any).audio_music;
    delete (inputs.project as any).audio_sfx;

    const before = getProject(project.id, db);

    const snapshot = buildShotGenerationSnapshot(inputs, { profile: "release", provider: "fal" } as any);
    expect(snapshot.output.has_audio).toBeUndefined();

    // The project's own stored settings are untouched by this derivation.
    const after = getProject(project.id, db);
    expect(after).toEqual(before);
  });
});
