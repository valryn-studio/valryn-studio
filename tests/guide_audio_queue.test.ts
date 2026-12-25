import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";

let db: Database.Database;
const queued: any[] = [];
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/queue/worker", () => ({
  queueJob: (job: any) => {
    queued.push(job);
    return `job-${queued.length}`;
  },
  getQueueWorker: () => ({ getBackendState: () => ({ available: true }) }),
}));

const { migrate } = await import("../src/server/db/migrate");
const { createProject, projectRoot, writeProjectMedia } = await import("./helpers/project");
const { projectModel } = await import("../src/server/project-fs/model");
const { createScene } = await import("../src/server/project/scenes");
const { createShot, updateShot } = await import("../src/server/project/shots");
const { attachAssetToShot } = await import("../src/server/project/shots");
const { createAsset, updateAsset } = await import("../src/server/project/assets");
const { qwenVoiceId } = await import("../src/server/queue/speech-voice");
const { enqueueShotVideo } = await import("../src/server/queue/intake");
const { validateSnapshotInputs } = await import("../src/server/prompt/snapshot");

let projectId: string;
let shotId: string;
let openingPath: string;
let audioPath: string;
let voiceId: string;
let actorId: string;
let shotFolder: string;
let speechRelative: string;

/** Rewrite the speech clip's sidecar, as a new measurement or a regeneration would leave it. */
function speechSidecar(fields: Record<string, unknown>) {
  const file = path.join(projectRoot(projectId, db), ...speechRelative.replace(/\.mp3$/, ".json").split("/"));
  const current = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(
    file,
    JSON.stringify({ ...current, ...fields, settings: { ...current.settings, ...((fields.settings as object) ?? {}) } }),
  );
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  migrate(db);
  queued.length = 0;
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)").run(
    JSON.stringify({ connection_id: "local-default" }),
  );
  db.prepare("UPDATE backends SET last_status = 'connected' WHERE id = 'local-default'").run();
  projectId = createProject({ name: "Guide Audio", aspect_ratio: "16:9" }, db).id;
  const sceneId = createScene(projectId, "Scene", undefined, null, db).id;
  shotId = createShot({ project_id: projectId, scene_id: sceneId, mode: "I2VA", duration_s: 5 }, db).id;
  const actor = createAsset({ project_id: projectId, kind: "character", name: "Woman" }, db);
  actorId = actor.id;
  updateAsset(actorId, { qwen_voice: { stock: "en-f-heroine" } }, db);
  attachAssetToShot(shotId, actor.id, {}, db);
  shotFolder = projectModel(projectId, db)!.shots.find((shot) => shot.id === shotId)!.folder;
  openingPath = writeProjectMedia(projectId, `${shotFolder}/storyboards/opening-01.png`, {}, { db, bytes: "opening frame" }).stored;
  speechRelative = `${shotFolder}/audio/speech-01.mp3`;
  const speech = writeProjectMedia(
    projectId,
    speechRelative,
    {
      prompt: "Hello.",
      prompt_mode: "tts",
      name: "Mature Woman — test line",
      settings: { voice_id: "stock:en-f-heroine", duration_s: 1.728 },
    },
    { db, bytes: "generated speech audio" },
  );
  voiceId = speech.id;
  audioPath = speech.stored;
  updateShot(
    shotId,
    {
      intent: {
        action: "A woman speaks.",
        dialogue: [{ speaker: "Woman", language: "English", text: "Hello." }],
        frame_anchors: { start: openingPath },
      } as any,
    },
    db,
  );
});

afterEach(() => db.close());

describe("MiniMax H3 guide audio queue intake", () => {
  it("queues project-owned audio with the approved opening frame and preserves its fingerprint", () => {
    const result = enqueueShotVideo({
      projectId,
      shotId,
      guideAudioGenerationId: voiceId,
      provider: "local",
      count: 1,
      notify: false,
      db,
    });

    expect(result.jobIds).toHaveLength(1);
    expect(result.jobIds[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.snapshot.media.guide_audio).toMatchObject({
      generation_id: voiceId,
      file_path: audioPath,
      fingerprint: expect.any(String),
    });
    const params = queued[0].params;
    expect(params.promptGraph["36"]).toMatchObject({
      class_type: "MiniMaxH3AddGuide",
      inputs: { image: ["80", 0], audio: ["82", 0], frame_idx: 0 },
    });
    expect(params.promptGraph["82"].inputs.audio).toBe(audioPath);
    expect(params.snapshot.media.frame_anchors.start).toBe(openingPath);
    expect(() => validateSnapshotInputs(params.snapshot, projectId)).not.toThrow();

    fs.writeFileSync(path.join(projectRoot(projectId, db), ...speechRelative.split("/")), "changed audio bytes");
    expect(() => validateSnapshotInputs(params.snapshot, projectId)).toThrow(/Guide audio was modified after enqueue/);
  });

  it("rejects audio from another project and providers without H3 guide support", () => {
    const otherId = createProject({ name: "Other", aspect_ratio: "16:9" }, db).id;
    const foreign = writeProjectMedia(otherId, "unassigned/audio/voice.mp3", {}, { db, bytes: "foreign audio" }).id;

    expect(() =>
      enqueueShotVideo({
        projectId,
        shotId,
        guideAudioGenerationId: foreign,
        provider: "local",
        notify: false,
        db,
      }),
    ).toThrow("Guide audio not found in this project.");
    db.prepare("UPDATE backends SET last_status = 'connected' WHERE id = 'fal-default'").run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test')").run();
    expect(() =>
      enqueueShotVideo({
        projectId,
        shotId,
        guideAudioGenerationId: voiceId,
        provider: "fal",
        notify: false,
        db,
      }),
    ).toThrow(/FAL\.AI renders video only with a workflow/);
    expect(queued).toEqual([]);
  });

  it("uses measured speech duration plus action room", () => {
    speechSidecar({ settings: { duration_s: 5.2 } });
    const result = enqueueShotVideo({ projectId, shotId, guideAudioGenerationId: voiceId, provider: "local", notify: false, db });
    expect(result.snapshot.output.duration_s).toBeGreaterThanOrEqual(7);
    // The graph renders the lengthened take; it once rendered the shot's own seconds and cropped the speech.
    expect(queued[0].params.promptGraph["30"].inputs.length).toBe(result.snapshot.output.frames);
    speechSidecar({ settings: { voice_id: "another-voice" } });
    expect(() => enqueueShotVideo({ projectId, shotId, guideAudioGenerationId: voiceId, provider: "local", notify: false, db })).toThrow(
      "This speech no longer matches the shot's character, voice, or dialogue",
    );
  });

  it("keeps the shot's length when its speech is shorter", () => {
    const result = enqueueShotVideo({ projectId, shotId, guideAudioGenerationId: voiceId, provider: "local", notify: false, db });
    expect(result.snapshot.output.requested_duration_s).toBe(5);
    expect(queued[0].params.promptGraph["30"].inputs.length).toBe(result.snapshot.output.frames);
  });

  it("accepts speech in the speaker's current Qwen3-TTS voice, and not after that voice changes", () => {
    const voice = { reference_audio: speechRelative, reference_text: "Hello." };
    updateAsset(actorId, { qwen_voice: voice }, db);
    speechSidecar({ settings: { voice_id: qwenVoiceId(voice) } });
    expect(
      enqueueShotVideo({ projectId, shotId, guideAudioGenerationId: voiceId, provider: "local", notify: false, db }).jobIds,
    ).toHaveLength(1);

    updateAsset(actorId, { qwen_voice: { ...voice, reference_text: "Hello there." } }, db);
    expect(() => enqueueShotVideo({ projectId, shotId, guideAudioGenerationId: voiceId, provider: "local", notify: false, db })).toThrow(
      "This speech no longer matches the shot's character, voice, or dialogue",
    );
  });

  it("lets an excerpt guide as it is: a sung stretch in no character's voice, not saying the line", () => {
    speechSidecar({ prompt: "", settings: { voice_id: null, duration_s: 5 } });
    expect(() => enqueueShotVideo({ projectId, shotId, guideAudioGenerationId: voiceId, provider: "local", notify: false, db })).toThrow(
      "This speech no longer matches the shot's character, voice, or dialogue",
    );
    speechSidecar({ prompt_mode: "excerpt" });
    const result = enqueueShotVideo({ projectId, shotId, guideAudioGenerationId: voiceId, provider: "local", notify: false, db });
    expect(result.snapshot.media.guide_audio).toMatchObject({ generation_id: voiceId, file_path: audioPath });
    expect(result.snapshot.output.duration_s).toBeGreaterThanOrEqual(7);
  });

  it("renders a dialogue shot without speech, as before, on any provider", () => {
    const result = enqueueShotVideo({ projectId, shotId, provider: "local", notify: false, db });
    expect(result.jobIds).toHaveLength(1);
    expect(JSON.stringify(result.snapshot)).not.toContain("guide_audio");
  });
});
