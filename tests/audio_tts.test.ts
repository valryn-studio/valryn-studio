import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));

const { migrate } = await import("../src/server/db/migrate");
const { createProject } = await import("./helpers/project");
const { createAsset, updateAsset } = await import("../src/server/project/assets");
const { updateProject } = await import("../src/server/db/accessors/projects");
const { enqueueAudioTts, enqueueVoiceDesign } = await import("../src/server/queue/intake");
const { STOCK_VOICES, voicePassage } = await import("../src/server/voices/stock");
const { falEmbeddingPath } = await import("../src/server/voices/fal-embedding");
const { resolveVoice } = await import("../src/server/voices/resolve");
const fs = await import("node:fs");
const path = await import("node:path");

describe("Qwen3-TTS speech intake on FAL", () => {
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', 'test')").run();
    db.prepare("UPDATE backends SET last_status = 'connected' WHERE id = 'fal-default'").run();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)").run(
      JSON.stringify({ connection_id: "fal-default" }),
    );
  });

  afterEach(() => db.close());

  it("queues the character's stock voice and visible text on the FAL Qwen3-TTS endpoint", () => {
    const project = createProject({ name: "Voices" }, db);
    const voice = STOCK_VOICES[0];
    const character = createAsset({ project_id: project.id, kind: "character", name: "Narrator", is_voice_only: true }, db);
    updateAsset(character.id, { qwen_voice: { stock: voice.id } }, db);

    const result = enqueueAudioTts({ projectId: project.id, assetId: character.id, text: "Opening line.", notify: false, db });
    const job = db.prepare("SELECT type, params_json FROM jobs WHERE id = ?").get(result.jobId) as any;
    const params = JSON.parse(job.params_json);

    expect(job.type).toBe("audio_tts");
    expect(params.routing.model_id).toBe("fal-ai/qwen-3-tts/text-to-speech/1.7b");
    expect(params.voice_id).toBe(`stock:${voice.id}`);
    expect(params.qwen_voice).toEqual({ stock: voice.id });
    expect(params.text).toBe("Opening line.");
    // The voice has never been cloned on FAL: the clone runs first and is unpriced, so the line's cost is unknown.
    expect(params.cost).toMatchObject({ estimated_usd: null, details: expect.stringContaining("unpriced first clone") });

    const embedding = falEmbeddingPath(resolveVoice(project.id, { stock: voice.id }) as any);
    fs.mkdirSync(path.dirname(embedding), { recursive: true });
    fs.writeFileSync(embedding, "speaker-embedding");
    try {
      const again = enqueueAudioTts({ projectId: project.id, assetId: character.id, text: "Opening line.", notify: false, db });
      expect(JSON.parse((db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(again.jobId) as any).params_json).cost).toMatchObject({
        estimated_usd: 0.0012,
      });
    } finally {
      fs.rmSync(embedding, { force: true });
    }
  });

  it("refuses speech until a character has a voice, and never lends it the default", () => {
    const project = createProject({ name: "Voices" }, db);
    updateProject(project.id, { narrator: { stock: STOCK_VOICES[1].id } }, db);
    const character = createAsset({ project_id: project.id, kind: "character", name: "Actor" }, db);
    expect(() => enqueueAudioTts({ projectId: project.id, assetId: character.id, text: "Line", notify: false, db })).toThrow(
      /Give Actor a voice first/,
    );
  });

  it("speaks a line with no character in the project's narrator", () => {
    const project = createProject({ name: "Narration" }, db);
    expect(() => enqueueAudioTts({ projectId: project.id, text: "Previously…", notify: false, db })).toThrow(/narrator/);
    const voice = STOCK_VOICES[1];
    updateProject(project.id, { narrator: { stock: voice.id } }, db);
    const result = enqueueAudioTts({ projectId: project.id, text: "Previously…", notify: false, db });
    const params = JSON.parse((db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(result.jobId) as any).params_json);

    expect(params.asset_id).toBeNull();
    expect(params.voice_id).toBe(`stock:${voice.id}`);
    expect(params.voice_name).toBe(voice.name);
  });

  it("refuses a stock voice that does not exist", () => {
    const project = createProject({ name: "Missing" }, db);
    expect(() => updateProject(project.id, { narrator: { stock: "no-such-voice" } }, db)).toThrow(/no stock voice/);
  });

  it("designs a voice reading its language's fixed passage into the project's voices/", () => {
    const project = createProject({ name: "Design" }, db);
    const result = enqueueVoiceDesign({
      projectId: project.id,
      description: "A hoarse old ferryman",
      language: "Chinese",
      notify: false,
      db,
    });
    const params = JSON.parse((db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(result.jobId) as any).params_json);
    expect(params).toMatchObject({
      text: voicePassage("Chinese"),
      voice_design: "A hoarse old ferryman",
      language_code: "Chinese",
      folder: { target_id: null, subfolder: "voices", role: "voice" },
    });
    expect(() => enqueueVoiceDesign({ projectId: project.id, description: " ", language: "English", notify: false, db })).toThrow(
      /Describe/,
    );
  });

  it("records voice name, sex, and age metadata when designing a voice", () => {
    const project = createProject({ name: "DesignMeta" }, db);
    const result = enqueueVoiceDesign({
      projectId: project.id,
      name: "Old Ferryman",
      description: "A hoarse voice, slow and weary",
      sex: "male",
      age: "60+",
      language: "Chinese",
      notify: false,
      db,
    });
    const params = JSON.parse((db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(result.jobId) as any).params_json);
    expect(params).toMatchObject({
      text: voicePassage("Chinese"),
      voice_design: "A hoarse voice, slow and weary",
      voice_name: "Old Ferryman",
      voice_sex: "male",
      voice_age: "60+",
      language_code: "Chinese",
      folder: { target_id: null, subfolder: "voices", role: "voice" },
    });
    // Sex and age label the voice; nothing is composed beside the visible description.
    expect(JSON.stringify(params)).not.toMatch(/性别|年龄|男性|老年/);
  });
});
