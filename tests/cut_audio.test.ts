import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { createProject, projectRoot, readProjectJson, writeAsset, writeProjectMedia, writeScene, writeShot } from "./helpers/project";
import { assignShotTake } from "../src/server/project/shots";
import { assignCutAudio, unassignGeneration } from "../src/server/project/filing";
import { countProjectAudio, listProjectAudio } from "../src/server/project/media-library";
import { reorderScenes } from "../src/server/project/scenes";
import { landFolderMedia } from "../src/server/project-fs/land";
import { assignCutAudioFiles } from "../src/server/ops/lib/selections";
import { listMedia } from "../src/server/ops/lib/projects";

describe("The cut's own audio in cut/audio/", () => {
  let db: Database.Database;
  let projectId: string;
  let root: string;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    projectId = createProject({ name: "Cut Audio" }, db).id;
    root = projectRoot(projectId, db);
  });

  afterEach(() => db.close());

  const writeCut = (cut: unknown) => fs.writeFileSync(path.join(root, "cut.json"), typeof cut === "string" ? cut : JSON.stringify(cut));
  const cue = (id: string, file: string) => ({ id, kind: "music", path: file, start_s: 0 });
  const cueA = "11111111-1111-4111-8111-111111111111";
  const cueB = "22222222-2222-4222-8222-222222222222";

  it("files unassigned audio into the cut, counts it as assigned, and moves the cues that play it", () => {
    const music = writeProjectMedia(projectId, "unassigned/audio/music-30.mp3", { role: "music" }, { db });
    const other = writeProjectMedia(projectId, "unassigned/audio/music-31.mp3", { role: "music" }, { db });
    writeCut({ cues: [cue(cueA, music.path), cue(cueB, other.path)] });

    const [moved] = assignCutAudio(projectId, [music.id], db, "score");

    expect(moved.to).toBe("cut/audio/score/music-01.mp3");
    expect(fs.existsSync(path.join(root, "cut/audio/score/music-01.json"))).toBe(true);
    expect(fs.existsSync(path.join(root, "unassigned/audio/music-30.mp3"))).toBe(false);
    const cues = readProjectJson(projectId, "cut.json", db).cues;
    expect(cues.map((entry: { path: string }) => entry.path)).toEqual([moved.to, other.path]);
    expect(listProjectAudio(projectId, "unassigned", db).map((item) => item.id)).toEqual([other.id]);
    expect(listProjectAudio(projectId, "assigned", db)).toEqual([
      expect.objectContaining({ id: music.id, in_cut: true, can_add_to_cut: false }),
    ]);
    expect(countProjectAudio(projectId, db)).toEqual({ all: 2, assigned: 1, unassigned: 1 });
  });

  it("returns cut audio to unassigned/ with Remove, and its cue follows", () => {
    const music = writeProjectMedia(projectId, "cut/audio/music-01.mp3", { role: "music" }, { db });
    writeCut({ cues: [cue(cueA, music.path)] });

    expect(unassignGeneration(music.id, projectId, db)).toBe(true);

    const cues = readProjectJson(projectId, "cut.json", db).cues;
    expect(cues[0].path).toMatch(/^unassigned\/audio\/music-\d+\.mp3$/);
    expect(fs.existsSync(path.join(root, cues[0].path))).toBe(true);
  });

  it("never takes audio another folder owns, nor a voice", () => {
    const scene = writeScene(projectId, "Dawn", {}, db);
    const owned = writeProjectMedia(projectId, `${scene.folder}/audio/music-01.mp3`, { role: "music" }, { db });
    const voice = writeProjectMedia(projectId, "voices/voice-01.mp3", { role: "voice" }, { db });

    expect(() => assignCutAudio(projectId, [owned.id], db)).toThrow(/belongs to another folder/);
    expect(() => assignCutAudio(projectId, [voice.id], db)).toThrow(/belongs to another folder/);
    expect(fs.existsSync(path.join(root, owned.path))).toBe(true);
    expect(fs.existsSync(path.join(root, voice.path))).toBe(true);
  });

  it("counts a voice a character speaks in as that character's, in the Audio view and through the ops", async () => {
    const used = writeProjectMedia(projectId, "voices/voice-01.mp3", { role: "voice", prompt: "Hello there." }, { db });
    const spare = writeProjectMedia(projectId, "voices/voice-02.mp3", { role: "voice", prompt: "Hello again." }, { db });
    const mother = writeAsset(
      projectId,
      "character",
      "Mother",
      { qwen_voice: { reference_audio: used.path, reference_text: "Hello there." } },
      db,
    );

    expect(listProjectAudio(projectId, "unassigned", db).map((item) => item.id)).toEqual([spare.id]);
    expect(listProjectAudio(projectId, "assigned", db)).toEqual([expect.objectContaining({ id: used.id, voice_of: [mother.id] })]);
    expect(countProjectAudio(projectId, db)).toEqual({ all: 2, assigned: 1, unassigned: 1 });

    const listed = await listMedia(projectId, db, { owner: "voices" });
    expect(listed.media.find((row) => row.path === used.path)).toEqual(
      expect.objectContaining({ selected: true, voice_of: [{ id: mother.id, name: "Mother" }] }),
    );
    expect(listed.media.find((row) => row.path === spare.path)).toEqual(expect.objectContaining({ selected: false, voice_of: [] }));
    expect((await listMedia(projectId, db, { owner: mother.id })).media.map((row) => row.path)).toEqual([used.path]);
  });

  it("refuses a sorting folder that is not one plain name", () => {
    const music = writeProjectMedia(projectId, "unassigned/audio/music-01.mp3", { role: "music" }, { db });
    expect(() => assignCutAudio(projectId, [music.id], db, "../escape")).toThrow(/one plain name/);
    expect(() => assignCutAudio(projectId, [music.id], db, "a/b")).toThrow(/one plain name/);
    expect(fs.existsSync(path.join(root, music.path))).toBe(true);
  });

  it("refuses the move while cut.json does not read and names the file, so no cue is left behind", () => {
    const music = writeProjectMedia(projectId, "unassigned/audio/music-01.mp3", { role: "music" }, { db });
    writeCut(`{ "cues": [ { "path": "${music.path}" ] }`);

    expect(() => assignCutAudio(projectId, [music.id], db)).toThrow(/cut\.json does not read/);
    expect(fs.existsSync(path.join(root, music.path))).toBe(true);
    expect(fs.existsSync(path.join(root, "cut/audio"))).toBe(false);
  });

  it("lands a job's output in cut/audio/ when its target is the cut", () => {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-cut-"));
    try {
      const source = path.join(staging, "out.mp3");
      fs.writeFileSync(source, "music");
      const landed = landFolderMedia(root, { target_id: null, target_kind: null, subfolder: "cut", role: "music" }, source, {
        kind: "audio",
      } as never);
      expect(landed.path).toBe("cut/audio/music-01.mp3");
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });

  it("through the op, files audio into the cut by path, lists it under cut, and removes it again", async () => {
    const music = writeProjectMedia(projectId, "unassigned/audio/speech-04.mp3", { role: "speech" }, { db });
    writeCut({ cues: [{ id: cueA, kind: "narration", path: music.path, start_s: 0 }] });

    const added = await assignCutAudioFiles(projectId, { media_ids: [music.path], folder: "narration" }, db);
    expect(added).toEqual({ moved: [{ id: music.id, from: music.path, to: "cut/audio/narration/speech-01.mp3" }] });
    const listed = await listMedia(projectId, db, { owner: "cut" });
    expect(listed.media.map((item: { path: string; owner_kind: string }) => [item.path, item.owner_kind])).toEqual([
      ["cut/audio/narration/speech-01.mp3", "cut"],
    ]);

    const removed = await assignCutAudioFiles(projectId, { media_ids: [music.id], remove: true }, db);
    const back = (removed as { removed: Array<{ to: string }> }).removed[0].to;
    expect(back).toMatch(/^unassigned\/audio\/speech-\d+\.mp3$/);
    expect(readProjectJson(projectId, "cut.json", db).cues[0].path).toBe(back);
  });
});

describe("cut.json follows the files it names when folders are renumbered or media moves", () => {
  let db: Database.Database;
  let projectId: string;
  let root: string;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db);
    projectId = createProject({ name: "Moving Cut" }, db).id;
    root = projectRoot(projectId, db);
  });

  afterEach(() => db.close());

  const uuid = () => crypto.randomUUID();
  const undoDir = () => path.join(root, ".valryn", "history", "cut", "undo");

  it("rewrites every path a reorder moves: picture items, cues, layer clips, backdrops, and the undo history", () => {
    const first = writeScene(projectId, "Dawn", {}, db);
    const second = writeScene(projectId, "Dusk", {}, db);
    const shot = writeShot(projectId, first.folder, {}, db);
    const take = writeProjectMedia(projectId, `${shot.folder}/takes/take-01.mp4`, {}, { db });
    const still = writeProjectMedia(projectId, `${shot.folder}/storyboards/opening-01.png`, {}, { db });
    const cut = {
      edit: [
        { id: uuid(), take: take.path, backdrop: { image: still.path } },
        { id: uuid(), image: still.path, duration_s: 2 },
      ],
      cues: [
        { id: uuid(), kind: "dialogue", path: take.path, start_s: 0 },
        { id: uuid(), kind: "music", path: "cut/audio/music-01.mp3", start_s: 0 },
      ],
      layers: { overlay: [{ id: uuid(), path: take.path, start_s: 0 }] },
    };
    fs.writeFileSync(path.join(root, "cut.json"), JSON.stringify(cut));
    fs.mkdirSync(undoDir(), { recursive: true });
    fs.writeFileSync(
      path.join(undoDir(), "0001.json"),
      JSON.stringify({ text: JSON.stringify({ edit: [{ id: uuid(), take: take.path }] }) }),
    );

    reorderScenes(projectId, [second.id, first.id], db);

    const moved = take.path.replace(first.folder, first.folder.replace(/^scenes\/01-/, "scenes/02-"));
    const movedStill = still.path.replace(first.folder, first.folder.replace(/^scenes\/01-/, "scenes/02-"));
    expect(fs.existsSync(path.join(root, moved))).toBe(true);
    const after = readProjectJson(projectId, "cut.json", db);
    expect(after.edit.map((item: any) => item.take ?? item.image)).toEqual([moved, movedStill]);
    expect(after.edit[0].backdrop).toEqual({ image: movedStill });
    expect(after.cues.map((cue: any) => cue.path)).toEqual([moved, "cut/audio/music-01.mp3"]);
    expect(after.layers.overlay[0].path).toBe(moved);
    // An undo after the reorder must not bring back the old place.
    const snapshot = JSON.parse(fs.readFileSync(path.join(undoDir(), "0001.json"), "utf8"));
    expect(JSON.parse(snapshot.text).edit[0].take).toBe(moved);
  });

  it("keeps the take a mute, a matched grade and the subtitles' timing were decided on when its folder is renumbered", () => {
    const first = writeScene(projectId, "Dawn", {}, db);
    const second = writeScene(projectId, "Dusk", {}, db);
    const shot = writeShot(projectId, first.folder, {}, db);
    const take = writeProjectMedia(projectId, `${shot.folder}/takes/take-01.mp4`, {}, { db });
    const itemId = uuid();
    fs.writeFileSync(
      path.join(root, "cut.json"),
      JSON.stringify({
        edit: [{ id: itemId, take: take.path, mute: true, muted_on: take.path, grade: { match: true, matched_on: take.path } }],
        subtitles: { path: "cut/subtitles.srt", timed_on: { [itemId]: take.path } },
      }),
    );

    reorderScenes(projectId, [second.id, first.id], db);

    const moved = take.path.replace(first.folder, first.folder.replace(/^scenes\/01-/, "scenes/02-"));
    const after = readProjectJson(projectId, "cut.json", db);
    expect(after.edit[0]).toMatchObject({ take: moved, muted_on: moved, grade: { matched_on: moved } });
    expect(after.subtitles.timed_on).toEqual({ [itemId]: moved });
  });

  it("rewrites a picture item's path when its unassigned take is added to a shot", () => {
    const scene = writeScene(projectId, "Dawn", {}, db);
    const shot = writeShot(projectId, scene.folder, {}, db);
    const loose = writeProjectMedia(projectId, "unassigned/videos/take-01.mp4", {}, { db });
    fs.writeFileSync(path.join(root, "cut.json"), JSON.stringify({ edit: [{ id: uuid(), take: loose.path }] }));

    assignShotTake(shot.id, loose.id, db);

    const item = readProjectJson(projectId, "cut.json", db).edit[0];
    expect(item.take).toBe(`${shot.folder}/takes/take-01.mp4`);
    expect(fs.existsSync(path.join(root, item.take))).toBe(true);
  });

  it("refuses a reorder before anything moves when cut.json does not read and names a file inside a moving folder", () => {
    const first = writeScene(projectId, "Dawn", {}, db);
    const second = writeScene(projectId, "Dusk", {}, db);
    fs.writeFileSync(path.join(root, "cut.json"), `{ "edit": [{ "take": "${first.folder}/shots/x/takes/take-01.mp4" `);

    expect(() => reorderScenes(projectId, [second.id, first.id], db)).toThrow(/cut.json does not read/);
    expect(fs.existsSync(path.join(root, first.folder))).toBe(true);
  });
});
