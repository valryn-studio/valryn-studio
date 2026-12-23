import { afterEach, expect, test } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { assembleEdit, needsEditAssembly } from "../src/server/project-fs/edit-assembly";
import { probeVideoAsync } from "../src/server/media/probe";

/*
  The edit list against real FFmpeg output: durations, what a frame inside a
  dissolve looks like, and how loud the mix is. Every input is a disposable
  file in a temporary project folder.
*/
const run = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const ids = { a: crypto.randomUUID(), b: crypto.randomUUID() };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "valryn-edit-"));
  roots.push(root);
  const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
  for (const folder of ["01-a", "02-b"]) {
    await mkdir(join(shot(folder), "takes"), { recursive: true });
    await mkdir(join(shot(folder), "audio"), { recursive: true });
  }
  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  await mkdir(join(root, "unassigned", "audio"), { recursive: true });
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Edit Film",
      aspect_ratio: "16:9",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(
    join(shot("01-a"), "shot.json"),
    JSON.stringify({ id: ids.a, duration_s: 2, dialogue: [{ speaker: "Mother", language: "Chinese", text: "回家吃饭" }] }),
  );
  await writeFile(join(shot("02-b"), "shot.json"), JSON.stringify({ id: ids.b, duration_s: 2 }));
  // Silent coloured takes, so any sound or colour in the output came from the edit.
  const take = (colour: string, file: string) =>
    run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${colour}:s=320x180:r=24`,
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      file,
    ]);
  await take("red", join(shot("01-a"), "takes", "take-01.mp4"));
  await take("blue", join(shot("02-b"), "takes", "take-01.mp4"));
  await sharp({ create: { width: 320, height: 180, channels: 3, background: { r: 0, g: 255, b: 0 } } })
    .png()
    .toFile(join(root, "unassigned", "images", "photo.png"));
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", join(shot("01-a"), "audio", "speech-01.wav")]);
  await writeFile(
    join(shot("01-a"), "audio", "speech-01.json"),
    JSON.stringify({ id: crypto.randomUUID(), kind: "audio", role: "speech", origin: "valryn", created_at: new Date().toISOString() }),
  );
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=220",
    "-t",
    "10",
    join(root, "unassigned", "audio", "score.wav"),
  ]);
  return root;
}

async function pixel(file: string, at: number, x = 0.5, y = 0.5) {
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"],
    { encoding: "buffer", maxBuffer: 50 * 1024 * 1024 },
  );
  const image = sharp(stdout as unknown as Buffer);
  const { width, height } = await image.metadata();
  const { data } = await image
    .extract({ left: Math.floor(width! * x), top: Math.floor(height! * y), width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return [...data.subarray(0, 3)];
}

async function meanVolume(file: string, start: number, duration: number) {
  const { stderr } = await run("ffmpeg", [
    "-v",
    "info",
    "-ss",
    String(start),
    "-t",
    String(duration),
    "-i",
    file,
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  return Number(/mean_volume: (-?[\d.]+|-inf) dB/.exec(stderr)?.[1] ?? -Infinity);
}
/** Encoded silence measures around -91 dB, not -inf. */
const SILENT = -80;

test("plain assembly options stay on the whole-take path", () => {
  expect(needsEditAssembly({ allow_partial: true, scene_id: "x" })).toBe(false);
  expect(needsEditAssembly({ speech: true })).toBe(true);
});

test("an edit list trims takes, adds a title and a still, and dissolves between them", async () => {
  const root = await fixture();
  const result = await assembleEdit(root, {
    edit: [
      { title: "第一集 · 回家", subtitle: "1983 · 上海", duration_s: 1 },
      { shot: ids.a, in_s: 0.5, out_s: 1.5 },
      { take: "scenes/01-intro/shots/02-b/takes/take-01.mp4", dissolve_s: 0.5 },
      { image: "unassigned/images/photo.png", duration_s: 1, dissolve_s: 0.5 },
    ],
  });
  // 1 + 1 + 2 + 1, less two half-second overlaps.
  expect(result).toMatchObject({ assembled: true, items: 4 });
  // Named for the project and the moment it was made.
  expect(result.path).toMatch(/^exports\/Edit-Film-\d{8}-\d{6}\.mp4$/);
  const file = join(root, result.path!);
  expect((await probeVideoAsync(file)).duration_s).toBeCloseTo(4, 1);
  const [r, g, b] = await pixel(file, 0.5);
  expect(r + g + b).toBeLessThan(120); // Title card: black around the centred text.
  expect((await pixel(file, 1.3))[0]).toBeGreaterThan(200); // The trimmed red take.
  const mid = await pixel(file, 1.75); // Halfway through the red-to-blue dissolve.
  expect(mid[0]).toBeGreaterThan(60);
  expect(mid[2]).toBeGreaterThan(60);
  expect((await pixel(file, 3.8))[1]).toBeGreaterThan(200); // The photograph.
  const sidecar = JSON.parse(await readFile(join(root, result.path!.replace(/\.mp4$/, ".json")), "utf8"));
  expect(sidecar).toMatchObject({ role: "export", settings: { speech: false, subtitles: false } });
  expect(sidecar.settings.edit).toHaveLength(4);
}, 60_000);

test("speech and a music bed are mixed in, and subtitles are burned into the picture", async () => {
  const root = await fixture();
  const plain = await assembleEdit(root, { edit: [{ shot: ids.a }, { shot: ids.b }] });
  expect(await meanVolume(join(root, plain.path!), 0, 1)).toBeLessThan(SILENT);

  const mixed = await assembleEdit(root, {
    speech: true,
    subtitles: true,
    music: { path: "unassigned/audio/score.wav", gain_db: -12, start_s: 2 },
  });
  expect(mixed).toMatchObject({ assembled: true, subtitle_cues: 1 });
  expect(mixed.path).not.toBe(plain.path);
  const file = join(root, mixed.path!);
  expect((await probeVideoAsync(file)).duration_s).toBeCloseTo(4, 1);
  expect(await meanVolume(file, 0.1, 0.8)).toBeGreaterThan(-40); // Speech under the first take.
  expect(await meanVolume(file, 2.2, 1.5)).toBeGreaterThan(-40); // The bed, entering at 2 s.
  expect(await meanVolume(file, 1.3, 0.5)).toBeLessThan(SILENT); // Neither: the speech ended and the bed has not begun.
  // The line is drawn near the bottom while it is spoken, and not once it ends.
  const bottom = async (path: string, at: number) => {
    const { stdout } = await run(
      "ffmpeg",
      ["-v", "error", "-ss", String(at), "-i", path, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"],
      { encoding: "buffer", maxBuffer: 50 * 1024 * 1024 },
    );
    const image = sharp(stdout as unknown as Buffer);
    const { width, height } = await image.metadata();
    const top = Math.floor(height! * 0.7);
    const { data } = await image
      .extract({ left: 0, top, width: width!, height: height! - top })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let white = 0;
    for (let i = 0; i < data.length; i += 3) if (data[i] > 200 && data[i + 1] > 200 && data[i + 2] > 200) white++;
    return white;
  };
  expect(await bottom(file, 0.5)).toBeGreaterThan(200);
  expect(await bottom(join(root, plain.path!), 0.5)).toBe(0);
  expect(await bottom(file, 1.5)).toBe(0);
}, 90_000);

test("a ducked bed is quieter under the film's sound than an unducked one", async () => {
  const root = await fixture();
  const music = { path: "unassigned/audio/score.wav", gain_db: -6 };
  const open = await assembleEdit(root, { speech: true, music });
  const ducked = await assembleEdit(root, { speech: true, music: { ...music, duck: true } });
  // Under the speech, the ducked mix carries less of the bed.
  expect(await meanVolume(join(root, ducked.path!), 0.3, 0.5)).toBeLessThan(await meanVolume(join(root, open.path!), 0.3, 0.5));
}, 90_000);

test("title text is drawn literally", async () => {
  const root = await fixture();
  // With drawtext expansion on, %{n} draws each frame's number, and a stray % blanks the whole card.
  const card = await assembleEdit(root, { edit: [{ title: "%{n} 100%", duration_s: 1 }] });
  const still = async (at: number) =>
    (
      await run(
        "ffmpeg",
        ["-v", "error", "-ss", String(at), "-i", join(root, card.path!), "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"],
        { encoding: "buffer", maxBuffer: 50 * 1024 * 1024 },
      )
    ).stdout as unknown as Buffer;
  const [first, last] = [
    await sharp(await still(0.1))
      .raw()
      .toBuffer(),
    await sharp(await still(0.8))
      .raw()
      .toBuffer(),
  ];
  // Compression noise moves a value a little; a changed digit moves many values a lot.
  let changed = 0;
  for (let i = 0; i < first.length; i++) if (Math.abs(first[i] - last[i]) > 64) changed++;
  expect(changed).toBeLessThan(50);
  expect(first.filter((value) => value > 200).length).toBeGreaterThan(500);
}, 60_000);

test("the edit list refuses what it cannot cut and writes nothing", async () => {
  const root = await fixture();
  await expect(assembleEdit(root, { edit: [{ shot: ids.a, dissolve_s: 0.5 }] })).rejects.toThrow("nothing to dissolve from");
  await expect(assembleEdit(root, { edit: [{ shot: ids.a, in_s: 1, out_s: 3 }] })).rejects.toThrow("within the take");
  await expect(assembleEdit(root, { edit: [{ take: "takes/missing.mp4" }] })).rejects.toThrow("is not a take in this project");
  await expect(assembleEdit(root, { edit: [{ shot: ids.a }, { shot: ids.b, dissolve_s: 2 }] })).rejects.toThrow("shorter than");
  await expect(assembleEdit(root, { edit: [{ image: "../outside.png", duration_s: 1 }] })).rejects.toThrow();
  await expect(readFile(join(root, "exports", "assembly.mp4"))).rejects.toThrow();
}, 60_000);
