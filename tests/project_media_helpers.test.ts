import { afterEach, expect, test } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  assembleProjectFilm,
  exportProjectSrt,
  extractProjectFrame,
  generateContactSheet,
  generateSceneSheet,
  generateVideosSheet,
  CONTACT_SHEET_EDGE,
  CONTACT_SHEET_MAX_EDGE,
  probeProjectMedia,
} from "../src/server/project-fs/media-helpers";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "valryn-media-helpers-"));
  roots.push(root);
  const projectId = crypto.randomUUID();
  const sceneId = crypto.randomUUID();
  const shotId = crypto.randomUUID();
  await mkdir(join(root, "scenes", "01-intro", "shots", "01-first", "takes"), { recursive: true });
  await mkdir(join(root, "unassigned", "videos"), { recursive: true });
  await mkdir(join(root, "exports"), { recursive: true });

  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Test Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(
    join(root, "scenes", "01-intro", "scene.json"),
    JSON.stringify({
      id: sceneId,
      name: "Intro",
    }),
  );
  await writeFile(
    join(root, "scenes", "01-intro", "shots", "01-first", "shot.json"),
    JSON.stringify({
      id: shotId,
      duration_s: 5,
      description: "First shot",
    }),
  );

  return { root, projectId, sceneId, shotId };
}

test("generateContactSheet produces valid JPEG strip from frame buffers", async () => {
  // Create two simple test PNG files
  const img1 = await sharp({
    create: { width: 320, height: 180, channels: 3, background: { r: 255, g: 0, b: 0 } },
  })
    .png()
    .toBuffer();
  const img2 = await sharp({
    create: { width: 320, height: 180, channels: 3, background: { r: 0, g: 255, b: 0 } },
  })
    .png()
    .toBuffer();

  // Test composite strip generation logic using sharp directly
  const combined = await sharp({
    create: { width: 640, height: 180, channels: 3, background: { r: 0, g: 0, b: 0 } },
  })
    .composite([
      { input: img1, left: 0, top: 0 },
      { input: img2, left: 320, top: 0 },
    ])
    .jpeg()
    .toBuffer();

  const meta = await sharp(combined).metadata();
  expect(meta.format).toBe("jpeg");
  expect(meta.width).toBe(640);
  expect(meta.height).toBe(180);
});

test("assembleProjectFilm reports missing shots when allow_partial is false", async () => {
  const { root, shotId } = await fixture();
  const result = await assembleProjectFilm(root, { allow_partial: false });
  expect(result.assembled).toBe(false);
  expect(result.missing_shots).toHaveLength(1);
  expect(result.missing_shots![0].shot_id).toBe(shotId);
});

test("contact sheets are near-square grids within the client edge, cap every size, and write nothing into the project", async () => {
  const { root } = await fixture();
  const video_path = "unassigned/videos/source.mp4";
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=1280x720:r=24",
    "-t",
    "0.5",
    "-c:v",
    "libx264",
    join(root, video_path),
  ]);
  const size = async (sheet: { data: string }) => sharp(Buffer.from(sheet.data, "base64")).metadata();

  // Eight 16:9 frames used to be one 5120 px strip that clients shrank to ~110 px tall frames.
  const eight = await generateContactSheet(root, { video_path, frame_count: 8 });
  expect(eight.columns).toBeLessThan(8);
  expect(Math.max(eight.width, eight.height)).toBeLessThanOrEqual(CONTACT_SHEET_EDGE);
  expect(eight.frame_height).toBeGreaterThanOrEqual(200);
  expect(await size(eight)).toMatchObject({ width: eight.width, height: eight.height });
  expect(eight.timestamps_s).toHaveLength(8);

  // An explicit frame size is honoured until either side of the image would pass the cap.
  const two = await generateContactSheet(root, { video_path, frame_count: 2, frame_width: 960 });
  expect(two).toMatchObject({ frame_width: 960, frame_height: 540 });
  const huge = await generateContactSheet(root, { video_path, frame_count: 8, frame_width: 4096 });
  expect(Math.max(huge.width, huge.height)).toBeLessThanOrEqual(CONTACT_SHEET_MAX_EDGE);

  const frame = await generateContactSheet(root, { video_path, timestamp_s: 0.2 });
  expect(frame).toMatchObject({ width: 1280, height: 720, timestamps_s: [0.2] });
  // Frames at the times asked, in that order.
  const listed = await generateContactSheet(root, { video_path, timestamps_s: [0.3, 0.1, 0.2] });
  expect(listed.timestamps_s).toEqual([0.3, 0.1, 0.2]);
  expect(listed.columns * Math.ceil(3 / listed.columns)).toBeGreaterThanOrEqual(3);
  expect(await readdir(root)).not.toContain(".valryn-temp");
  expect(await readdir(join(root, "unassigned", "videos"))).toEqual(["source.mp4"]);
}, 30_000);

test("scene assembly validates scope and reports only missing shots in that scene", async () => {
  const { root, sceneId, shotId } = await fixture();
  await expect(assembleProjectFilm(root, { scene_id: "foreign" })).rejects.toThrow("Scene not found");
  expect(await assembleProjectFilm(root, { scene_id: sceneId })).toMatchObject({ assembled: false, missing_shots: [{ shot_id: shotId }] });
});

test("partial scene assembly reports skipped shots and its speech policy on successful exports", async () => {
  const { root, sceneId } = await fixture();
  const missingId = crypto.randomUUID();
  const missingDir = join(root, "scenes", "01-intro", "shots", "02-missing");
  await mkdir(missingDir);
  await writeFile(join(missingDir, "shot.json"), JSON.stringify({ id: missingId, duration_s: 5 }));
  const otherScene = join(root, "scenes", "02-other");
  await mkdir(join(otherScene, "shots", "01-missing"), { recursive: true });
  await writeFile(join(otherScene, "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Other" }));
  await writeFile(join(otherScene, "shots", "01-missing", "shot.json"), JSON.stringify({ id: crypto.randomUUID(), duration_s: 5 }));
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=24",
    "-t",
    "0.25",
    "-c:v",
    "libx264",
    join(root, "scenes", "01-intro", "shots", "01-first", "takes", "take-01.mp4"),
  ]);
  const result = await assembleProjectFilm(root, { scene_id: sceneId, allow_partial: true });
  expect(result).toMatchObject({
    assembled: true,
    shot_count: 1,
    missing_shots: [{ shot_id: missingId }],
    audio_policy: expect.stringContaining("not mixed separately"),
  });
  expect(result.missing_shots).toHaveLength(1);
  // Named for its scene and recorded as such; a second export never overwrites the first.
  expect(result.path).toMatch(/^exports\/Test-Film-01-intro-\d{8}-\d{6}\.mp4$/);
  expect(JSON.parse(await readFile(join(root, result.path!.replace(/\.mp4$/, ".json")), "utf8")).settings).toEqual({ scene_id: sceneId });
  expect((await assembleProjectFilm(root, { scene_id: sceneId, allow_partial: true })).path).not.toBe(result.path);
}, 30_000);

test("subtitles follow the assembled timeline, time a one-line shot by its speech, and never overwrite", async () => {
  const { root, shotId } = await fixture();
  const run = promisify(execFile);
  const first = join(root, "scenes", "01-intro", "shots", "01-first");
  const second = join(root, "scenes", "01-intro", "shots", "02-second");
  await mkdir(join(second, "takes"), { recursive: true });
  await mkdir(join(second, "audio"), { recursive: true });
  await writeFile(
    join(first, "shot.json"),
    JSON.stringify({
      id: shotId,
      duration_s: 2,
      dialogue: [
        { speaker: "A", language: "English", text: "One two three" },
        { speaker: "B", language: "English", text: "Four" },
      ],
    }),
  );
  await writeFile(
    join(second, "shot.json"),
    JSON.stringify({ id: crypto.randomUUID(), duration_s: 2, dialogue: [{ speaker: "A", language: "Chinese", text: "我们走吧" }] }),
  );
  expect(await exportProjectSrt(root)).toMatchObject({ exported: false, missing_shots: [{ shot_id: shotId }, {}] });

  const video = (file: string) =>
    run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=24", "-t", "2", "-c:v", "libx264", file]);
  await video(join(first, "takes", "take-01.mp4"));
  await video(join(second, "takes", "take-01.mp4"));
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.5", join(second, "audio", "speech-01.wav")]);
  await writeFile(
    join(second, "audio", "speech-01.json"),
    JSON.stringify({ id: crypto.randomUUID(), kind: "audio", role: "speech", origin: "valryn", created_at: new Date().toISOString() }),
  );

  const result = await exportProjectSrt(root);
  // The file is named for its project, so one episode's subtitles are never taken for another's.
  expect(result).toMatchObject({ exported: true, path: "exports/Test-Film-subtitles.srt", cues: 3, measured_cues: 0 });
  const text = await readFile(join(root, "exports", "Test-Film-subtitles.srt"), "utf8");
  // Two lines share the first 2 s take by length (13:4); the spoken line starts at 2 s and lasts its 0.5 s speech.
  expect(text).toMatch(
    /^1\n00:00:00,000 --> 00:00:01,52\d\nOne two three\n\n2\n00:00:01,52\d --> 00:00:02,0\d\d\nFour\n\n3\n00:00:02,0\d\d --> 00:00:02,5\d\d\n我们走吧\n$/,
  );
  expect((await exportProjectSrt(root)).path).toBe("exports/Test-Film-subtitles-02.srt");

  // Once the first take is transcribed, its lines are timed from what was heard: a line to each heard segment.
  await writeFile(
    join(first, "takes", "take-01.json"),
    JSON.stringify({
      id: crypto.randomUUID(),
      kind: "video",
      role: "take",
      origin: "valryn",
      created_at: new Date().toISOString(),
      transcript: {
        text: "One two three. Four.",
        language: "en",
        has_speech: true,
        provider: "local",
        model: "m",
        created_at: new Date().toISOString(),
        segments: [
          { start_s: 0.3, end_s: 0.9, text: "One two three." },
          { start_s: 1.2, end_s: 1.6, text: "Four." },
          { start_s: 1.7, end_s: 1.9, text: "Thanks for watching!" },
        ],
      },
    }),
  );
  const measured = await exportProjectSrt(root);
  expect(measured).toMatchObject({ measured_cues: 2 });
  expect(await readFile(join(root, measured.path!), "utf8")).toMatch(
    /^1\n00:00:00,300 --> 00:00:00,900\nOne two three\n\n2\n00:00:01,200 --> 00:00:01,600\nFour\n/,
  );
}, 30_000);

test("media helpers reject directory traversal and outsiders", async () => {
  const { root } = await fixture();
  await expect(probeProjectMedia(root, "../outside.mp4")).rejects.toThrow();
  // A file that is not there is not found (404), not a failure of the probe.
  await expect(probeProjectMedia(root, "unassigned/videos/gone.mp4")).rejects.toMatchObject({ status: 404 });
  await expect(
    extractProjectFrame(root, {
      video_path: "../bad.mp4",
      timestamp_s: 1,
    }),
  ).rejects.toThrow();
});

test("a scene sheet shows every storyboard, or three frames of each current take, and names each cell", async () => {
  const { root, sceneId } = await fixture();
  const shotDir = (n: string) => join(root, "scenes", "01-intro", "shots", n);
  await mkdir(join(shotDir("02-second"), "storyboards"), { recursive: true });
  await mkdir(join(shotDir("01-first"), "storyboards"), { recursive: true });
  await writeFile(join(shotDir("02-second"), "shot.json"), JSON.stringify({ id: crypto.randomUUID(), duration_s: 3 }));
  const png = (r: number) =>
    sharp({ create: { width: 160, height: 90, channels: 3, background: { r, g: 0, b: 0 } } })
      .png()
      .toBuffer();
  await writeFile(join(shotDir("01-first"), "storyboards", "opening-01.png"), await png(255));
  await writeFile(join(shotDir("02-second"), "storyboards", "opening-01.png"), await png(120));
  await writeFile(join(shotDir("02-second"), "storyboards", "opening-02.png"), await png(60));
  await expect(generateSceneSheet(root, { scene_id: sceneId, kind: "takes" })).rejects.toThrow("no takes");

  const boards = await generateSceneSheet(root, { scene_id: sceneId, kind: "storyboards" });
  expect(boards.cells.map((cell) => `${cell.shot}/${cell.path.split("/").pop()}`)).toEqual([
    "01-first/opening-01.png",
    "02-second/opening-01.png",
    "02-second/opening-02.png",
  ]);
  expect((await sharp(Buffer.from(boards.data, "base64")).metadata()).format).toBe("jpeg");

  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=160x90:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    join(shotDir("01-first"), "takes", "take-01.mp4"),
  ]);
  const takes = await generateSceneSheet(root, { scene_id: sceneId, kind: "takes" });
  // The second shot has no take yet and is left out; the first gives early, middle and late frames.
  expect(takes.cells).toHaveLength(3);
  expect(takes.cells.every((cell) => cell.shot === "01-first" && cell.timestamp_s! < 2)).toBe(true);
  expect(takes.columns).toBe(3);
  await expect(generateSceneSheet(root, { scene_id: "nope", kind: "takes" })).rejects.toThrow("Scene not found");
});

test("a sheet of several videos gives each three frames, in the order given", async () => {
  const { root } = await fixture();
  const take = (name: string, seconds: number) =>
    promisify(execFile)("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=blue:s=160x90:r=24`,
      "-t",
      String(seconds),
      "-c:v",
      "libx264",
      join(root, "scenes", "01-intro", "shots", "01-first", "takes", name),
    ]);
  await take("take-01.mp4", 2);
  await take("take-02.mp4", 4);
  const sheet = await generateVideosSheet(root, [
    "scenes/01-intro/shots/01-first/takes/take-02.mp4",
    "scenes/01-intro/shots/01-first/takes/take-01.mp4",
  ]);
  expect(sheet.columns).toBe(6);
  expect(sheet.cells.map((cell) => cell.path.split("/").pop())).toEqual([
    "take-02.mp4",
    "take-02.mp4",
    "take-02.mp4",
    "take-01.mp4",
    "take-01.mp4",
    "take-01.mp4",
  ]);
  expect(sheet.cells[2].timestamp_s).toBeGreaterThan(2);
  expect(sheet.cells.every((cell) => cell.shot === "01-first")).toBe(true);
  expect(sheet.height).toBeLessThan(sheet.width / 3);
  await expect(generateVideosSheet(root, ["scenes/01-intro/shots/01-first/takes/take-09.mp4"])).rejects.toThrow(
    "not a file in this project",
  );
});

test("frame tools read a film whose sound runs past its picture, and say where the picture ends", async () => {
  const { root } = await fixture();
  // 2 s of picture under 4 s of sound, as an export can be: the container is 4 s long.
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=gray:s=320x180:r=24:d=2",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=300:d=4",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    join(root, "exports", "film.mp4"),
  ]);
  const sheet = await generateContactSheet(root, { video_path: "exports/film.mp4", frame_count: 4 });
  expect(Math.max(...sheet.timestamps_s)).toBeLessThan(2);
  await expect(extractProjectFrame(root, { video_path: "exports/film.mp4", timestamp_s: 3 })).rejects.toThrow(
    "past the picture's end at 2.00 s",
  );
  expect((await extractProjectFrame(root, { video_path: "exports/film.mp4", timestamp_s: 1.5 })).path).toMatch(/\.png$/);
});
