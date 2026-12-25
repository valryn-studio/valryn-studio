import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { ffmpegPath } from "../src/server/media/ffmpeg";
import os from "os";
import { execFileSync } from "child_process";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { createShot, getShot, attachReferenceToShot, detachReferenceFromShot, listShotReferences } from "../src/server/project/shots";
import { attachAssetToShot, updateShot } from "../src/server/project/shots";
import { createAsset, createAssetImage } from "../src/server/project/assets";
import { createScene } from "../src/server/project/scenes";
import { composeShot } from "../src/server/prompt/compose";
import { createProject, stageFile, writeProjectMedia } from "./helpers/project";

let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
const { GET: getReferences } = await import("../app/api/projects/[id]/references/route");

function setupInMemoryDb(): Database.Database {
  const db = new Database(":memory:");
  const schemaPath = path.resolve(process.cwd(), "src/server/db/schema.sql");
  const schemaSql = fs.readFileSync(schemaPath, "utf-8");
  db.exec(schemaSql);
  return db;
}

/**
 * Real clips, because the resampling decision is made from a real ffprobe.
 * Written once into the OS temp dir; the suite skips these two cases if ffmpeg
 * is not on PATH rather than failing on a machine that cannot make them.
 */
function buildFixtures(): { thirtyFps: string; twentyFourFps: string } | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "valryn-refvid-"));
  const made = { thirtyFps: path.join(dir, "clip30.mp4"), twentyFourFps: path.join(dir, "clip24.mp4") };
  try {
    for (const [file, rate] of [
      [made.thirtyFps, 30],
      [made.twentyFourFps, 24],
    ] as const) {
      execFileSync(
        ffmpegPath(),
        [
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          `testsrc=size=320x176:rate=${rate}:duration=2`,
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-shortest",
          file,
        ],
        { timeout: 60_000 },
      );
    }
    return made;
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    return null;
  }
}

/*
  Real clips, because the resample decision is made from a real ffprobe reading
  and a stubbed one would assert our own assumption back at us. Built at module
  scope so `skipIf` can see the result: a machine with no ffmpeg skips these two
  rather than failing.
*/
const fixtures = buildFixtures();
// The clips live in one mkdtemp folder; remove it with them.
afterAll(() => {
  if (fixtures) fs.rmSync(path.dirname(fixtures.thirtyFps), { recursive: true, force: true });
});

describe("Multi-Modal Media References (Video, Audio, Image)", () => {
  let projectId: string;
  let sceneId: string;
  /** A media file in the project folder, with what a probe measured in its sidecar. Returns its stored path. */
  const media = (relative: string, sidecar: Record<string, unknown> = {}, bytes?: Buffer) =>
    writeProjectMedia(projectId, relative, sidecar, { db, bytes }).stored;

  beforeEach(() => {
    db = setupInMemoryDb();
    db.prepare("INSERT INTO backends (id, name, kind, url, is_active) VALUES (?, ?, 'local', ?, 0)").run(
      "test-local",
      "Test ComfyUI",
      "http://127.0.0.1:8188",
    );
    projectId = createProject({ name: "Test Project", aspect_ratio: "16:9", video_quality: "768p" }, db).id;
    sceneId = createScene(projectId, "Act 1", undefined, null, db).id;
  });

  afterEach(() => {
    db?.close();
  });

  it("attaches, lists, and detaches media references on a shot", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "Hero walks through rain" },
      },
      db,
    );

    const image = media("unassigned/images/img1.png");
    const motion = media("unassigned/videos/motion1.mp4");
    const rain = media("unassigned/audio/rain.mp3");

    // 1. Attach an image reference
    attachReferenceToShot(shot.id, { ref_kind: "image", file_path: image, label: "Concept Art" }, db);

    // 2. Attach a video motion reference
    attachReferenceToShot(shot.id, { ref_kind: "video", file_path: motion, label: "Walk Cycle Motion" }, db);

    // 3. Attach an audio atmosphere reference
    attachReferenceToShot(shot.id, { ref_kind: "audio", file_path: rain, label: "Rain Audio" }, db);

    const refs = listShotReferences(shot.id, db);
    expect(refs).toHaveLength(3);
    expect(refs.map((r) => r.ref_kind)).toEqual(["image", "video", "audio"]);

    const retrievedShot = getShot(shot.id, db);
    expect(retrievedShot?.attached_references).toHaveLength(3);

    // 4. Detach video by file_path
    detachReferenceFromShot(shot.id, motion, null, db);
    const remainingRefs = listShotReferences(shot.id, db);
    expect(remainingRefs).toHaveLength(2);
    expect(remainingRefs.some((r) => r.file_path === motion)).toBe(false);
  });

  it("detaches media references by ref_id or secondary identifier", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "Character walking" },
      },
      db,
    );

    const videoId = crypto.randomUUID();
    const imageId = crypto.randomUUID();
    const video = media("unassigned/videos/gen-video-123.mp4", { id: videoId });
    const image = media("unassigned/images/ref_image_456.png", { id: imageId });
    attachReferenceToShot(shot.id, { ref_kind: "video", ref_id: videoId, file_path: video, label: "Sample Video" }, db);
    attachReferenceToShot(shot.id, { ref_kind: "image", ref_id: imageId, file_path: image, label: "Sample Image" }, db);

    expect(listShotReferences(shot.id, db)).toHaveLength(2);

    // Detach video by ref_id alone
    detachReferenceFromShot(shot.id, videoId, null, db);
    const afterVideoDetach = listShotReferences(shot.id, db);
    expect(afterVideoDetach).toHaveLength(1);
    expect(afterVideoDetach[0].ref_id).toBe(imageId);

    // Detach image by passing file_path and ref_id together
    detachReferenceFromShot(shot.id, image, imageId, db);
    expect(listShotReferences(shot.id, db)).toHaveLength(0);
  });

  it.skipIf(!fixtures)("compiles prompts allocating <Picture N>, <Video N>, and <Audio N> with composite taskPrefix", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: {
          action: "A character runs toward the camera in heavy rain.",
          soundscape: "Thunder rumbles in the distance.",
        },
      },
      db,
    );

    const charAsset = createAsset(
      {
        project_id: projectId,
        kind: "character",
        name: "Elena",
        appearance_notes: "Tall with dark jacket",
      },
      db,
    );

    createAssetImage({ asset_id: charAsset.id, role: "face", file_path: stageFile(projectId, "elena_face.png") }, db);
    const newest = createAssetImage({ asset_id: charAsset.id, role: "body", file_path: stageFile(projectId, "elena_body.png") }, db);

    // Attach character to shot
    attachAssetToShot(shot.id, charAsset.id, {}, db);

    // Attach video motion reference and audio reference
    /*
      A real clip, because the soundtrack decision is a measurement now.

      This used to attach a path that existed only in the database and assert
      the audio wiring from a `generations.has_audio` row — which is exactly the
      fabricated-metadata pattern that made a 30fps upload read back as 24.
    */
    const motionClip = media(
      "unassigned/videos/run_motion.mp4",
      { settings: { duration_s: 2, fps: 24 }, has_audio: true },
      fs.readFileSync(fixtures!.twentyFourFps),
    );
    attachReferenceToShot(shot.id, { ref_kind: "video", file_path: motionClip, label: "Running Pace Reference" }, db);

    attachReferenceToShot(
      shot.id,
      { ref_kind: "audio", file_path: media("unassigned/audio/thunder_ambience.mp3"), label: "Thunder Ambience" },
      db,
    );

    const composed = composeShot(shot.id, { db, seed: 12345 });

    // Verify taskPrefix is composite
    // ref-en's task types: a motion clip is still reference generation; a voice or sound clip adds audio reference.
    expect(composed.draft.task_prefix).toBe("reference generation + audio reference");
    expect(composed.draft.sections.summary.startsWith("[reference generation + audio reference] ")).toBe(true);
    expect(composed.draft.sections.retention_analysis).toMatch(/<Video 1> \(motion and camera movement\): weak_reference/);
    expect(composed.draft.sections.retention_analysis).toMatch(/<Audio 1>: reference/);

    // Verify labels are allocated
    const labels = composed.draft.ref_labels;
    const pictureLabels = labels.filter((l) => l.label_kind === "picture");
    const videoLabels = labels.filter((l) => l.label_kind === "video");
    const audioLabels = labels.filter((l) => l.label_kind === "audio");

    // A whole-asset attachment sends one still: the favorite, else the newest.
    expect(pictureLabels).toHaveLength(1);
    expect(pictureLabels[0].file_path).toBe(newest.file_path);
    expect(videoLabels).toHaveLength(1);
    expect(videoLabels[0].label).toBe("<Video 1>");
    expect(audioLabels).toHaveLength(1);
    expect(audioLabels[0].label).toBe("<Audio 1>");

    // Verify video motion reference guidance in prose
    expect(composed.draft.text).toContain("<Video 1>");
    expect(composed.draft.text).toContain("<Audio 1>");

    // Verify ComfyUI graph includes image, video, and audio references
    const h3Node = Object.values(composed.graph).find((n: any) => n.class_type === "MiniMaxH3ReferenceToVideo");
    expect(h3Node).toBeDefined();

    const graphInputs = (h3Node as any).inputs;
    expect(graphInputs["ref_images.ref_image_0"]).toBeDefined();
    expect(graphInputs["ref_videos.ref_video_0"]).toBeDefined();
    expect(graphInputs["ref_audios.ref_audio_0"]).toBeDefined();

    const compNodeEntry = Object.entries(composed.graph).find(([_, n]: [string, any]) => n.class_type === "GetVideoComponents");
    expect(compNodeEntry).toBeDefined();
    const [compNodeId] = compNodeEntry!;
    expect(graphInputs["ref_videos.ref_video_0"]).toEqual([compNodeId, 0]);
    // The video's soundtrack is not wired: H3 would label it <Audio 1> and the
    // listed audio file, cited as <Audio 1>, would become <Audio 2>.
    expect(graphInputs["ref_video_audios.ref_video_audio_0"]).toBeUndefined();
  });

  it("wires a standalone image reference into ref_images, not only the video", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "The subject stands in the new environment." },
      },
      db,
    );

    const backplate = media("unassigned/images/backplate.png");
    attachReferenceToShot(shot.id, { ref_kind: "image", file_path: backplate, label: "Back Plate" }, db);
    attachReferenceToShot(shot.id, { ref_kind: "video", file_path: media("unassigned/videos/pan.mp4"), label: "Pan" }, db);

    const composed = composeShot(shot.id, { db, seed: 7 });
    const h3: any = Object.values(composed.graph).find((n: any) => n.class_type === "MiniMaxH3ReferenceToVideo");

    expect(h3.inputs["ref_images.ref_image_0"]).toBeDefined();
    expect(h3.inputs["ref_videos.ref_video_0"]).toBeDefined();

    const [loaderId] = h3.inputs["ref_images.ref_image_0"];
    expect(composed.graph[loaderId].inputs.image).toBe(backplate);

    // The composed draft names the picture, or H3 has nothing to bind it to.
    expect(composed.prompt_text).toContain("<Picture 1>");

    // Nothing recorded a soundtrack for the pan, so none is wired.
    expect(h3.inputs["ref_video_audios.ref_video_audio_0"]).toBeUndefined();
  });

  it("composes a stored prompt that cites no attached reference verbatim", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "The subject stands in the new environment." },
      },
      db,
    );

    attachReferenceToShot(shot.id, { ref_kind: "image", file_path: media("unassigned/images/backplate.png"), label: "Back Plate" }, db);

    updateShot(shot.id, { prompt_override: "Replace the background with the provided reference image." }, db);

    const composed = composeShot(shot.id, { db, seed: 7 });
    expect(composed.prompt_text).toBe("Replace the background with the provided reference image.");
  });

  it("numbers labels per category, not left to right across kinds", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "Mixed reference test." },
      },
      db,
    );

    // Attached in this order: video, image, video, audio. The order is the reference list's in shot.json.
    const a = media("unassigned/videos/a.mp4");
    const b = media("unassigned/images/b.png");
    const c = media("unassigned/videos/c.mp4");
    const d = media("unassigned/audio/d.wav");
    for (const ref of [
      { ref_kind: "video" as const, file_path: a, label: "A" },
      { ref_kind: "image" as const, file_path: b, label: "B" },
      { ref_kind: "video" as const, file_path: c, label: "C" },
      { ref_kind: "audio" as const, file_path: d, label: "D" },
    ]) {
      attachReferenceToShot(shot.id, ref, db);
    }

    const composed = composeShot(shot.id, { db, seed: 3 });
    const label = (fp: string) => composed.draft.ref_labels.find((l) => l.file_path === fp)?.label;

    expect(label(a)).toBe("<Video 1>");
    expect(label(b)).toBe("<Picture 1>");
    expect(label(c)).toBe("<Video 2>");
    expect(label(d)).toBe("<Audio 1>");

    // Each category fills its own zero-indexed slot run.
    const h3: any = Object.values(composed.graph).find((n: any) => n.class_type === "MiniMaxH3ReferenceToVideo");
    const loaderFor = (key: string) => composed.graph[h3.inputs[key][0]];
    expect(loaderFor("ref_images.ref_image_0").inputs.image).toBe(b);
    expect(composed.graph[loaderFor("ref_videos.ref_video_0").inputs.video[0]].inputs.file).toBe(a);
    expect(composed.graph[loaderFor("ref_videos.ref_video_1").inputs.video[0]].inputs.file).toBe(c);
    expect(loaderFor("ref_audios.ref_audio_0").inputs.audio).toBe(d);
  });

  it.skipIf(!fixtures)("decimates a non-24fps reference clip and wires none of its soundtrack", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "Motion reference test." },
      },
      db,
    );
    const clip30 = media(
      "unassigned/videos/clip30.mp4",
      { settings: { duration_s: 2, fps: 30 }, has_audio: true },
      fs.readFileSync(fixtures!.thirtyFps),
    );
    attachReferenceToShot(shot.id, { ref_kind: "video", file_path: clip30, label: "30fps clip" }, db);

    const composed = composeShot(shot.id, { db, seed: 11 });
    const h3: any = Object.values(composed.graph).find((n: any) => n.class_type === "MiniMaxH3ReferenceToVideo");

    const [framesNode] = h3.inputs["ref_videos.ref_video_0"];
    const sampler = composed.graph[composed.graph[framesNode].inputs.video[0]];
    expect(sampler.class_type).toBe("VideoFrameSample");
    expect(sampler.inputs.strategy).toBe("uniform");

    // 2s of 30fps is 24 frames of real time at 24fps, walked onto the 17k+5 grid.
    expect(sampler.inputs.num_frames % 17).toBe(5);
    expect(sampler.inputs.num_frames).toBeLessThan(60);

    // The clip has sound, but its soundtrack would take an <Audio N> label the prompt never cites.
    expect(h3.inputs["ref_video_audios.ref_video_audio_0"]).toBeUndefined();
  });

  it.skipIf(!fixtures)("passes a 24fps clip through with no resampler", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "Already correct." },
      },
      db,
    );
    const clip24 = media(
      "unassigned/videos/clip24.mp4",
      { settings: { duration_s: 2, fps: 24 }, has_audio: true },
      fs.readFileSync(fixtures!.twentyFourFps),
    );
    attachReferenceToShot(shot.id, { ref_kind: "video", file_path: clip24, label: "24fps clip" }, db);

    const composed = composeShot(shot.id, { db, seed: 11 });
    expect(Object.values(composed.graph).some((n: any) => n.class_type === "VideoFrameSample")).toBe(false);
  });

  it("inserts no resampler for a clip whose frame rate is not yet measured", () => {
    /*
      The frame rate comes from the clip's sidecar, not a live ffprobe, so a
      clip whose ingest measurement was never recorded reads as NULL. No `VideoFrameSample` is inserted for it, which is "assume 24" by
      another route: feed H3 a 30fps clip described as 24 and every gesture is
      25% slow, with no error anywhere. The original remains unmodified; no prompt diagnostic is generated.
    */
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "Not yet measured." },
      },
      db,
    );
    const clipPath = media("unassigned/videos/unmeasured.mp4");
    attachReferenceToShot(shot.id, { ref_kind: "video", file_path: clipPath, label: "unmeasured clip" }, db);

    const composed = composeShot(shot.id, { db, seed: 11 });

    expect(Object.values(composed.graph).some((n: any) => n.class_type === "VideoFrameSample")).toBe(false);
  });

  /*
    What the box holds is what is dispatched, and nothing re-composes over it.

    The previous version of this test built its shot with the `createShot`
    accessor, which never writes `prompt_override` - so it exercised a path the
    app does not take and passed while the defect it was named for was live. The
    real route seeds nothing now, and this asserts that: a stored prompt from an
    import is honoured verbatim, and an explicit prompt beats it, whatever
    either one looks like.
  */
  it("sends the caller's prompt verbatim, whatever shape it is", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "Initial action text" },
      },
      db,
    );

    const charAsset = createAsset({ project_id: projectId, kind: "character", name: "Elena" }, db);
    createAssetImage({ asset_id: charAsset.id, role: "view", file_path: stageFile(projectId, "elena_face.png") }, db);
    attachAssetToShot(shot.id, charAsset.id, {}, db);

    const typed = "Cinematic, medium shot. Elena gazes across the flooded ruins. <Picture 1> is Elena.";
    const composed = composeShot(shot.id, { prompt: typed, db });

    expect(composed.prompt_text).toBe(typed);
    expect(composed.is_override).toBe(true);
    // The picture is still wired, because the graph reads the composer's labels.
    expect(composed.graph["30"].inputs["ref_images.ref_image_0"]).toBeDefined();
    expect(composed).not.toHaveProperty("lint");
  });

  /*
    The regression itself: a stored prompt must not outrank the box.

    A shot created through POST /shots used to have `prompt_override` seeded
    from a composition taken BEFORE its references were attached. That text won
    every later generation and cited no picture, so each attached still was
    loaded, encoded and billed for and then ignored by H3 - the graph wired it,
    the prompt never named it.
  */
  it("lets the caller's prompt beat a stored one that names no reference", () => {
    const shot = createShot(
      {
        project_id: projectId,
        scene_id: sceneId,
        mode: "Ref2VA",
        duration_s: 5,
        intent: { action: "Elena walks" },
      },
      db,
    );

    // A stale, reference-free prompt of exactly the shape the seed used to write.
    const stale = composeShot(shot.id, { db }).draft.text;
    updateShot(shot.id, { prompt_override: stale }, db);
    expect(stale).not.toContain("<Picture 1>");

    const charAsset = createAsset({ project_id: projectId, kind: "character", name: "Elena" }, db);
    createAssetImage({ asset_id: charAsset.id, role: "view", file_path: stageFile(projectId, "elena.png") }, db);
    attachAssetToShot(shot.id, charAsset.id, {}, db);

    const typed = "Elena walks through the ruins. <Picture 1> is Elena.";
    const composed = composeShot(shot.id, { prompt: typed, db });

    expect(composed.prompt_text).toBe(typed);
    expect(composed.prompt_text).toContain("<Picture 1>");
    expect(composed.graph["30"].inputs["ref_images.ref_image_0"]).toBeDefined();
  });

  it("applies the unified picker limit to the combined result", async () => {
    media("unassigned/images/older.png", { name: "Older image", origin: "imported", created_at: "2098-01-01T00:00:00.000Z" });
    media("unassigned/images/newer.png", { name: "Newer image", origin: "imported", created_at: "2098-01-02T00:00:00.000Z" });
    const one = crypto.randomUUID();
    const two = crypto.randomUUID();
    media("unassigned/videos/one.mp4", { id: one, name: "Video one", prompt_mode: "upload", created_at: "2099-01-01T00:00:00.000Z" });
    media("unassigned/videos/two.mp4", { id: two, name: "Video two", prompt_mode: "upload", created_at: "2099-01-02T00:00:00.000Z" });

    const response = await getReferences(new Request(`http://localhost/api/projects/${projectId}/references?limit=2`), {
      params: Promise.resolve({ id: projectId }),
    });
    const body = await response.json();
    expect(body.items).toHaveLength(2);
    expect(body.items.map((item: any) => item.id)).toEqual([two, one]);
    expect(body.has_more).toBe(true);
  });

  it("gives a folder video without a stored thumbnail its served poster, never the video file as an image", async () => {
    const take = crypto.randomUUID();
    media("unassigned/videos/take-01.mp4", { id: take, name: "Take", created_at: "2099-01-03T00:00:00.000Z" });
    const response = await getReferences(new Request(`http://localhost/api/projects/${projectId}/references?category=video`), {
      params: Promise.resolve({ id: projectId }),
    });
    const item = (await response.json()).items.find((entry: any) => entry.id === take);
    expect(item.thumbUrl).toMatch(/thumbnail=1$/);
    expect(item.thumbUrl).not.toBe(item.url);
  });

  it("draws the picker's stills from their small preview and opens the original", async () => {
    const still = crypto.randomUUID();
    media("unassigned/images/still-01.png", { id: still, name: "Still", origin: "imported", created_at: "2099-01-04T00:00:00.000Z" });
    const response = await getReferences(new Request(`http://localhost/api/projects/${projectId}/references?category=image`), {
      params: Promise.resolve({ id: projectId }),
    });
    const item = (await response.json()).items.find((entry: any) => entry.id === still);
    expect(item.thumbUrl).toBe(`${item.url}?thumbnail=1`);
    expect(item.url).toMatch(/still-01\.png$/);
  });
});
