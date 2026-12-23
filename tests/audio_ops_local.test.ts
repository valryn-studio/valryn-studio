import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSchemaSql } from "../src/server/db/migrate";
import {
  QWEN_TTS_MODEL,
  BREEZE_TTS_MODEL,
  DRAMA3_TTS_MODEL,
  ACE_MUSIC_MODEL,
  YUE2_MUSIC_MODEL,
  HUNYUAN_FOLEY_MODEL,
} from "../src/providers/fixtures";
import { voicePassage } from "../src/server/voices/stock";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
vi.mock("../src/server/media/system-trash", async () => {
  const fs = await import("node:fs");
  return {
    moveManyToSystemTrash: vi.fn((paths: string[]) => {
      for (const file of paths) if (fs.existsSync(file)) fs.unlinkSync(file);
      return [];
    }),
  };
});
vi.mock("../src/server/media/probe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/server/media/probe")>();
  return {
    ...actual,
    probeAudioAsync: vi.fn(async () => ({ duration_s: 28 })),
    probeVideoAsync: vi.fn(async () => ({
      duration_s: 5,
      width: 1280,
      height: 720,
      fps: 24,
      codec: "h264",
      has_audio: false,
      has_video: true,
      audio_channels: 0,
    })),
  };
});

// The graphs are checked against the templates in comfy_graphs.test.ts; there is no ComfyUI here to ask.
vi.mock("../src/server/comfy/preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/comfy/preflight")>()),
  assertGraphRunnable: vi.fn(async () => {}),
}));

// Foley's weights are measured on the connection; there is no ComfyUI here to ask, and the call is checked below.
vi.mock("../src/server/models/required", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/models/required")>()),
  assertWeightsPresent: vi.fn(async () => {}),
}));

const generation = {
  ...(await import("../src/server/ops/generation/audio")),
  ...(await import("../src/server/ops/generation/prices")),
};
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { getQueueWorker, JobQueueWorker } = await import("../src/server/queue/worker");
const { parseYuE2Score } = await import("../src/server/comfy/yue2-score");
const fixture = (name: string) => readFile(join(__dirname, "fixtures", "yue2", name), "utf8");

const roots: string[] = [];
let root: string;
let projectId: string;
const ids = {
  hero: crypto.randomUUID(),
  narrator: crypto.randomUUID(),
  scene: crypto.randomUUID(),
  shot: crypto.randomUUID(),
  talk: crypto.randomUUID(),
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(getQueueWorker(), "tick").mockImplementation(async () => {});

  root = await mkdtemp(join(tmpdir(), "valryn-audio-ops-local-"));
  roots.push(root);
  projectId = crypto.randomUUID();

  await mkdir(join(root, "characters", "hero", "audio"), { recursive: true });
  await mkdir(join(root, "characters", "narrator", "audio"), { recursive: true });
  await mkdir(join(root, "scenes", "01-start", "shots", "01-intro", "takes"), { recursive: true });
  await mkdir(join(root, "scenes", "01-start", "shots", "02-talk", "audio"), { recursive: true });

  await writeFile(
    join(root, "scenes", "01-start", "shots", "01-intro", "shot.json"),
    JSON.stringify({
      id: ids.shot,
      duration_s: 5,
      action: "Intro shot.",
    }),
  );
  await writeFile(join(root, "scenes", "01-start", "shots", "01-intro", "takes", "take-01.mp4"), "fake-take-bytes");
  await writeFile(
    join(root, "scenes", "01-start", "shots", "01-intro", "takes", "take-01.json"),
    JSON.stringify({
      format: 1,
      id: "take-01-id",
      created_at: "2026-09-30T12:00:00Z",
      media_kind: "video",
      role: "take",
      settings: { prompt: "intro take" },
    }),
  );

  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Local Audio Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );

  // Hero speaks in a Qwen3-TTS voice (a designed sample) on Local and Modal, and a MiniMax voice on FAL.
  await writeFile(join(root, "characters", "hero", "audio", "sample.wav"), "fake-hero-sample");
  await writeFile(
    join(root, "characters", "hero", "character.json"),
    JSON.stringify({
      id: ids.hero,
      name: "Hero",
      description: "A brave wanderer",
      voice: { id: "English_expressive_narrator", name: "Expressive Narrator" },
      qwen_voice: {
        reference_audio: "characters/hero/audio/sample.wav",
        reference_text: "Onward, always onward.",
        description: "A bold, gritty adventurer",
      },
    }),
  );

  // The narrator's voice is cloned from a sample in the project.
  await writeFile(join(root, "characters", "narrator", "audio", "sample.wav"), "fake-wav-bytes");
  await writeFile(
    join(root, "characters", "narrator", "character.json"),
    JSON.stringify({
      id: ids.narrator,
      name: "Narrator",
      description: "The storyteller",
      qwen_voice: { reference_audio: "characters/narrator/audio/sample.wav", reference_text: "Long ago across these mountains..." },
    }),
  );

  await writeFile(join(root, "scenes", "01-start", "scene.json"), JSON.stringify({ id: ids.scene, name: "Start" }));

  await writeFile(
    join(root, "scenes", "01-start", "shots", "02-talk", "shot.json"),
    JSON.stringify({
      id: ids.talk,
      duration_s: 5,
      action: "Hero speaks.",
      dialogue: [{ speaker: "Hero", language: "English", text: "We must press on." }],
    }),
  );

  db = new Database(":memory:");
  db.exec(getSchemaSql());
  // Configure Local ComfyUI as active remembered provider
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
    VALUES ('local-comfy', 'Local ComfyUI', 'local', 'http://127.0.0.1:8188', 1, 'connected', ?)`,
  ).run(new Date().toISOString());
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "local-comfy" }),
  );

  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
});

afterEach(async () => {
  db?.close();
  while (roots.length) {
    const dir = roots.pop()!;
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {}
  }
});

function jobRow(id: string) {
  return db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as any;
}

test("generateSpeech on Local: $0 estimate, clones the speaker qwen_voice with the line language", async () => {
  const result = await generation.generateSpeech(projectId, { shots: [ids.talk] }, db).catch((error) => error.data); // Every item failed, so the call is refused with its items.
  expect(result.provider).toBe("local");
  expect(result.estimate_usd).toBe(0);
  expect(result.items[0]).toMatchObject({ status: "queued", prompt: "We must press on." });

  const job = jobRow(result.items[0].job_ids![0]);
  expect(job.type).toBe("audio_tts");
  const params = JSON.parse(job.params_json);
  expect(params.routing.provider).toBe("local");
  expect(params.model_id).toBe(QWEN_TTS_MODEL);
  expect(params.cost.estimated_usd).toBe(0);
  expect(params.qwen_voice).toEqual({
    reference_audio: "characters/hero/audio/sample.wav",
    reference_text: "Onward, always onward.",
    description: "A bold, gritty adventurer",
  });
  expect(params.voice_id).toMatch(/^qwen:[0-9a-f]{12}$/);
  expect(params.promptGraph["20"].class_type).toBe("LoadAudio");
  expect(params.promptGraph["30"]).toMatchObject({
    class_type: "FB_Qwen3TTSVoiceClone",
    inputs: {
      model_choice: "1.7B",
      target_text: "We must press on.",
      ref_text: "Onward, always onward.",
      language: "English",
      unload_model_after_generate: true,
    },
  });
  // The description is a note for people; it is never sent.
  expect(JSON.stringify(params.promptGraph)).not.toContain("gritty");
  // The sample is fingerprinted at enqueue, so an edit before dispatch is refused.
  expect(params.reference_fingerprints).toEqual([{ file_path: params.promptGraph["20"].inputs.audio, fingerprint: expect.any(String) }]);
});

test("generateVoice on Local: designs a voice reading the fixed passage into voices/", async () => {
  const result = await generation.generateVoice(projectId, { description: "一位年迈的说书人，声音低沉平稳。", language: "Chinese" }, db);
  expect(result.items[0]).toMatchObject({ target: "voices", status: "queued", estimate_usd: 0 });
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.folder).toEqual({ target_id: null, target_kind: null, subfolder: "voices", role: "voice" });
  expect(params.text).toBe(voicePassage("Chinese"));
  expect(params.promptGraph["30"]).toMatchObject({
    class_type: "FB_Qwen3TTSVoiceDesign",
    inputs: {
      model_choice: "1.7B",
      instruct: "一位年迈的说书人，声音低沉平稳。",
      text: voicePassage("Chinese"),
      language: "Chinese",
    },
  });
  expect(params.promptGraph["20"]).toBeUndefined();
});

test("generateSpeech engine breeze on Local: clones the same voice sample with Breeze TTS 2", async () => {
  const result = await generation.generateSpeech(projectId, { shots: [ids.talk], engine: "breeze" }, db);
  expect(result.items[0]).toMatchObject({ status: "queued", estimate_usd: 0 });
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.routing).toMatchObject({ provider: "local", model_id: BREEZE_TTS_MODEL });
  expect(params.promptGraph["10"]).toMatchObject({
    class_type: "BreezeTTS2LoadModel",
    inputs: { model: "int8 hybrid (recommended)", decode_mode: "eager", download_if_missing: false },
  });
  expect(params.promptGraph["30"]).toMatchObject({
    class_type: "BreezeTTS2VoiceClone",
    inputs: {
      breeze_model: ["10", 0],
      reference_audio: ["20", 0],
      text: "We must press on.",
      reference_text: "Onward, always onward.",
      cfg_scale: 1,
    },
  });
  expect(params.promptGraph["30"].inputs.seed).toBeGreaterThan(0);
  // The voice is the same whichever engine speaks it.
  const qwen = await generation.generateSpeech(projectId, { shots: [ids.talk], queue_behind: true }, db);
  expect(JSON.parse(jobRow(qwen.items[0].job_ids![0]).params_json).voice_id).toBe(params.voice_id);
  expect(JSON.stringify(params.promptGraph)).not.toContain("gritty");
});

test("generateVoice engine breeze on Local: designs with Breeze TTS 2 from the visible description", async () => {
  const result = await generation.generateVoice(
    projectId,
    { description: "一位年迈的说书人，声音低沉平稳。", language: "Chinese", engine: "breeze" },
    db,
  );
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.routing.model_id).toBe(BREEZE_TTS_MODEL);
  expect(params.promptGraph["30"]).toMatchObject({
    class_type: "BreezeTTS2VoiceDesign",
    inputs: {
      instruction: "一位年迈的说书人，声音低沉平稳。",
      text: voicePassage("Chinese"),
      cfg_scale: 4,
    },
  });
});

test("generateSpeech engine drama on Local: clones the same voice sample with Drama 3 W4A8, the line sent as written", async () => {
  const result = await generation.generateSpeech(projectId, { shots: [ids.talk], engine: "drama" }, db);
  expect(result.items[0]).toMatchObject({ status: "queued", estimate_usd: 0 });
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.routing).toMatchObject({ provider: "local", model_id: DRAMA3_TTS_MODEL });
  expect(params.checkpoint).toBe("drama3_w4a8experts_bf16.safetensors");
  const nodes = Object.values(params.promptGraph) as any[];
  const node = (type: string) => nodes.find((entry) => entry.class_type === type);
  expect(params.promptGraph["1"].class_type).toBe("LoadAudio");
  expect(node("Drama3CodecLoader").inputs).toEqual({ codec_name: "drama3_codec.safetensors" });
  expect(node("Drama3EncodeVoice").inputs).toEqual({ codec: ["2", 0], audio: ["1", 0], transcript: "Onward, always onward." });
  // Pinning the experts fails with a CUDA out-of-memory error on a 16 GB card with 32 GB of RAM.
  expect(node("Drama3Loader").inputs).toEqual({
    model_name: "drama3_w4a8experts_bf16.safetensors",
    experts: "in RAM",
    expert_cache_gb: 0,
    second_gpu: "none",
    split_layer: 0,
    pin_experts: false,
  });
  expect(node("Drama3Generate").inputs).toEqual({
    model: ["4", 0],
    text: "We must press on.",
    "voices.voice0": ["3", 0],
    seed: params.seed,
    temperature: 1,
    top_p: 0.9,
    top_k: 0,
    max_frames: 0,
    split_long_text: true,
    speakers: "one take per line",
    voice_guidance: 0,
  });
  expect(node("Drama3Decode").inputs).toEqual({ codec: ["2", 0], codes: ["5", 0], shorten_long_pauses: true });
  // The voice is the same whichever engine speaks it.
  const qwen = await generation.generateSpeech(projectId, { shots: [ids.talk], queue_behind: true }, db);
  expect(JSON.parse(jobRow(qwen.items[0].job_ids![0]).params_json).voice_id).toBe(params.voice_id);
});

test("a call without engine speaks with the project's speech_engine, and names it; an explicit engine still wins", async () => {
  const file = join(root, "valryn.json");
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), speech_engine: "drama" }));
  const narration = await generation.generateSpeech(projectId, { text: "Long ago.", character: "Narrator", cut: true }, db);
  expect(narration.engine).toBe("drama");
  expect(JSON.parse(jobRow(narration.items[0].job_ids![0]).params_json).routing).toMatchObject({
    provider: "local",
    model_id: DRAMA3_TTS_MODEL,
  });
  const qwen = await generation.generateSpeech(projectId, { shots: [ids.talk], engine: "qwen" }, db);
  expect(qwen.engine).toBe("qwen");
  expect(JSON.parse(jobRow(qwen.items[0].job_ids![0]).params_json).routing).toMatchObject({ model_id: QWEN_TTS_MODEL });
  // On FAL, which has no Drama 3, the project's engine is refused by name, never swapped for Qwen3-TTS.
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "fal-default" }),
  );
  await expect(generation.generateSpeech(projectId, { shots: [ids.talk], queue_behind: true }, db)).rejects.toThrow(
    /speech_engine in valryn\.json/,
  );
  await expect(generation.estimateWork(projectId, { speech_shots: [ids.talk] }, db)).rejects.toThrow(/speech_engine in valryn\.json/);
});

test("engine drama designs no voice: Drama 3 is refused for voice design before anything is queued", async () => {
  await expect(
    generation.generateVoice(projectId, { description: "A calm host", language: "English", engine: "drama" as any }, db),
  ).rejects.toThrow(/designs none/);
  expect(db.prepare(`SELECT COUNT(*) AS n FROM jobs`).get()).toEqual({ n: 0 });
});

test("engine breeze is refused on FAL, which has no Breeze endpoint, before anything is queued", async () => {
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "fal-default" }),
  );
  await expect(generation.generateSpeech(projectId, { shots: [ids.talk], engine: "breeze" }, db)).rejects.toThrow(/not on FAL\.AI/);
  await expect(
    generation.generateVoice(projectId, { description: "A calm host", language: "English", engine: "breeze" }, db),
  ).rejects.toThrow(/not on FAL\.AI/);
  await expect(generation.generateSpeech(projectId, { shots: [ids.talk], engine: "drama" }, db)).rejects.toThrow(
    /Drama 3\) runs on Local, Modal or RunningHub, not on FAL\.AI/,
  );
  await expect(generation.estimateWork(projectId, { speech_shots: [ids.talk], speech_engine: "drama" }, db)).rejects.toThrow(
    /not on FAL\.AI/,
  );
  expect(db.prepare(`SELECT COUNT(*) AS n FROM jobs`).get()).toEqual({ n: 0 });
});

test("estimateWork prices speech as Breeze when asked, and refuses it where Breeze does not run", async () => {
  const local = await generation.estimateWork(projectId, { speech_shots: [ids.talk], speech_engine: "breeze" }, db);
  expect(local.items[0]).toMatchObject({ kind: "speech", provider: "local", estimate_usd: 0 });
  await expect(
    generation.estimateWork(projectId, { speech_shots: [ids.talk], speech_engine: "breeze", provider: "fal" }, db),
  ).rejects.toThrow(/not on FAL\.AI/);
});

test("generateSpeech on Local: a character without qwen_voice is refused; an old MiniMax voice does not count", async () => {
  await writeFile(
    join(root, "characters", "hero", "character.json"),
    JSON.stringify({
      id: ids.hero,
      name: "Hero",
      voice: { id: "English_expressive_narrator", name: "Expressive Narrator" },
    }),
  );
  const result = await generation.generateSpeech(projectId, { shots: [ids.talk] }, db).catch((error) => error.data); // Every item failed, so the call is refused with its items.
  expect(result.items[0]).toMatchObject({ status: "failed", reason: expect.stringContaining("Hero has no qwen_voice in character.json") });
  expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });
});

test("generateSpeech on Local: skips a line already voiced in the same voice, and not after the sample changes", async () => {
  const first = await generation.generateSpeech(projectId, { shots: [ids.talk] }, db);
  const voiceId = JSON.parse(jobRow(first.items[0].job_ids![0]).params_json).voice_id;
  db.prepare("UPDATE jobs SET status = 'done'").run();
  await writeFile(join(root, "scenes", "01-start", "shots", "02-talk", "audio", "speech-01.wav"), "wav");
  await writeFile(
    join(root, "scenes", "01-start", "shots", "02-talk", "audio", "speech-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "speech",
      origin: "valryn",
      created_at: "2026-09-30T12:00:00Z",
      prompt: "We must press on.",
      settings: { voice_id: voiceId },
    }),
  );
  const again = await generation.generateSpeech(projectId, { shots: [ids.talk] }, db);
  expect(again.items[0].status).toBe("skipped");

  // A new description alone is only a note; a new sample is a new voice.
  await writeFile(
    join(root, "characters", "hero", "character.json"),
    JSON.stringify({
      id: ids.hero,
      name: "Hero",
      qwen_voice: { reference_audio: "characters/hero/audio/sample.wav", reference_text: "Onward, always onward.", description: "Softer" },
    }),
  );
  expect((await generation.generateSpeech(projectId, { shots: [ids.talk] }, db)).items[0].status).toBe("skipped");
  await writeFile(
    join(root, "characters", "hero", "character.json"),
    JSON.stringify({
      id: ids.hero,
      name: "Hero",
      qwen_voice: { reference_audio: "characters/narrator/audio/sample.wav", reference_text: "Long ago across these mountains..." },
    }),
  );
  expect((await generation.generateSpeech(projectId, { shots: [ids.talk] }, db)).items[0].status).toBe("queued");
});

test("Modal queues Qwen3-TTS, Breeze TTS 2, YuE2 and Foley graphs priced from measured history", async () => {
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
    VALUES ('modal-1', 'Modal', 'modal', 'https://ws--valryn-studio-comfy.modal.run', 1, 'connected', ?)`,
  ).run(new Date().toISOString());
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );

  // An instrumental is two prompts in one job, and a Modal job is one call: refused, never rendered as a pass that sings.
  await expect(
    generation.generateAudio(projectId, "music", { engine: "yue2", prompt: "Strings", duration_s: 30, allow_unknown_cost: true }, db),
  ).rejects.toThrow(/An instrumental is two renders/);
  // No measured Modal audio yet: the price is unknown, so the spend guard holds it back.
  await expect(generation.generateAudio(projectId, "sfx", { prompt: "Rain", duration_s: 8 }, db)).rejects.toThrow(/allow_unknown_cost/);
  expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });

  const speech = await generation.generateSpeech(projectId, { shots: [ids.talk], allow_unknown_cost: true }, db);
  const speechParams = JSON.parse(jobRow(speech.items[0].job_ids![0]).params_json);
  expect(speechParams.routing).toMatchObject({ provider: "modal", model_id: QWEN_TTS_MODEL });
  expect(speechParams.promptGraph["30"].class_type).toBe("FB_Qwen3TTSVoiceClone");
  expect(speechParams.cost.estimated_usd).toBeNull();

  const sfx = await generation.generateAudio(projectId, "sfx", { prompt: "Rain", duration_s: 8, allow_unknown_cost: true }, db);
  const sfxParams = JSON.parse(jobRow(sfx.items[0].job_ids![0]).params_json);
  expect(sfxParams.routing).toMatchObject({ provider: "modal", model_id: HUNYUAN_FOLEY_MODEL });
  expect(sfxParams.promptGraph["30"].class_type).toBe("HunyuanFoleySampler");
  // Never Local's free price on Modal.
  expect(sfxParams.cost.estimated_usd).toBeNull();

  // A measured Modal sfx job bounds a shorter one at its cost plus margin, and a longer one scaled up.
  db.prepare("UPDATE jobs SET status = 'done', cost_usd = 0.02, cost_basis = 'measured', finished_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    sfx.items[0].job_ids![0],
  );
  const estimate = await generation.estimateWork(projectId, { sfx_duration_s: 4 }, db);
  expect(estimate.items[0]).toMatchObject({ kind: "sfx", provider: "modal", estimate_usd: 0.022 });
  const longer = await generation.estimateWork(projectId, { sfx_duration_s: 16 }, db);
  expect(longer.items[0].estimate_usd).toBe(0.088);
  // No measured Modal music yet: unknown, never Local's free price.
  expect((await generation.estimateWork(projectId, { music_duration_s: 20, music_engine: "yue2" }, db)).items[0]).toMatchObject({
    kind: "music",
    provider: "modal",
    estimate_usd: null,
  });

  // YuE2 with lyrics is one prompt, so Modal renders it: queued with the same graph Local gets.
  const music = await generation.generateAudio(
    projectId,
    "music",
    { engine: "yue2", prompt: "Strings", lyrics: "[verse] Rain on the roof", duration_s: 30, allow_unknown_cost: true },
    db,
  );
  const musicParams = JSON.parse(jobRow(music.items[0].job_ids![0]).params_json);
  expect(musicParams.routing).toMatchObject({ provider: "modal", model_id: YUE2_MUSIC_MODEL });
  expect(musicParams.yue2_instrumental).toBeUndefined();
  expect(Object.values(musicParams.promptGraph).some((node: any) => /YuE/i.test(node.class_type))).toBe(true);
  expect(musicParams.cost.estimated_usd).toBeNull();
  // Once a YuE2 job is measured on Modal, the op prices music from it as the Create bar and the queue do.
  db.prepare("UPDATE jobs SET status = 'done', cost_usd = 0.05, cost_basis = 'measured', finished_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    music.items[0].job_ids![0],
  );
  expect((await generation.estimateWork(projectId, { music_duration_s: 20, music_engine: "yue2" }, db)).items[0]).toMatchObject({
    kind: "music",
    provider: "modal",
    estimate_usd: 0.055,
  });

  // Breeze TTS 2 runs where its ComfyUI nodes are, Modal's image included.
  const breeze = await generation.generateSpeech(
    projectId,
    { shots: [ids.talk], engine: "breeze", queue_behind: true, allow_unknown_cost: true },
    db,
  );
  const breezeParams = JSON.parse(jobRow(breeze.items[0].job_ids![0]).params_json);
  expect(breezeParams.routing).toMatchObject({ provider: "modal", model_id: BREEZE_TTS_MODEL });

  // Drama 3 too, priced from its own Modal runs: none yet, so unknown, never Qwen3-TTS's.
  db.prepare("UPDATE jobs SET status = 'done', cost_usd = 0.003, cost_basis = 'measured', finished_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    speech.items[0].job_ids![0],
  );
  expect((await generation.estimateWork(projectId, { speech_shots: [ids.talk] }, db)).items[0].estimate_usd).not.toBeNull();
  expect((await generation.estimateWork(projectId, { speech_shots: [ids.talk], speech_engine: "drama" }, db)).items[0]).toMatchObject({
    kind: "speech",
    provider: "modal",
    estimate_usd: null,
  });
  const drama = await generation.generateSpeech(
    projectId,
    { shots: [ids.talk], engine: "drama", queue_behind: true, allow_unknown_cost: true },
    db,
  );
  const dramaParams = JSON.parse(jobRow(drama.items[0].job_ids![0]).params_json);
  expect(dramaParams.routing).toMatchObject({ provider: "modal", model_id: DRAMA3_TTS_MODEL });
  expect(dramaParams.promptGraph["3"].class_type).toBe("RHDrama3Generate");
  // Fish's Space sampling, as on Local: the node's 0.7 / 0.7 / top_k 30 falls silent at pauses. It refuses top_k 0, so 4096 is no cap.
  expect(dramaParams.promptGraph["3"].inputs).toMatchObject({ temperature: 1, top_p: 0.9, top_k: 4096 });
  expect(dramaParams.cost.estimated_usd).toBeNull();
});

test("generateSpeech on Local: free text with no character speaks in the default stock voice", async () => {
  const refused = await generation.generateSpeech(projectId, { text: "A voice whispers in the shadows." }, db).catch((error) => error.data); // Every item failed, so the call is refused with its items.
  expect(refused.items[0]).toMatchObject({ status: "failed", reason: expect.stringContaining("no narrator") });

  const project = JSON.parse(await readFile(join(root, "valryn.json"), "utf8"));
  await writeFile(join(root, "valryn.json"), JSON.stringify({ ...project, narrator: { stock: "en-f-narrator" } }));
  const result = await generation.generateSpeech(projectId, { text: "A voice whispers in the shadows.", language: "English" }, db);
  expect(result.items[0].status).toBe("queued");

  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.folder).toMatchObject({ target_id: null, role: "speech" });
  expect(params.voice_id).toBe("stock:en-f-narrator");
  // A stock sample lives in the install, not the project, and is named for the worker to resolve.
  expect(params.promptGraph["20"].inputs.audio).toBe("stock-voice:en-f-narrator.mp3");
  expect(params.promptGraph["30"].inputs).toMatchObject({ ref_text: voicePassage("English"), language: "English" });
  expect(params.reference_audio_paths).toBeUndefined();
});

test("generateAudio music on Local: $0 estimate, queues the YuE2 graph", async () => {
  const result = await generation.generateAudio(
    projectId,
    "music",
    {
      engine: "yue2",
      prompt: "Orchestral fantasy battle theme, fast tempo with brass and percussion",
      lyrics: "Forward to victory!",
      duration_s: 30,
      scene_id: ids.scene,
    },
    db,
  );

  expect(result.provider).toBe("local");
  expect(result.estimate_usd).toBe(0);
  expect(result.items[0].status).toBe("queued");

  const job = jobRow(result.items[0].job_ids![0]);
  expect(job.type).toBe("audio_generate");
  const params = JSON.parse(job.params_json);
  expect(params.routing.provider).toBe("local");
  expect(params.model_id).toBe(YUE2_MUSIC_MODEL);
  expect(params.checkpoint).toBe("yue2_3b_int8_convrot.safetensors");
  expect(params.cost.estimated_usd).toBe(0);
  expect(params.promptGraph["15"]).toMatchObject({
    class_type: "CheckpointLoaderSimple",
    inputs: { ckpt_name: "yue2_3b_int8_convrot.safetensors" },
  });
  for (const id of ["24", "25"]) {
    expect(params.promptGraph[id].inputs).toMatchObject({
      style: "Orchestral fantasy battle theme, fast tempo with brass and percussion",
      lyrics: "Forward to victory!",
      seed: params.seed,
    });
  }
  expect(params.promptGraph["25"].inputs.max_duration).toBe(30);
});

test("generateAudio music on Local: an instrumental without section tags sends YuE2 empty lyrics", async () => {
  const result = await generation.generateAudio(projectId, "music", { engine: "yue2", prompt: "Quiet strings", duration_s: 30 }, db);
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params.instrumental).toBe(true);
  expect(params.lyrics).toBe("");
  expect(params.promptGraph["24"].inputs.lyrics).toBe("");
  // The queued instrumental is recognised as the same request.
  const again = await generation.generateAudio(projectId, "music", { engine: "yue2", prompt: "Quiet strings", duration_s: 30 }, db);
  expect(again.items[0].status).toBe("skipped");

  // The same request on another provider is other work, made by another model.
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
    VALUES ('fal-1', 'FAL', 'fal', 'https://fal.run', 0, 'connected', ?)`,
  ).run(new Date().toISOString());
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ provider: "fal", connection_id: "fal-1" }),
  );
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', ?)`).run(JSON.stringify("test-key"));
  const onFal = await generation.generateAudio(
    projectId,
    "music",
    { prompt: "Quiet strings", duration_s: 30, allow_unknown_cost: true },
    db,
  );
  expect(onFal).toMatchObject({ provider: "fal" });
  expect(onFal.items[0].status).not.toBe("skipped");
  // Lyria takes the prompt alone: no lyrics are sent.
  expect(JSON.parse(jobRow(onFal.items[0].job_ids![0]).params_json)).toMatchObject({ lyrics: "", instrumental: true });
  // Section tags shape YuE2 alone; Lyria has nowhere to put them, so they are refused, not dropped.
  await expect(
    generation.generateAudio(
      projectId,
      "music",
      { prompt: "Quiet strings", lyrics: "[Intro]\n[Outro]", instrumental: true, duration_s: 30, allow_unknown_cost: true },
      db,
    ),
  ).rejects.toThrow(/takes only a prompt/);
});

test("generateAudio music on Local: a MiniMax Music 3 piece from before YuE2 is not the same work", async () => {
  const sidecar = (model: string, lyrics: string) =>
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "audio",
      role: "music",
      origin: "valryn",
      created_at: "2026-10-05T00:00:00Z",
      provider: "local",
      model,
      prompt: "Quiet strings",
      settings: { audio_kind: "music", duration_s: 30, requested_duration_s: 30, instrumental: true, lyrics },
    });
  await mkdir(join(root, "unassigned", "audio"), { recursive: true });
  await writeFile(join(root, "unassigned", "audio", "music-01.flac"), "flac");
  await writeFile(join(root, "unassigned", "audio", "music-01.json"), sidecar("minimax-music-3", "[Instrumental]"));
  const first = await generation.generateAudio(projectId, "music", { engine: "yue2", prompt: "Quiet strings", duration_s: 30 }, db);
  expect(first.items[0].status).toBe("queued");

  // The same piece made by YuE2 is.
  db.prepare("UPDATE jobs SET status = 'done'").run();
  await writeFile(join(root, "unassigned", "audio", "music-02.flac"), "flac");
  await writeFile(join(root, "unassigned", "audio", "music-02.json"), sidecar(YUE2_MUSIC_MODEL, ""));
  expect(
    (await generation.generateAudio(projectId, "music", { engine: "yue2", prompt: "Quiet strings", duration_s: 30 }, db)).items[0].status,
  ).toBe("skipped");
});

test("generateAudio instrumental music takes section tags alone as its lyrics", async () => {
  const structure = "[Intro]\n[Build]\n[Outro]";
  const result = await generation.generateAudio(
    projectId,
    "music",
    { engine: "yue2", prompt: "Slow erhu", duration_s: 90, instrumental: true, lyrics: structure },
    db,
  );
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params).toMatchObject({ instrumental: true, lyrics: structure });
  expect(params.promptGraph["24"].inputs.lyrics).toBe(structure);
  // Other tags are other work; the same tags are the queued request.
  expect(
    (
      await generation.generateAudio(
        projectId,
        "music",
        { engine: "yue2", prompt: "Slow erhu", duration_s: 90, instrumental: true, lyrics: "[Intro] [Outro]" },
        db,
      )
    ).items[0].status,
  ).toBe("queued");
  expect(
    (
      await generation.generateAudio(
        projectId,
        "music",
        { engine: "yue2", prompt: "Slow erhu", duration_s: 90, instrumental: true, lyrics: structure },
        db,
      )
    ).items[0].status,
  ).toBe("skipped");
  // Words are refused in instrumental mode rather than sung or dropped.
  const sung = await generation
    .generateAudio(
      projectId,
      "music",
      { engine: "yue2", prompt: "Slow erhu", duration_s: 90, instrumental: true, lyrics: "[Verse]\nThe river is cold" },
      db,
    )
    .catch((error) => error.data); // Every item failed, so the call is refused with its items.
  expect(sung.items[0]).toMatchObject({ status: "failed", reason: expect.stringMatching(/only section tags/) });
});

/*
  YuE2 sings its planned score's Vocal voice whatever the lyrics say, so a Local
  instrumental is planned first and rendered from that score with the Vocal notes
  moved to Ins, as YuE2's own instrumental workflow does. The plan here is one
  YuE2 wrote for a brief that asked for no voice; its verses and choruses are Vocal.
*/
test("a Local instrumental queues the planner alone, and a sung piece the one graph", async () => {
  const instrumental = await generation.generateAudio(projectId, "music", { engine: "yue2", prompt: "Warm piano", duration_s: 30 }, db);
  const params = JSON.parse(jobRow(instrumental.items[0].job_ids![0]).params_json);
  expect(params.yue2_instrumental).toBe(true);
  expect(
    Object.values(params.promptGraph)
      .map((node: any) => node.class_type)
      .sort(),
  ).toEqual(["CheckpointLoaderSimple", "PreviewAny", "YuE2GenerateABC"]);
  const sung = await generation.generateAudio(
    projectId,
    "music",
    { engine: "yue2", prompt: "Warm piano", lyrics: "Morning light", duration_s: 30 },
    db,
  );
  const song = JSON.parse(jobRow(sung.items[0].job_ids![0]).params_json);
  expect(song.yue2_instrumental).toBeUndefined();
  expect(song.promptGraph["25"].inputs.abc).toEqual(["24", 0]);
});

test("a Local instrumental renders from the planned score with its Vocal notes moved to Ins, and keeps both scores beside the take", async () => {
  const [planned, moved] = [await fixture("planned.abc"), await fixture("instrumental.abc")];
  expect(parseYuE2Score(planned).voices.Vocal.notes.length).toBeGreaterThan(0);
  const result = await generation.generateAudio(projectId, "music", { engine: "yue2", prompt: "Warm piano", duration_s: 30, seed: 23 }, db);
  const jobId = result.items[0].job_ids![0];
  const worker = getQueueWorker() as any;
  const queued: any[] = [];
  const client = {
    queuePrompt: vi.fn(async (graph: any) => {
      queued.push(graph);
      return { prompt_id: `prompt-${queued.length}`, node_errors: {} };
    }),
    downloadViewMedia: vi.fn(async (_file: string, destination: string) => {
      await writeFile(destination, "flac");
    }),
  };
  vi.spyOn(worker, "awaitCompletion").mockImplementation(async (_job: any, _client: any, promptId: any) =>
    promptId === "prompt-1"
      ? { "14": { text: [planned] } }
      : { "10": { audio: [{ filename: "Valryn_Music_00001_.flac", subfolder: "", type: "output" }] } },
  );
  await worker.processJob(jobRow(jobId), db, client, "local-comfy", "local");

  expect(jobRow(jobId)).toMatchObject({ status: "done", remote_id: "prompt-2" });
  expect(queued).toHaveLength(2);
  expect(queued[1]["24"]).toBeUndefined();
  expect(queued[1]["25"].inputs).toMatchObject({ abc: moved, mode: "full", style: "Warm piano", lyrics: "", seed: 23, max_duration: 30 });
  expect(parseYuE2Score(queued[1]["25"].inputs.abc).voices.Vocal.notes).toEqual([]);
  const transfer = { vocal_notes_moved: 144, ins_notes_kept: 186, ins_notes_trimmed: 0, nominal_s: 237.24 };
  expect(JSON.parse(jobRow(jobId).result_json)).toEqual({ yue2_transfer: transfer });
  const sidecar = JSON.parse(await readFile(join(root, jobRow(jobId).output_path.replace(/\.flac$/, ".json")), "utf8"));
  expect(sidecar.settings).toMatchObject({
    steps: 32,
    instrumental: true,
    yue2_score: { planned, instrumental: moved, mode: "full", transfer },
  });
});

test("a Local instrumental whose plan has no score fails rather than rendering anything", async () => {
  const result = await generation.generateAudio(projectId, "music", { engine: "yue2", prompt: "Warm piano", duration_s: 30 }, db);
  const jobId = result.items[0].job_ids![0];
  const worker = getQueueWorker() as any;
  const client = { queuePrompt: vi.fn(async () => ({ prompt_id: "prompt-1", node_errors: {} })) };
  vi.spyOn(worker, "awaitCompletion").mockResolvedValue({ "14": { text: [""] } });
  await worker.processJob(jobRow(jobId), db, client, "local-comfy", "local");
  expect(jobRow(jobId)).toMatchObject({ status: "failed", error: expect.stringMatching(/no score/) });
  expect(client.queuePrompt).toHaveBeenCalledOnce();
});

test("a restart between a Local instrumental plan and its music queues it again instead of landing the plan", async () => {
  const result = await generation.generateAudio(projectId, "music", { engine: "yue2", prompt: "Warm piano", duration_s: 30 }, db);
  const jobId = result.items[0].job_ids![0];
  db.prepare("UPDATE jobs SET status = 'running', backend_id = 'local-comfy', remote_id = 'prompt-1' WHERE id = ?").run(jobId);
  const planned = await fixture("planned.abc");
  const worker = new JobQueueWorker(false) as any;
  vi.spyOn(worker, "getClient").mockReturnValue({ getHistory: async () => ({ "prompt-1": { outputs: { "14": { text: [planned] } } } }) });
  const stored = vi.spyOn(worker, "handleJobOutputs");
  vi.spyOn(worker, "processJob").mockResolvedValue(undefined);
  await worker.tick();
  worker.stopPolling();
  expect(stored).not.toHaveBeenCalled();
  expect(jobRow(jobId)).toMatchObject({
    status: "queued",
    remote_id: null,
    error: expect.stringMatching(/between YuE2's plan and its music/),
  });
});

test("generateAudio sfx on Local: $0 estimate, queues MMAudio graph", async () => {
  const result = await generation.generateAudio(
    projectId,
    "sfx",
    {
      prompt: "Distant thunder rolling followed by heavy rain on leaves",
      duration_s: 8,
      shot_id: ids.talk,
    },
    db,
  );

  expect(result.provider).toBe("local");
  expect(result.estimate_usd).toBe(0);
  expect(result.items[0].status).toBe("queued");

  const job = jobRow(result.items[0].job_ids![0]);
  expect(job.type).toBe("audio_generate");
  const params = JSON.parse(job.params_json);
  expect(params.routing.provider).toBe("local");
  expect(params.model_id).toBe(HUNYUAN_FOLEY_MODEL);
  expect(params.cost.estimated_usd).toBe(0);
  expect(params.promptGraph).toBeDefined();
  expect(params.promptGraph["10"].class_type).toBe("HunyuanModelLoader");
  expect(params.promptGraph["11"].class_type).toBe("HunyuanDependenciesLoader");
  expect(params.promptGraph["30"].class_type).toBe("HunyuanFoleySampler");
  expect(params.promptGraph["30"].inputs.prompt).toBe("Distant thunder rolling followed by heavy rain on leaves");
  // From the prompt alone: no picture.
  expect(params.promptGraph["30"].inputs.image).toBeUndefined();
});

test("generateAudio sfx on Local (V2A): synchronized sound queues the Hunyuan Foley graph with LoadVideo and GetVideoComponents", async () => {
  const result = await generation.generateAudio(
    projectId,
    "sfx",
    {
      prompt: "Footsteps and cloth rustle",
      shot_id: ids.shot,
      source_take_id: "scenes/01-start/shots/01-intro/takes/take-01.mp4",
    },
    db,
  );

  expect(result.provider).toBe("local");
  expect(result.estimate_usd).toBe(0);
  expect(result.items[0].status).toBe("queued");

  const job = jobRow(result.items[0].job_ids![0]);
  expect(job.type).toBe("audio_generate");
  const params = JSON.parse(job.params_json);
  expect(params.routing.provider).toBe("local");
  expect(params.model_id).toBe(HUNYUAN_FOLEY_MODEL);
  expect(params.cost.estimated_usd).toBe(0);
  expect(params.promptGraph).toBeDefined();
  expect(params.promptGraph["10"].class_type).toBe("HunyuanModelLoader");
  expect(params.promptGraph["11"].class_type).toBe("HunyuanDependenciesLoader");
  expect(params.promptGraph["20"].class_type).toBe("LoadVideo");
  expect(params.promptGraph["20"].inputs.file).toContain("take-01.mp4");
  expect(params.promptGraph["21"].class_type).toBe("GetVideoComponents");
  expect(params.promptGraph["21"].inputs.video).toEqual(["20", 0]);
  expect(params.promptGraph["30"].class_type).toBe("HunyuanFoleySampler");
  expect(params.promptGraph["30"].inputs.prompt).toBe("Footsteps and cloth rustle");
  expect(params.promptGraph["30"].inputs).toMatchObject({ image: ["21", 0], frame_rate: ["21", 2] });
});

test("estimateWork on Local: reports provider local and $0 estimate for music, sfx, and speech", async () => {
  const estimate = await generation.estimateWork(
    projectId,
    {
      music_duration_s: 30,
      sfx_duration_s: 10,
      speech_shots: [ids.talk],
    },
    db,
  );

  expect(estimate.provider).toBe("local");
  expect(estimate.estimate_usd).toBe(0);
  expect(estimate.items).toEqual([
    { kind: "music", target: "audio", provider: "local", estimate_usd: 0 },
    { kind: "sfx", target: "audio", provider: "local", estimate_usd: 0 },
    { kind: "speech", target: ids.talk, provider: "local", estimate_usd: 0 },
  ]);
});

test("estimateWork prices on a named provider without switching the selected one", async () => {
  const onFal = await generation.estimateWork(projectId, { music_duration_s: 30, provider: "fal" }, db);
  expect(onFal.provider).toBe("fal");
  expect(onFal.items[0]).toMatchObject({ provider: "fal", estimate_usd: expect.any(Number) });
  expect(onFal.items[0].estimate_usd).toBeGreaterThan(0);
  expect((await generation.estimateWork(projectId, { music_duration_s: 30 }, db)).provider).toBe("local");
});

test("generateAudio sfx checks Foley weights on the selected ComfyUI connection, and skips the same call already queued", async () => {
  const { assertWeightsPresent } = await import("../src/server/models/required");
  const take = "scenes/01-start/shots/01-intro/takes/take-01.mp4";
  const result = await generation.generateAudio(
    projectId,
    "sfx",
    { prompt: "Footsteps and cloth rustle", shot_id: ids.shot, source_take_id: take },
    db,
  );
  expect(result.items[0]).toMatchObject({ status: "queued", estimate_usd: 0 });
  expect(
    vi
      .mocked(assertWeightsPresent)
      .mock.calls.map((call) => call[0][0]?.files)
      .filter(Boolean),
  ).toContainEqual([
    "hunyuanvideo_foley_fp8_e4m3fn.safetensors",
    "vae_128d_48k_fp16.safetensors",
    "synchformer_state_dict_fp16.safetensors",
  ]);
  const params = JSON.parse(jobRow(result.items[0].job_ids![0]).params_json);
  expect(params).toMatchObject({
    model_id: HUNYUAN_FOLEY_MODEL,
    routing: { provider: "local", connection_id: "local-comfy", model_id: HUNYUAN_FOLEY_MODEL },
  });
  expect(params.engine).toBeUndefined();
  expect(params.promptGraph["30"].inputs).toMatchObject({ negative_prompt: "", duration: 5, cfg_scale: 4.5, steps: 50 });
  const again = await generation
    .generateAudio(projectId, "sfx", { prompt: "Footsteps and cloth rustle", shot_id: ids.shot, source_take_id: take }, db)
    .catch((error) => error.data);
  expect(again.items[0].status).toBe("skipped");
});

test("a queued MMAudio job for the same sound is different work, so Foley is queued beside it", async () => {
  const first = await generation.generateAudio(projectId, "sfx", { prompt: "Wind in pines", duration_s: 6 }, db);
  const id = first.items[0].job_ids![0];
  const params = JSON.parse(jobRow(id).params_json);
  db.prepare("UPDATE jobs SET params_json = ? WHERE id = ?").run(
    JSON.stringify({ ...params, model_id: "mmaudio", routing: { ...params.routing, model_id: "mmaudio" } }),
    id,
  );
  const again = await generation.generateAudio(projectId, "sfx", { prompt: "Wind in pines", duration_s: 6 }, db);
  expect(again.items[0].status).toBe("queued");
});

test("generateAudio sfx on a ComfyUI provider takes Foley's 1–60 s", async () => {
  const result = await generation.generateAudio(projectId, "sfx", { prompt: "Rain for a long while", duration_s: 45 }, db);
  expect(result.items[0].status).toBe("queued");
  const row = db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(result.items[0].job_ids![0]) as { params_json: string };
  expect(JSON.parse(row.params_json).promptGraph["30"].inputs.duration).toBe(45);
  await expect(generation.generateAudio(projectId, "sfx", { prompt: "Rain too long", duration_s: 61 }, db)).rejects.toThrow(/1–60/);
});

test("generateAudio music on Local: ACE Music Flash by default, one graph for a sung piece or an instrumental", async () => {
  const sung = await generation.generateAudio(
    projectId,
    "music",
    { prompt: "Warm piano ballad", lyrics: "[Verse]\nMorning light", duration_s: 40, seed: 11 },
    db,
  );
  expect(sung).toMatchObject({ provider: "local", estimate_usd: 0, engine: "ace" });
  const params = JSON.parse(jobRow(sung.items[0].job_ids![0]).params_json);
  expect(params.routing).toMatchObject({ provider: "local", model_id: ACE_MUSIC_MODEL });
  expect(params).toMatchObject({ checkpoint: "ace_music_v1_flash_int8_convrot.safetensors", engine: "ace", instrumental: false });
  expect(params.yue2_instrumental).toBeUndefined();
  // The visible prompt and lyrics go to ACE byte for byte, planner and music alike, with the duration as its maximum.
  for (const id of ["6", "7"]) {
    expect(params.promptGraph[id].inputs).toMatchObject({
      caption: "Warm piano ballad",
      lyrics: "[Verse]\nMorning light",
      duration: 40,
      seed: 11,
    });
  }
  expect(Object.values(params.promptGraph).some((node: any) => /YuE/.test(node.class_type))).toBe(false);

  // An instrumental is the same single graph with empty lyrics, which ACE reads as [Instrumental]; no planner-only pass.
  const instrumental = await generation.generateAudio(projectId, "music", { prompt: "Quiet strings", duration_s: 30 }, db);
  const inst = JSON.parse(jobRow(instrumental.items[0].job_ids![0]).params_json);
  expect(inst).toMatchObject({ instrumental: true, lyrics: "", engine: "ace" });
  expect(inst.yue2_instrumental).toBeUndefined();
  expect(inst.promptGraph["7"].inputs.lyrics).toBe("");
  expect(inst.promptGraph["13"].class_type).toBe("SaveAudioAdvanced");

  // The same piece from YuE2 is other work, so it is queued beside the ACE one.
  const yue2 = await generation.generateAudio(projectId, "music", { prompt: "Quiet strings", duration_s: 30, engine: "yue2" }, db);
  expect(yue2.items[0].status).toBe("queued");
  expect(JSON.parse(jobRow(yue2.items[0].job_ids![0]).params_json).routing.model_id).toBe(YUE2_MUSIC_MODEL);
});

test("a music call without engine uses the project's music_engine; an explicit engine wins; FAL refuses either by name", async () => {
  const file = join(root, "valryn.json");
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), music_engine: "yue2" }));
  const fromProject = await generation.generateAudio(projectId, "music", { prompt: "Strings", lyrics: "Rain", duration_s: 30 }, db);
  expect(fromProject.engine).toBe("yue2");
  expect(JSON.parse(jobRow(fromProject.items[0].job_ids![0]).params_json).routing.model_id).toBe(YUE2_MUSIC_MODEL);
  const named = await generation.generateAudio(
    projectId,
    "music",
    { prompt: "Strings", lyrics: "Rain", duration_s: 30, engine: "ace" },
    db,
  );
  expect(JSON.parse(jobRow(named.items[0].job_ids![0]).params_json).routing.model_id).toBe(ACE_MUSIC_MODEL);

  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "fal-default" }),
  );
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('fal_api_key', ?)`).run(JSON.stringify("test-key"));
  const before = (db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;
  // Lyria is FAL's music; the project's YuE2 is refused by name, never swapped for Lyria.
  await expect(
    generation.generateAudio(projectId, "music", { prompt: "Other", duration_s: 30, allow_unknown_cost: true }, db),
  ).rejects.toThrow(/music_engine in valryn\.json/);
  await expect(
    generation.generateAudio(projectId, "music", { prompt: "Other", duration_s: 30, engine: "ace", allow_unknown_cost: true }, db),
  ).rejects.toThrow(/not on FAL\.AI/);
  await expect(generation.estimateWork(projectId, { music_duration_s: 30 }, db)).rejects.toThrow(/music_engine in valryn\.json/);
  expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: before });
});

test("Modal renders ACE Music Flash by default, an instrumental included, priced from ACE's own runs, never YuE2's", async () => {
  db.prepare("UPDATE backends SET is_active = 0").run();
  db.prepare(
    `INSERT INTO backends (id, name, kind, url, is_active, last_status, last_seen_at)
    VALUES ('modal-1', 'Modal', 'modal', 'https://ws--valryn-studio-comfy.modal.run', 1, 'connected', ?)`,
  ).run(new Date().toISOString());
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('generation_provider', ?)`).run(
    JSON.stringify({ connection_id: "modal-1" }),
  );
  // A measured YuE2 run on Modal prices YuE2 only.
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, params_json, cost_usd, cost_basis, created_at, finished_at)
    VALUES ('yue2-measured', ?, 'audio_generate', 'done', ?, 0.05, 'measured', ?, ?)`,
  ).run(
    projectId,
    JSON.stringify({ routing: { provider: "modal", model_id: YUE2_MUSIC_MODEL }, audio_kind: "music", duration_s: 30 }),
    new Date().toISOString(),
    new Date().toISOString(),
  );
  expect((await generation.estimateWork(projectId, { music_duration_s: 30 }, db)).items[0]).toMatchObject({
    kind: "music",
    provider: "modal",
    estimate_usd: null,
  });
  await expect(generation.generateAudio(projectId, "music", { prompt: "Strings", lyrics: "Rain", duration_s: 30 }, db)).rejects.toThrow(
    /allow_unknown_cost/,
  );

  const sung = await generation.generateAudio(
    projectId,
    "music",
    { prompt: "Strings", lyrics: "Rain", duration_s: 30, allow_unknown_cost: true },
    db,
  );
  expect(sung.engine).toBe("ace");
  const sungParams = JSON.parse(jobRow(sung.items[0].job_ids![0]).params_json);
  expect(sungParams.routing).toMatchObject({ provider: "modal", model_id: ACE_MUSIC_MODEL });
  expect(sungParams.engine).toBe("ace");
  expect(sungParams.promptGraph["6"].class_type).toBe("AceMusicFlashGenerateABC");
  expect(sungParams.cost.estimated_usd).toBeNull();
  // An ACE instrumental is one prompt, so Modal's one durable call renders it, as YuE2's two-prompt instrumental is not.
  const instrumental = await generation.generateAudio(
    projectId,
    "music",
    { prompt: "Strings", duration_s: 30, engine: "ace", queue_behind: true, allow_unknown_cost: true },
    db,
  );
  const instrumentalParams = JSON.parse(jobRow(instrumental.items[0].job_ids![0]).params_json);
  expect(instrumentalParams.promptGraph["6"].inputs.lyrics).toBe("");
  expect(instrumentalParams.yue2_instrumental).toBeUndefined();
});

test("engine applies to music only: a sound effect naming one is refused", async () => {
  await expect(generation.generateAudio(projectId, "sfx", { prompt: "Rain", duration_s: 8, engine: "ace" } as any, db)).rejects.toThrow(
    /music only/,
  );
  expect(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()).toEqual({ n: 0 });
});

test("a shot named by its folder is queued by its id, and matched as the same work the second time", async () => {
  const input = { prompt: "Rain on leaves", duration_s: 6, shot_id: "scenes/01-start/shots/02-talk" };
  const first = await generation.generateAudio(projectId, "sfx", input, db);
  expect(first.items[0].status).toBe("queued");
  expect(JSON.parse(jobRow(first.items[0].job_ids![0]).params_json).shot_id).toBe(ids.talk);
  expect((await generation.generateAudio(projectId, "sfx", input, db)).items[0]).toMatchObject({ status: "skipped" });
  expect((await generation.generateAudio(projectId, "sfx", { ...input, shot_id: ids.talk }, db)).items[0]).toMatchObject({
    status: "skipped",
  });
});
