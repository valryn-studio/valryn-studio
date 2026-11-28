import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import os from "os";
import { execFileSync } from "child_process";
import { migrate } from "../src/server/db/migrate";
import { createProject, writeProjectMedia } from "./helpers/project";
import { createScene } from "../src/server/db/accessors/scenes";
import { createShot, listProjectAudio } from "../src/server/db/accessors/shots";
import { createAsset, updateAsset } from "../src/server/db/accessors/assets";
// MEDIA_ROOT honours VALRYN_MEDIA_DIR; a hand-built data/assets path does not,
// so an assertion against one was checking a directory nothing ever writes to.
import { projectMediaDir } from "../src/server/media/paths";

let db: Database.Database;

vi.mock("../src/server/db/connection", () => ({
  getDb: () => db,
}));

const { GET: handleAudioGet, POST: handleAudioPost, PATCH: handleAudioPatch } = await import("../app/api/projects/[id]/audio/route");
const { projectOp } = await import("./helpers/api");

describe("audio management and upload", () => {
  let testProject: any;
  let testScene: any;
  let testShot: any;
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-audio-fixture-"));
  const audioFixturePath = path.join(fixtureDir, "voice.mp3");
  let audioContent: Uint8Array<ArrayBuffer>;

  beforeAll(() => {
    // Generate audio file
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "sine=frequency=1000:r=44100",
      "-t", "0.5", "-c:a", "libmp3lame", "-b:a", "128k",
      audioFixturePath,
    ]);
    audioContent = Uint8Array.from(fs.readFileSync(audioFixturePath));
  });

  afterAll(() => {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);

    testProject = createProject({ name: "Audio Project Film", aspect_ratio: "16:9" }, db);
    testScene = createScene(testProject.id, "Act 1", undefined, null, db);
    testShot = createShot({ project_id: testProject.id, scene_id: testScene.id, duration_s: 5 }, db);
  });

  afterEach(() => {
    const projectDir = projectMediaDir(testProject.id);
    if (fs.existsSync(projectDir)) fs.rmSync(projectDir, { recursive: true, force: true });
    db.close();
  });

  it("names who speaks each speech clip, for Reuse Prompt", () => {
    const mother = createAsset({ project_id: testProject.id, kind: "character", name: "Mother" }, db);
    const father = createAsset({ project_id: testProject.id, kind: "character", name: "Father" }, db);
    updateAsset(mother.id, { qwen_voice: { stock: "zh-f-rural-mother" } }, db);
    updateAsset(father.id, { qwen_voice: { stock: "zh-m-farmer" } }, db);
    const speech = (name: string, voice_id: string) =>
      writeProjectMedia(testProject.id, `unassigned/audio/${name}.flac`, { role: "speech", prompt: "Line", settings: { voice_id } }, { db }).id;
    const byVoice = speech("by-voice", "stock:zh-f-rural-mother");
    const nobody = speech("nobody", "stock:en-m-hero");
    const music = writeProjectMedia(testProject.id, "unassigned/audio/cue.flac", { role: "music", prompt: "Erhu", settings: { voice_id: "stock:zh-m-farmer" } }, { db }).id;

    const speakers = new Map(listProjectAudio(testProject.id, "all", db).map((audio) => [audio.id, audio.speaker_id]));
    expect(speakers.get(byVoice)).toBe(mother.id);
    expect(speakers.get(nobody)).toBeNull();
    expect(speakers.get(music)).toBeNull();
  });

  it("uploads an audio file for a shot", async () => {
    const blob = new Blob([audioContent], { type: "audio/mp3" });
    const file = new File([blob], "narration.mp3", { type: "audio/mp3" });

    const formData = new FormData();
    formData.append("file", file);
    formData.append("shotId", testShot.id);

    const request = new Request(`http://localhost:3000/api/projects/${testProject.id}/audio`, {
      method: "POST",
      body: formData,
    });

    const params = Promise.resolve({ id: testProject.id });
    const response = await handleAudioPost(request, { params });
    expect(response.status).toBe(201);

    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.media_id).toBeDefined();

    const audios = listProjectAudio(testProject.id, "all", db);
    expect(audios.length).toBe(1);
    expect(audios[0].name).toBe("narration");
    expect(audios[0].shot_id).toBe(testShot.id);
    expect(audios[0].media_kind).toBe("audio");
    expect(audios[0].duration_s).toBeGreaterThan(0);
  });

  it("lists project audio with assigned and unassigned filters", async () => {
    // 1. Upload assigned
    const blob1 = new Blob([audioContent], { type: "audio/mp3" });
    const file1 = new File([blob1], "shot_audio.mp3", { type: "audio/mp3" });
    const formData1 = new FormData();
    formData1.append("file", file1);
    formData1.append("shotId", testShot.id);
    await handleAudioPost(
      new Request(`http://localhost:3000/api/projects/${testProject.id}/audio`, { method: "POST", body: formData1 }),
      { params: Promise.resolve({ id: testProject.id }) }
    );

    // 2. Upload unassigned
    const blob2 = new Blob([audioContent], { type: "audio/mp3" });
    const file2 = new File([blob2], "bgm.mp3", { type: "audio/mp3" });
    const formData2 = new FormData();
    formData2.append("file", file2);
    await handleAudioPost(
      new Request(`http://localhost:3000/api/projects/${testProject.id}/audio`, { method: "POST", body: formData2 }),
      { params: Promise.resolve({ id: testProject.id }) }
    );

    // GET all
    const reqAll = new Request(`http://localhost:3000/api/projects/${testProject.id}/audio?filter=all`);
    const resAll = await handleAudioGet(reqAll, { params: Promise.resolve({ id: testProject.id }) });
    const dataAll = await resAll.json();
    expect(dataAll.audio.length).toBe(2);

    // GET assigned
    const reqAssigned = new Request(`http://localhost:3000/api/projects/${testProject.id}/audio?filter=assigned`);
    const resAssigned = await handleAudioGet(reqAssigned, { params: Promise.resolve({ id: testProject.id }) });
    const dataAssigned = await resAssigned.json();
    expect(dataAssigned.audio.length).toBe(1);
    expect(dataAssigned.audio[0].name).toBe("shot_audio");

    // GET unassigned
    const reqUnassigned = new Request(`http://localhost:3000/api/projects/${testProject.id}/audio?filter=unassigned`);
    const resUnassigned = await handleAudioGet(reqUnassigned, { params: Promise.resolve({ id: testProject.id }) });
    const dataUnassigned = await resUnassigned.json();
    expect(dataUnassigned.audio.length).toBe(1);
    expect(dataUnassigned.audio[0].name).toBe("bgm");
  });

  it("lists a designed voice under Voices and never as a line of speech", async () => {
    writeProjectMedia(testProject.id, "voices/voice-01.mp3", {
      role: "voice", prompt: "The fixed passage.", prompt_mode: "tts", settings: { voice_design: "A hoarse ferryman", language_code: "English" },
    }, { db });
    writeProjectMedia(testProject.id, "unassigned/audio/speech-01.mp3", { role: "speech", prompt: "A line.", prompt_mode: "tts" }, { db });
    const list = async (kind: string) => {
      const response = await handleAudioGet(new Request(`http://localhost:3000/api/projects/${testProject.id}/audio?filter=all&audioKind=${kind}`),
        { params: Promise.resolve({ id: testProject.id }) });
      return ((await response.json()).audio as Array<{ name: string }>).map((item) => item.name);
    };
    expect(await list("voice")).toEqual(["A hoarse ferryman"]);
    expect(await list("speech")).toEqual(["Speech 01"]);
  });

  it("renames an audio generation", async () => {
    const blob = new Blob([audioContent], { type: "audio/mp3" });
    const file = new File([blob], "track.mp3", { type: "audio/mp3" });
    const formData = new FormData();
    formData.append("file", file);

    const postRes = await handleAudioPost(
      new Request(`http://localhost:3000/api/projects/${testProject.id}/audio`, { method: "POST", body: formData }),
      { params: Promise.resolve({ id: testProject.id }) }
    );
    const postData = await postRes.json();
    const genId = postData.media_id;

    // Rename
    const renameRes = await handleAudioPatch(
      new Request(`http://localhost:3000/api/projects/${testProject.id}/audio`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: genId, name: "Intro Theme" }),
      }),
      { params: Promise.resolve({ id: testProject.id }) }
    );
    expect(renameRes.status).toBe(200);

    const audios = listProjectAudio(testProject.id, "all", db);
    expect(audios[0].name).toBe("Intro Theme");
  });

  it("keeps its name through the route and its favorite through set_favorite", async () => {
    const blob = new Blob([audioContent], { type: "audio/mp3" });
    const file = new File([blob], "both.mp3", { type: "audio/mp3" });
    const formData = new FormData();
    formData.append("file", file);

    const postRes = await handleAudioPost(
      new Request(`http://localhost:3000/api/projects/${testProject.id}/audio`, { method: "POST", body: formData }),
      { params: Promise.resolve({ id: testProject.id }) }
    );
    const postData = await postRes.json();
    const genId = postData.media_id;

    const patchRes = await handleAudioPatch(
      new Request(`http://localhost:3000/api/projects/${testProject.id}/audio`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: genId, name: "Favorite Theme" }),
      }),
      { params: Promise.resolve({ id: testProject.id }) }
    );
    expect(patchRes.status).toBe(200);
    expect((await projectOp(testProject.id, "set_favorite", { media_id: genId, favorite: true })).status).toBe(200);

    const audios = listProjectAudio(testProject.id, "all", db);
    const target = audios.find((a) => a.id === genId);
    expect(target?.name).toBe("Favorite Theme");
    expect(target?.is_favorite).toBe(true);
  });

  it("trashes audio generation", async () => {
    const blob = new Blob([audioContent], { type: "audio/mp3" });
    const file = new File([blob], "deleteme.mp3", { type: "audio/mp3" });
    const formData = new FormData();
    formData.append("file", file);

    const postRes = await handleAudioPost(
      new Request(`http://localhost:3000/api/projects/${testProject.id}/audio`, { method: "POST", body: formData }),
      { params: Promise.resolve({ id: testProject.id }) }
    );
    const postData = await postRes.json();
    const genId = postData.media_id;

    const trashed = await projectOp(testProject.id, "delete_media", { media_ids: [genId] });
    expect(trashed.result).toMatchObject({ deleted: 1, refused: 0 });

    const audios = listProjectAudio(testProject.id, "all", db);
    expect(audios.length).toBe(0);
  });
});
