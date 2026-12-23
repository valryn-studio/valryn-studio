import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

/*
  An export after a small change encodes only the items that changed: each
  item's picture and sound is kept in the piece cache by what made it, and a
  changed take is a new piece. Every FFmpeg command is recorded, so the item
  encodes of each export can be counted.
*/
const commands: string[][] = [];
let nvencBusy = false;
let nvencStand = false;
let nvencRunning = 0;
let nvencMost = 0;
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const custom = (actual.execFile as unknown as Record<symbol, (...args: unknown[]) => unknown>)[promisify.custom];
  const execFile = Object.assign((...args: Parameters<typeof actual.execFile>) => actual.execFile(...args), {
    [promisify.custom]: (file: string, args: string[], ...rest: unknown[]) => {
      commands.push([file, ...args]);
      // A GPU whose memory is full: NVENC cannot open a session, as FFmpeg reports it.
      if (nvencBusy && args.includes("h264_nvenc")) {
        return Promise.reject(
          Object.assign(new Error("Command failed"), { stderr: "[h264_nvenc @ 000001] OpenEncodeSessionEx failed: out of memory (10)" }),
        );
      }
      if (!nvencStand || !args.includes("h264_nvenc")) return custom(file, args, ...rest);
      // NVENC stood in for by libx264, so any machine can count the NVENC encodes that run at once.
      const at = args.indexOf("h264_nvenc") - 1;
      const cpu = [...args.slice(0, at), "-c:v", "libx264", "-preset", "ultrafast", ...args.slice(at + 12)];
      nvencRunning++;
      nvencMost = Math.max(nvencMost, nvencRunning);
      return (custom(file, cpu, ...rest) as Promise<unknown>).finally(() => {
        nvencRunning--;
      });
    },
  });
  return { ...actual, execFile };
});
const { assembleEdit } = await import("../src/server/project-fs/edit-assembly");
const run = promisify((await import("node:child_process")).execFile);

let root: string;
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The item encodes since `from`: each writes one item's picture and sound. */
const itemEncodes = (from: number) =>
  commands
    .slice(from)
    .filter(
      (command) =>
        command.join(" ").includes("-map [v]") &&
        command.join(" ").includes("-map [a]") &&
        !command.some((arg) => /-(body|dissolve)\./.test(arg)),
    ).length;

async function centre(file: string, at: number) {
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"],
    { encoding: "buffer", maxBuffer: 50 * 1024 * 1024 },
  );
  const image = sharp(stdout as unknown as Buffer);
  const { width, height } = await image.metadata();
  const { data } = await image
    .extract({ left: Math.floor(width! / 2), top: Math.floor(height! / 2), width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return [...data.subarray(0, 3)];
}

test("an export after a change encodes only the changed item, and shows the change", async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-pieces-"));
  const ids = { a: crypto.randomUUID(), b: crypto.randomUUID() };
  const shot = (folder: string) => join(root, "scenes", "01-intro", "shots", folder);
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Pieces",
      aspect_ratio: "16:9",
      video_quality: "480p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(root, "scenes", "01-intro"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  const take = (folder: string, colour: string) =>
    run("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${colour}:s=160x90:r=24`,
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      join(shot(folder), "takes", "take-01.mp4"),
    ]);
  for (const [folder, id, colour] of [
    ["01-a", ids.a, "red"],
    ["02-b", ids.b, "blue"],
  ] as const) {
    await mkdir(join(shot(folder), "takes"), { recursive: true });
    await writeFile(join(shot(folder), "shot.json"), JSON.stringify({ id, duration_s: 2 }));
    await take(folder, colour);
  }
  const edit = [{ shot: ids.a }, { shot: ids.b }, { title: "The End", duration_s: 1 }];

  let from = commands.length;
  await assembleEdit(root, { edit });
  expect(itemEncodes(from)).toBe(3);

  from = commands.length;
  await assembleEdit(root, { edit });
  expect(itemEncodes(from)).toBe(0);

  // The second take is rendered again, green: only its item is encoded, and the export shows it.
  await take("02-b", "green");
  from = commands.length;
  const changed = await assembleEdit(root, { edit });
  expect(itemEncodes(from)).toBe(1);
  const [red, green, blue] = await centre(join(root, changed.path!), 3);
  expect(green).toBeGreaterThan(100);
  expect(red + blue).toBeLessThan(60);
}, 120_000);

test("an export with layer clips and burned subtitles encodes the whole film once for both, and shows both", async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-one-pass-"));
  const id = crypto.randomUUID();
  const shot = join(root, "scenes", "01-intro", "shots", "01-a");
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "One Pass",
      aspect_ratio: "16:9",
      video_quality: "480p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(shot, "takes"), { recursive: true });
  await mkdir(join(root, "cut", "overlays"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id, duration_s: 2 }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=320x180:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shot, "takes", "take-01.mp4"),
  ]);
  // A red square in the top-left quarter, and a white subtitle at the bottom.
  await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } })
    .png()
    .toFile(join(root, "cut", "overlays", "badge.png"));
  const from = commands.length;
  const result = await assembleEdit(root, {
    edit: [{ shot: id }],
    layers: [{ path: "cut/overlays/badge.png", kind: "image", has_alpha: true, start_s: 0, play_s: 2, x: 0.25, y: 0.25, scale: 0.3 }],
    subtitle_file: { path: "cut/subtitles.srt", cues: [{ start: 0, end: 2, text: "HELLO HELLO HELLO" }] },
  });
  const ran = commands.slice(from).map((command) => command.join(" "));
  // The layer pass burns the subtitles; the finished file copies its picture.
  expect(ran.filter((command) => command.includes("-map") && command.endsWith("layered.mp4"))).toHaveLength(1);
  const finished = ran.find((command) => command.includes("finished-1.mp4"));
  expect(finished ?? "").not.toContain("libx264");
  const sidecar = JSON.parse(
    await (await import("node:fs/promises")).readFile(join(root, result.path!.replace(/\.mp4$/, ".json")), "utf8"),
  );
  // The sidecar names the encoder that made the picture.
  expect(sidecar.settings).toMatchObject({ subtitles_burned: true, encoder: process.env.VALRYN_EXPORT_ENCODER });
  const film = join(root, result.path!);
  // The badge is there, and the subtitle (white text near the bottom centre) too.
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", "-ss", "1", "-i", film, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"],
    { encoding: "buffer", maxBuffer: 50 * 1024 * 1024 },
  );
  const image = sharp(stdout as unknown as Buffer);
  const { width, height } = await image.metadata();
  const { data } = await image.raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => {
    const i = (Math.floor(y) * width! + Math.floor(x)) * 3;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const [r, g] = at(width! * 0.25, height! * 0.25);
  expect(r).toBeGreaterThan(150);
  expect(g).toBeLessThan(80);
  let brightest = 0;
  for (let y = Math.floor(height! * 0.75); y < height!; y++)
    for (let x = 0; x < width!; x++) brightest = Math.max(brightest, Math.min(...at(x, y)));
  expect(brightest).toBeGreaterThan(200);
}, 120_000);

test("an export whose NVENC encode fails is made again with libx264, and says so", async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-nvenc-fallback-"));
  const id = crypto.randomUUID();
  const shot = join(root, "scenes", "01-intro", "shots", "01-a");
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Fallback",
      aspect_ratio: "16:9",
      video_quality: "480p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  await mkdir(join(shot, "takes"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id, duration_s: 2 }));
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x180:r=24",
    "-t",
    "2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(shot, "takes", "take-01.mp4"),
  ]);
  const before = process.env.VALRYN_EXPORT_ENCODER;
  process.env.VALRYN_EXPORT_ENCODER = "h264_nvenc";
  nvencBusy = true;
  try {
    const from = commands.length;
    const result = await assembleEdit(root, { edit: [{ shot: id }, { title: "Fin", duration_s: 1 }] });
    expect(commands.slice(from).some((command) => command.includes("h264_nvenc"))).toBe(true);
    const sidecar = JSON.parse(
      await (await import("node:fs/promises")).readFile(join(root, result.path!.replace(/\.mp4$/, ".json")), "utf8"),
    );
    expect(sidecar.settings.encoder).toBe("libx264");
    expect(sidecar.duration_s).toBeCloseTo(3, 1);
  } finally {
    nvencBusy = false;
    process.env.VALRYN_EXPORT_ENCODER = before;
  }
}, 120_000);

test("an export runs no more NVENC encodes at once than NVENC_AT_ONCE, however many items it has", async () => {
  const { NVENC_AT_ONCE, ENCODER_ARGS } = await import("../src/server/media/encoder");
  // The stand-in swaps exactly NVENC's arguments for libx264's.
  expect(ENCODER_ARGS.h264_nvenc).toHaveLength(12);
  root = await mkdtemp(join(tmpdir(), "valryn-nvenc-cap-"));
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: crypto.randomUUID(),
      name: "Cap",
      aspect_ratio: "16:9",
      video_quality: "480p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  const before = process.env.VALRYN_EXPORT_ENCODER;
  process.env.VALRYN_EXPORT_ENCODER = "h264_nvenc";
  nvencStand = true;
  nvencMost = 0;
  try {
    // Eight titles with different text: eight item encodes, none read from the piece cache.
    const result = await assembleEdit(root, {
      edit: Array.from({ length: 8 }, (_, index) => ({ title: `Card ${index} ${crypto.randomUUID().slice(0, 6)}`, duration_s: 1 })),
    });
    expect(result.path).toBeTruthy();
    expect(nvencMost).toBeGreaterThan(0);
    expect(nvencMost).toBeLessThanOrEqual(NVENC_AT_ONCE);
  } finally {
    nvencStand = false;
    process.env.VALRYN_EXPORT_ENCODER = before;
  }
}, 120_000);
