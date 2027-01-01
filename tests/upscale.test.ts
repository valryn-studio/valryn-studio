import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createWriteStream, readFileSync, statSync } from "node:fs";
import yauzl from "yauzl";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { getSchemaSql } from "../src/server/db/migrate";

/*
  Upscaling with Topaz Proteus or RTX Video Super Resolution, with the
  SeedVR2 7B detail pass first when asked: the RTX VSR and SeedVR2 graphs
  against their official templates, the segment plan, resume after a failure,
  the take's sound copied back untouched, the film's stages (picture,
  upscale, then layers and subtitles at the delivered size), that a job runs
  only the upscaler it was queued with, and that nothing is laid on the
  upscaler's picture. ComfyUI is stubbed by a lanczos scale of the segment it
  is sent to the size the graph asks; FFmpeg is real.
*/
let db: Database.Database;
vi.mock("../src/server/db/connection", () => ({ getDb: () => db }));
/*
  Topaz is stubbed: its ffmpeg is the system ffmpeg, and Proteus a lanczos
  scale to the size it is asked for. `topaz.path` null is a computer without
  the Topaz Video app. Every Proteus call's arguments are recorded, and the
  call numbered `failOn` fails, as a crash mid-upscale would.
*/
const topaz = vi.hoisted(() => ({
  path: "ffmpeg" as string | null,
  neuroserver: "ffmpeg" as string | null,
  calls: [] as string[][],
  starlightCalls: [] as Array<{ width: number; height: number; fps: number }>,
  failOn: -1,
}));
vi.mock("../src/server/media/topaz", async (actual) => ({
  ...(await actual<typeof import("../src/server/media/topaz")>()),
  topazFfmpeg: () => topaz.path,
  topazNeuroserver: () => topaz.neuroserver,
  proteusArgs: (input: string, output: string, size: { width: number; height: number }) => {
    const failing = topaz.calls.length === topaz.failOn;
    const args = [
      "-v",
      "error",
      "-y",
      "-i",
      failing ? `${input}.missing` : input,
      "-an",
      "-vf",
      `scale=${size.width}:${size.height}:flags=lanczos`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      output,
    ];
    topaz.calls.push(args);
    return args;
  },
  starlightArgs: (input: string, output: string, size: { width: number; height: number }, fps: number) => {
    topaz.starlightCalls.push({ width: size.width, height: size.height, fps });
    return [
      "-v",
      "error",
      "-y",
      "-i",
      input,
      "-an",
      "-vf",
      `scale=${size.width}:${size.height}:flags=lanczos`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      output,
    ];
  },
}));
const { registerProjectRoot } = await import("../src/server/project-fs/registry");
const { addSourceSound, LEAD_IN_FRAMES, leadInFrames, needsUpscale, planSegments, SEGMENT_MAX_BYTES, segmentMaxFrames, videoUpscale } =
  await import("../src/server/queue/media/upscale");
const { buildRtxVsrGraph, rtxVsrSize } = await import("../src/server/comfy/graphs/rtx_vsr");
const { buildSeedVR2Graph, detailPadding } = await import("../src/server/comfy/graphs/seedvr2");
const { FOLDER_MEDIA_PREFIX } = await import("../src/server/media/paths");
const { currentTake, scanProject } = await import("../src/server/project-fs/scan");

const run = promisify(execFile);
let root: string;
let projectId: string;
const shotId = crypto.randomUUID();
const TAKE = "scenes/01-intro/shots/01-a/takes/take-01.mp4";

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(getSchemaSql());
  root = await mkdtemp(join(tmpdir(), "valryn-upscale-"));
  projectId = crypto.randomUUID();
  await writeFile(
    join(root, "valryn.json"),
    JSON.stringify({
      format: 1,
      id: projectId,
      name: "Upscale Film",
      aspect_ratio: "9:16",
      video_quality: "768p",
      image_quality: "1080p",
      style_preset: "cinematic",
    }),
  );
  const shot = join(root, "scenes", "01-intro", "shots", "01-a");
  await mkdir(join(shot, "takes"), { recursive: true });
  await writeFile(join(root, "scenes", "01-intro", "scene.json"), JSON.stringify({ id: crypto.randomUUID(), name: "Intro" }));
  await writeFile(join(shot, "shot.json"), JSON.stringify({ id: shotId, duration_s: 12 }));
  // 12 s of 96x168 picture with a frame counter, and a tone.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=96x168:r=24:d=12",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=330:sample_rate=32000:d=12",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    join(shot, "takes", "take-01.mp4"),
  ]);
  await registerProjectRoot(root, db, { installRoot: join(tmpdir(), "not-the-install") });
  topaz.path = "ffmpeg";
  topaz.neuroserver = "ffmpeg";
  topaz.calls = [];
  topaz.starlightCalls = [];
  topaz.failOn = -1;
});

afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

test("only a source smaller than the frame on either side is sent to an upscaler", () => {
  expect(needsUpscale({ width: 768, height: 1344 }, { width: 2160, height: 3840 })).toBe(true);
  expect(needsUpscale({ width: 1920, height: 1080 }, { width: 1920, height: 1088 })).toBe(true);
  expect(needsUpscale({ width: 3840, height: 2160 }, { width: 1920, height: 1080 })).toBe(false);
  expect(needsUpscale({ width: 1920, height: 1080 }, { width: 1920, height: 1080 })).toBe(false);
});

test("a job names its upscaler: one without a known upscaler is refused, never rendered with a default", async () => {
  for (const upscaler of [undefined, "starlight"]) {
    await expect(videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p", upscaler }) as never)).rejects.toThrow(
      /Unknown upscaler/,
    );
  }
  expect(topaz.calls).toEqual([]);
});

test("the RTX VSR graph is the official template's nodes, at ULTRA, to the size asked, with no sound", () => {
  const template = JSON.parse(readFileSync(join(process.cwd(), "workflow", "RTX Video Super Resolution Upscale Video.json"), "utf8"));
  const graph = buildRtxVsrGraph({ video: "clip.mp4", width: 2200, height: 3840, prefix: "valryn/u" });
  expect(new Set(Object.values(graph).map((node: any) => node.class_type))).toEqual(
    new Set(template.nodes.map((node: { type: string }) => node.type)),
  );
  const [, , quality, strength, encoding] = template.nodes.find(
    (node: { type: string }) => node.type === "RTXVideoSuperResolution",
  ).widgets_values;
  expect(graph["1"].inputs).toMatchObject({
    images: ["7", 0],
    resize_type: "target dimensions",
    "resize_type.width": 2200,
    "resize_type.height": 3840,
    quality,
    strength,
    image_encoding: encoding,
  });
  // The source's own frame rate; no sound goes into the graph.
  expect(graph["8"].inputs).toEqual({ images: ["1", 0], fps: ["7", 2] });
});

test("RTX VSR renders a frame that covers the target, at most 4x, and nothing for a source already as large", () => {
  // 768p portrait to 2160p: the long side fits, the short side rounds up to the 8-pixel grid.
  expect(rtxVsrSize({ width: 768, height: 1344 }, { width: 2160, height: 3840 })).toEqual({ width: 2200, height: 3840 });
  expect(rtxVsrSize({ width: 1920, height: 1088 }, { width: 3840, height: 2160 })).toEqual({ width: 3840, height: 2176 });
  expect(rtxVsrSize({ width: 96, height: 168 }, { width: 1080, height: 1920 })).toEqual({ width: 384, height: 672 });
  expect(rtxVsrSize({ width: 3840, height: 2160 }, { width: 1920, height: 1080 })).toBeNull();
});

test("the detail graph is the official SeedVR2 template flattened with the 7B weights, at the size asked, chunked, LAB-corrected", () => {
  const template = JSON.parse(readFileSync(join(process.cwd(), "workflow", "SeedVR2 3B Int8 Upscale Video.json"), "utf8"));
  const inner = template.definitions.subgraphs[0].nodes as Array<{ id: number; type: string; widgets_values: unknown[] }>;
  const widgets = (id: number) => inner.find((node) => node.id === id)!.widgets_values;
  const graph = buildSeedVR2Graph({ video: "clip.mp4", width: 1344, height: 768, prefix: "valryn/test" });
  expect(new Set(Object.values(graph).map((node: any) => node.class_type))).toEqual(
    new Set([
      ...inner.map((node) => node.type).filter((type) => !["ComfySwitchNode", "PrimitiveBoolean", "Video Slice"].includes(type)),
      "LoadVideo",
      "SaveVideo",
    ]),
  );
  expect(graph["52"].inputs.unet_name).toBe("seedvr2_7b_int8_convrot.safetensors");
  expect(graph["51"].inputs.vae_name).toBe(widgets(51)[0]);
  const [seed, , steps, cfg, sampler, scheduler, denoise] = widgets(54);
  expect(graph["54"].inputs).toMatchObject({ seed, steps, cfg, sampler_name: sampler, scheduler, denoise });
  for (const id of ["48", "55"])
    expect(graph[id].inputs).toMatchObject({ tile_size: 1024, overlap: 128, temporal_size: 64, temporal_overlap: 8 });
  expect(graph["59"].inputs.color_correction_method).toBe("lab");
  // At the size asked: the source's own, so it only adds detail.
  expect(graph["57"].inputs).toMatchObject({
    resize_type: "scale dimensions",
    "resize_type.width": 1344,
    "resize_type.height": 768,
    scale_method: widgets(57)[2],
  });
  expect(graph["99"].inputs).toMatchObject({
    latent: ["48", 0],
    temporal_overlap: 2,
    chunking_mode: "manual",
    "chunking_mode.frames_per_chunk": 21,
  });
  expect(graph["54"].inputs.latent_image).toEqual(["99", 0]);
  expect(graph["55"].inputs.samples).toEqual(["100", 0]);
  expect(graph["75"].inputs).toEqual({ images: ["59", 0], fps: ["74", 2] });
});

test("a detail clip is padded with mirrored warm-up and tail frames to 4n+1", () => {
  expect(detailPadding(480)).toEqual({ head: 4, tail: 21 });
  for (const frames of [1, 2, 5, 24, 96, 108, 4613]) {
    const { head, tail } = detailPadding(frames);
    expect((head + frames + tail) % 4).toBe(1);
    expect(tail).toBeGreaterThanOrEqual(21);
    expect(head).toBeLessThanOrEqual(Math.min(4, frames - 1));
  }
});

test("segments cover every frame once, meet at cuts within reach, and keep title cards to themselves", () => {
  const check = (frames: number, cuts: number[], plain: Array<{ from: number; to: number }> = []) => {
    const segments = planSegments(frames, cuts, plain, 240);
    let at = 0;
    for (const segment of segments) {
      expect(segment.from).toBe(at);
      expect(segment.to).toBeGreaterThan(segment.from);
      expect(segment.to - segment.from).toBeLessThanOrEqual(240);
      at = segment.to;
    }
    expect(at).toBe(frames);
    return segments;
  };
  expect(check(100, [])).toEqual([{ from: 0, to: 100, plain: false }]);
  expect(check(1000, []).map((segment) => segment.to)).toEqual([240, 480, 720, 960, 1000]);
  // Shots of 100 frames: segments end on the farthest cut within 240.
  expect(check(1000, [100, 200, 300, 400, 500, 600, 700, 800, 900]).map((segment) => segment.to)).toEqual([200, 400, 600, 800, 1000]);
  const titled = check(600, [48, 300], [{ from: 0, to: 48 }]);
  expect(titled[0]).toEqual({ from: 0, to: 48, plain: true });
  expect(titled.slice(1).every((segment) => !segment.plain)).toBe(true);
  check(4613, [17, 233, 900, 901, 2000, 4600], [{ from: 2000, to: 2100 }]);
});

test("a segment and its lead-in fit in RAM at any output size, so any length of video does", () => {
  // A segment as float32 RGB frames at the output size: 12 bytes a pixel.
  const bytes = (frame: { width: number; height: number }) => (segmentMaxFrames(frame) + LEAD_IN_FRAMES) * frame.width * frame.height * 12;
  expect(segmentMaxFrames({ width: 3840, height: 2160 })).toBe(96);
  expect(segmentMaxFrames({ width: 1080, height: 1920 })).toBe(96);
  expect(segmentMaxFrames({ width: 7680, height: 4320 })).toBe(15);
  for (const frame of [
    { width: 3840, height: 2160 },
    { width: 2160, height: 3840 },
    { width: 2560, height: 1440 },
    { width: 7680, height: 4320 },
  ]) {
    expect(bytes(frame)).toBeLessThanOrEqual(SEGMENT_MAX_BYTES);
    expect(SEGMENT_MAX_BYTES).toBeLessThanOrEqual(12e9);
  }
  // A 5-minute film at 4K: every segment within the limit, whatever the length.
  const max = segmentMaxFrames({ width: 3840, height: 2160 });
  const segments = planSegments(5 * 60 * 24, [], [], max, Math.floor(max / 4));
  expect(Math.max(...segments.map((segment) => segment.to - segment.from))).toBeLessThanOrEqual(96);
  expect(segments.at(-1)!.to).toBe(7200);
  // A short last stretch never stretches a segment past the limit: 119 frames is two, not one of 119.
  for (const frames of [97, 100, 119, 215]) {
    const parts = planSegments(frames, [], [], max, Math.min(24, Math.floor(max / 4)));
    expect(Math.max(...parts.map((segment) => segment.to - segment.from))).toBeLessThanOrEqual(max);
    expect(parts.at(-1)!.to).toBe(frames);
  }
  expect(planSegments(119, [], [], max, 24).map((segment) => [segment.from, segment.to])).toEqual([
    [0, 60],
    [60, 119],
  ]);
});

test("a segment is sent with the frames before it when it meets the one before mid-shot, never across a cut or a title card", () => {
  const segments = planSegments(300, [150], [{ from: 0, to: 24 }], 96, 24);
  expect(segments.map((segment) => [segment.from, segment.to])).toEqual([
    [0, 24],
    [24, 120],
    [120, 150],
    [150, 246],
    [246, 300],
  ]);
  expect(segments.map((_, index) => leadInFrames(segments, index, [150]))).toEqual([0, 0, 12, 0, 12]);
});

/**
 * Job hooks for an upscale, Proteus unless `params` names another. ComfyUI is
 * stubbed: the segment it is sent, scaled to the size the graph asks, and the
 * class types of every graph it is sent are recorded in `graphs`.
 */
function hooks(params: Record<string, unknown>, graphs: string[][] = []) {
  return {
    db,
    root,
    signal: new AbortController().signal,
    job: { id: crypto.randomUUID(), project_id: projectId } as any,
    params: {
      routing: { schema_version: 2, provider: "local", connection_id: "local", model_id: "topaz-proteus" },
      upscaler: "topaz-proteus",
      ...params,
    } as any,
    progress: () => {},
    assertLive: () => {},
    falKey: () => "",
    recordRequest: () => {},
    download: async () => {},
    setFalCost: () => {},
    comfy: async (graph: Record<string, any>, into: string) => {
      graphs.push(Object.values(graph).map((node: any) => node.class_type));
      const node = (type: string) => Object.values(graph).find((entry: any) => entry.class_type === type) as any;
      const file = String(node("LoadVideo").inputs.file).slice(`${FOLDER_MEDIA_PREFIX}${projectId}/`.length);
      const sized = node("RTXVideoSuperResolution") ?? node("ResizeImageMaskNode");
      const output = join(into, "000000.mp4");
      await run("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-i",
        join(root, ...file.split("/")),
        "-vf",
        `scale=${sized.inputs["resize_type.width"]}:${sized.inputs["resize_type.height"]}:flags=lanczos`,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        output,
      ]);
      return [output];
    },
  };
}

const kinds = (graphs: string[][]) =>
  graphs.map((types) => (types.includes("SeedVR2Conditioning") ? "detail" : types.includes("RTXVideoSuperResolution") ? "rtx" : "?"));

/** The segment each Proteus call was sent, by its resume-folder name. */
const sentSegments = () =>
  topaz.calls.map(
    (args) =>
      args[args.indexOf("-i") + 1]
        .match(/seg-\d+-(\d+)-(\d+)/)
        ?.slice(1)
        .join("-") ?? "?",
  );

async function frameCount(file: string) {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-count_frames",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=nb_read_frames,width,height",
    "-of",
    "csv=p=0",
    file,
  ]);
  return stdout.trim();
}

const audioHash = async (file: string) =>
  (await run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a", "-c", "copy", "-f", "md5", "-"])).stdout.trim();

test("a take is upscaled through Proteus in segments to the exact frame, resumes after a failure, and keeps its own sound", async () => {
  topaz.failOn = 1;
  await expect(videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p" }) as never)).rejects.toThrow();
  topaz.failOn = -1;
  // Queued again, the finished first segment is not sent again.
  const done = await videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p" }) as never);
  // 288 frames at 1080x1920 are three segments of 96, each asked for the delivered frame.
  expect(sentSegments()).toEqual(["0-96", "96-192", "96-192", "192-288"]);
  for (const args of topaz.calls) expect(args).toContain("scale=1080:1890:flags=lanczos");
  expect(done.output_path).toBe("scenes/01-intro/shots/01-a/takes/take-02.mp4");
  expect(await frameCount(join(root, done.output_path))).toBe("1080,1890,288");
  expect(await audioHash(join(root, done.output_path))).toBe(await audioHash(join(root, TAKE)));
  const sidecar = JSON.parse(await readFile(join(root, "scenes/01-intro/shots/01-a/takes/take-02.json"), "utf8"));
  expect(sidecar).toMatchObject({
    prompt_mode: "upscale",
    parent: TAKE,
    model: "topaz-proteus",
    prompt: expect.stringMatching(/with Topaz Proteus$/),
    settings: { target: "1080p", upscaler: "topaz-proteus", detail: false, width: 1080, height: 1890, fit: "source" },
  });
  // Never the current take by itself.
  expect(currentTake((await scanProject(root)).scenes[0].shots[0])?.path).toBe(TAKE);
  // Landed with its sidecar, so its segments are no longer kept.
  expect(await readdir(join(root, ".valryn", "upscale"))).toEqual([]);
}, 180_000);

test("a take whose sound ends before its picture keeps every frame, alone and in a film", async () => {
  const take = join(root, TAKE);
  await run("ffmpeg", ["-v", "error", "-i", take, "-map", "0", "-c:v", "copy", "-af", "atrim=end=10", `${take}.mp4`]);
  await rename(`${take}.mp4`, take);
  const alone = await videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p" }) as never);
  expect(await frameCount(join(root, alone.output_path))).toBe("1080,1890,288");
  await rm(join(root, alone.output_path));
  await rm(join(root, alone.output_path.replace(/\.mp4$/, ".json")));
  const film = await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  const [upscaled] = (film.result as { upscaled_takes: string[] }).upscaled_takes;
  expect(await frameCount(join(root, upscaled))).toBe("1080,1920,288");
}, 180_000);

test("a take whose sound runs past its picture is upscaled at the picture's length", async () => {
  const take = join(root, TAKE);
  await run("ffmpeg", ["-v", "error", "-i", take, "-map", "0", "-c:v", "copy", "-af", "apad=whole_dur=13", `${take}.mp4`]);
  await rename(`${take}.mp4`, take);
  const done = await videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p" }) as never);
  expect(await frameCount(join(root, done.output_path))).toBe("1080,1890,288");
}, 180_000);

test("an upscale missing a frame is refused, never landed", async () => {
  const take = join(root, TAKE);
  const refused = addSourceSound(
    hooks({ mode: "media", source: TAKE }) as never,
    { file: take, frames: 289, fps: 24 },
    take,
    join(root, "out.mp4"),
  );
  await expect(refused).rejects.toThrow("The upscale of take-01.mp4 came out 288 frames long, not the planned 289.");
}, 60_000);

test("RTX VSR upscales each segment in ComfyUI, never Topaz, to the exact frame, and the sidecar says so", async () => {
  const graphs: string[][] = [];
  const done = await videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p", upscaler: "rtx-vsr" }, graphs) as never);
  expect(topaz.calls).toEqual([]);
  expect(kinds(graphs)).toEqual(["rtx", "rtx", "rtx"]);
  expect(await frameCount(join(root, done.output_path))).toBe("1080,1890,288");
  expect(await audioHash(join(root, done.output_path))).toBe(await audioHash(join(root, TAKE)));
  const sidecar = JSON.parse(await readFile(join(root, done.output_path.replace(/\.mp4$/, ".json")), "utf8"));
  expect(sidecar).toMatchObject({
    prompt: expect.stringMatching(/with RTX Video Super Resolution$/),
    settings: { upscaler: "rtx-vsr", detail: false },
  });
}, 180_000);

test("with detail, each segment goes through SeedVR2 7B at its own size, then the upscaler, and the sidecar says so", async () => {
  const graphs: string[][] = [];
  const done = await videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p", detail: true }, graphs) as never);
  // Three segments, each the detail pass in ComfyUI and then Proteus.
  expect(kinds(graphs)).toEqual(["detail", "detail", "detail"]);
  expect(sentSegments()).toEqual(["0-96", "96-192", "192-288"]);
  for (const args of topaz.calls) expect(args[args.indexOf("-i") + 1]).toMatch(/-detail\.mp4$/);
  // The resume folder is keyed with detail: true, as before Starlight, so a SeedVR2 upscale canceled then resumes.
  const stat = statSync(join(root, TAKE));
  const settings = { target: "1080p", upscaler: "topaz-proteus", detail: true, provider: "local", width: 1080, height: 1890 };
  const key = createHash("sha256")
    .update(JSON.stringify([TAKE, stat.size, stat.mtimeMs, settings]))
    .digest("hex")
    .slice(0, 24);
  for (const args of topaz.calls) expect(args[args.indexOf("-i") + 1].replaceAll("\\", "/")).toContain(`.valryn/upscale/${key}-`);
  expect(await frameCount(join(root, done.output_path))).toBe("1080,1890,288");
  const sidecar = JSON.parse(await readFile(join(root, done.output_path.replace(/\.mp4$/, ".json")), "utf8"));
  expect(sidecar).toMatchObject({
    prompt: expect.stringMatching(/with Topaz Proteus after SeedVR2 7B detail$/),
    settings: { upscaler: "topaz-proteus", detail: "seedvr2-7b-int8" },
  });
}, 180_000);

test("without the Topaz Video app a Proteus upscale is refused before any segment is cut", async () => {
  topaz.path = null;
  const graphs: string[][] = [];
  await expect(videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p" }, graphs) as never)).rejects.toThrow(
    /Topaz Video app/,
  );
  await expect(readdir(join(root, ".valryn", "upscale"))).rejects.toThrow();
  // Never rendered with RTX VSR instead.
  expect(graphs).toEqual([]);
});

test("Proteus is sent the settings the Topaz app itself sends, at the size asked, with no sound", async () => {
  const { proteusArgs } = await vi.importActual<typeof import("../src/server/media/topaz")>("../src/server/media/topaz");
  const args = proteusArgs("in.mp4", "out.mp4", { width: 2160, height: 3840 });
  expect(args[args.indexOf("-vf") + 1]).toBe(
    "tvai_up=model=prob-4:scale=0:w=2160:h=3840:preblur=0:noise=0:details=0:halo=0:blur=0:compression=0:estimate=8:blend=0.2:device=0:vram=1:instances=1",
  );
  expect(args).toContain("-an");
  expect(args.slice(args.indexOf("-i"), args.indexOf("-i") + 2)).toEqual(["-i", "in.mp4"]);
  expect(args.at(-1)).toBe("out.mp4");
});

test("the film is upscaled between its picture and its layers and subtitles, and a title card is only scaled", async () => {
  await mkdir(join(root, "subtitles"));
  await writeFile(join(root, "subtitles", "en.srt"), "1\n00:00:03,000 --> 00:00:05,000\nHello\n");
  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=64x64",
    "-frames:v",
    "1",
    join(root, "unassigned", "images", "badge.png"),
  ]);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: crypto.randomUUID(), title: "One", duration_s: 2 },
        { id: crypto.randomUUID(), shot: shotId, out_s: 6 },
      ],
      layers: { graphics: [{ id: crypto.randomUUID(), path: "unassigned/images/badge.png", start_s: 3, duration_s: 2, scale: 0.2 }] },
      subtitles: "subtitles/en.srt",
    }),
  );
  const film = await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  // The whole 12 s take went to Proteus in 3 segments and landed as a reusable upscale take; the 2 s title card was scaled.
  expect(topaz.calls.length).toBe(3);
  expect(film.output_path).toMatch(/^exports\/Upscale-Film-\d{8}-\d{6}\.mp4$/);
  expect(await frameCount(join(root, film.output_path))).toBe("1080,1920,192");
  const sidecar = JSON.parse(await readFile(join(root, film.output_path.replace(/\.mp4$/, ".json")), "utf8"));
  expect(sidecar.settings.stages).toEqual(["picture", "upscale", "layers", "subtitles", "mix"]);
  expect(sidecar.settings.upscale).toMatchObject({ target: "1080p", width: 1080, height: 1920 });
  expect(sidecar.resolution).toBe("1080x1920");
  // The reusable upscale take landed beside take-01.mp4 and its resume segments were cleaned up.
  expect(film.result?.upscaled_takes).toHaveLength(1);
  expect((await readdir(join(root, ".valryn", "upscale"))).length).toBe(0);
}, 180_000);

test("a camera finish is drawn on the upscaled picture, at its size, before the layers", async () => {
  await mkdir(join(root, "unassigned", "images"), { recursive: true });
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=64x64",
    "-frames:v",
    "1",
    join(root, "unassigned", "images", "badge.png"),
  ]);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ id: crypto.randomUUID(), shot: shotId, out_s: 2 }],
      layers: { graphics: [{ id: crypto.randomUUID(), path: "unassigned/images/badge.png", start_s: 0, duration_s: 1, scale: 0.2 }] },
      camera: { preset: "cinema", strength: 0.5 },
    }),
  );
  const film = await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  expect(await frameCount(join(root, film.output_path))).toBe("1080,1920,48");
  const sidecar = JSON.parse(await readFile(join(root, film.output_path.replace(/\.mp4$/, ".json")), "utf8"));
  // Grain drawn before the upscale would be scrubbed or enlarged by it; drawn after the layers it would cover them.
  expect(sidecar.settings.stages).toEqual(["picture", "upscale", "camera", "layers", "mix"]);
  expect(sidecar.settings.item_cameras).toEqual([{ preset: "cinema", strength: 0.5 }]);
}, 180_000);

/** The zip's picture.mp4 (inside its one folder), extracted beside it. */
async function zipPicture(file: string): Promise<string> {
  const zip = await promisify<string, yauzl.Options, yauzl.ZipFile>(yauzl.open)(file, { lazyEntries: true });
  const target = `${file}.picture.mp4`;
  await new Promise<void>((resolve, reject) => {
    zip.on("entry", (entry: yauzl.Entry) => {
      if (!entry.fileName.endsWith("/picture.mp4")) return zip.readEntry();
      zip.openReadStream(entry, (error, stream) => {
        if (error || !stream) return reject(error);
        stream.pipe(createWriteStream(target)).on("close", () => {
          zip.close();
          resolve();
        });
      });
    });
    zip.on("end", () => reject(new Error("No picture.mp4 in the zip."))).on("error", reject);
    zip.readEntry();
  });
  return target;
}

test("the tracks zip carries the upscaled picture and reuses the finished segments of the film", async () => {
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: crypto.randomUUID(), shot: shotId, out_s: 6 }] }));
  await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  expect(topaz.calls.length).toBe(3);
  const zip = await videoUpscale.run(hooks({ mode: "film", zip: true, target: "1080p" }) as never);
  expect(zip.output_path).toMatch(/\.zip$/);
  // The saved reusable upscale take is reused: nothing goes to Proteus again.
  expect(topaz.calls.length).toBe(3);
  expect(await frameCount(await zipPicture(join(root, zip.output_path)))).toBe("1080,1920,144");
  // Even after changing the trim (out_s), the saved reusable upscale take is reused with zero new upscaler calls.
  await writeFile(join(root, "cut.json"), JSON.stringify({ edit: [{ id: crypto.randomUUID(), shot: shotId, out_s: 5 }] }));
  const trimmed = await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  expect(topaz.calls.length).toBe(3);
  expect(await frameCount(join(root, trimmed.output_path))).toBe("1080,1920,120");
}, 180_000);

const pictureHash = async (file: string) =>
  (await run("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v", "-f", "md5", "-"])).stdout.trim();

test("nothing is laid on the upscaled picture: a job that still asks for sharpening and grain gets the plain upscale", async () => {
  const plain = await videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p" }) as never);
  const asked = await videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p", sharpen: true, grain: true }) as never);
  expect(await pictureHash(join(root, asked.output_path))).toBe(await pictureHash(join(root, plain.output_path)));
  const sidecar = JSON.parse(await readFile(join(root, asked.output_path.replace(/\.mp4$/, ".json")), "utf8"));
  expect(sidecar.settings).not.toHaveProperty("sharpen");
  expect(sidecar.settings).not.toHaveProperty("grain");
  expect(sidecar.prompt).toMatch(/Topaz Proteus$/);
}, 180_000);

test("Starlight 2.6 detail runs at source resolution before Proteus and refuses when neuroserver is absent", async () => {
  topaz.neuroserver = null;
  await expect(
    videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p", detail: "topaz-starlight" }) as never),
  ).rejects.toThrow(/Starlight 2\.6/);
  topaz.neuroserver = "ffmpeg";
  const result = await videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p", detail: "topaz-starlight" }) as never);
  expect(topaz.starlightCalls.length).toBe(3);
  expect(topaz.starlightCalls.every((call) => call.width === 96 && call.height === 168 && call.fps === 24)).toBe(true);
  expect(topaz.calls.length).toBe(3);
  const sidecar = JSON.parse(await readFile(join(root, result.output_path.replace(/\.mp4$/, ".json")), "utf8"));
  expect(sidecar.settings.detail).toBe("topaz-starlight");
  expect(sidecar.prompt).toMatch(/Topaz Proteus after Topaz Starlight 2\.6 detail$/);
}, 180_000);

test("a film mixing untagged and bt709 takes normalizes piece colour tags and upscales to the exact frame", async () => {
  const shot2Id = crypto.randomUUID();
  const shot2 = join(root, "scenes", "01-intro", "shots", "02-b");
  await mkdir(join(shot2, "takes"), { recursive: true });
  await writeFile(join(shot2, "shot.json"), JSON.stringify({ id: shot2Id, duration_s: 6 }));
  // Take 1 (existing) is untagged; take 2 is explicitly bt709/tv.
  await run("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=96x168:r=24:d=6",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=32000:d=6",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-color_range",
    "tv",
    "-c:a",
    "aac",
    "-shortest",
    join(shot2, "takes", "take-01.mp4"),
  ]);
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [
        { id: crypto.randomUUID(), shot: shotId, out_s: 2.5 },
        { id: crypto.randomUUID(), shot: shot2Id, out_s: 5.5 },
      ],
    }),
  );
  const film = await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  expect(await frameCount(join(root, film.output_path))).toBe("1080,1920,192");
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=color_space,color_range",
    "-of",
    "csv=p=0",
    join(root, film.output_path),
  ]);
  expect(stdout.trim()).toBe("tv,bt709");
}, 180_000);

test("upscaling a clip with mid-stream colour-tag changes keeps every segment on the stream clock", async () => {
  const dir = join(root, "unassigned", "videos");
  await mkdir(dir, { recursive: true });
  const untagged = join(dir, "part1.mp4");
  const tagged = join(dir, "part2.mp4");
  const list = join(dir, "list.txt");
  const mixed = join(dir, "mixed.mp4");
  // 2 s untagged + 4 s bt709/tv = 6 s (144 frames -> two segments: 0-96 and 96-144).
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=red:s=96x168:r=24:d=2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-r",
    "24",
    "-video_track_timescale",
    "24000",
    untagged,
  ]);
  await run("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=96x168:r=24:d=4",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-color_range",
    "tv",
    "-r",
    "24",
    "-video_track_timescale",
    "24000",
    tagged,
  ]);
  await writeFile(list, `file '${untagged.replace(/\\/g, "/")}'\nfile '${tagged.replace(/\\/g, "/")}'\n`);
  await run("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", mixed]);
  const done = await videoUpscale.run(hooks({ mode: "media", source: "unassigned/videos/mixed.mp4", target: "1080p" }) as never);
  expect(await frameCount(join(root, done.output_path))).toBe("1080,1890,144");
}, 180_000);

test("changing the grade or camera finish never re-triggers the upscaler, and still applies the new grade", async () => {
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ id: crypto.randomUUID(), shot: shotId, out_s: 3 }],
      grade: { look: "warm", exposure: 0.2 },
    }),
  );
  const first = await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  expect(topaz.calls.length).toBe(3);
  expect(await frameCount(join(root, first.output_path))).toBe("1080,1920,72");
  const firstHash = await pictureHash(join(root, first.output_path));

  // Change both the grade and camera finish; the saved reusable upscale take is reused with zero new upscaler calls.
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ id: crypto.randomUUID(), shot: shotId, out_s: 3 }],
      grade: { look: "bw", exposure: -0.3 },
      camera: { preset: "cinema", strength: 0.5 },
    }),
  );
  const second = await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  expect(topaz.calls.length).toBe(3);
  expect(await frameCount(join(root, second.output_path))).toBe("1080,1920,72");
  // The exported picture reflects the new grade and camera finish.
  expect(await pictureHash(join(root, second.output_path))).not.toBe(firstHash);
}, 180_000);

test("film export reuses an existing shot-level upscale child when source, settings and target match", async () => {
  // Upscale the take once at shot level (lands beside it as take-02.mp4; TAKE stays current).
  await videoUpscale.run(hooks({ mode: "media", source: TAKE, target: "1080p" }) as never);
  const afterShotUpscale = topaz.calls.length;
  expect(afterShotUpscale).toBe(3);

  // Export the film at the same target and upscaler: zero new upscaler calls.
  await writeFile(
    join(root, "cut.json"),
    JSON.stringify({
      edit: [{ id: crypto.randomUUID(), shot: shotId, in_s: 1, out_s: 4 }],
      grade: { look: "vivid" },
    }),
  );
  const film = await videoUpscale.run(hooks({ mode: "film", target: "1080p" }) as never);
  expect(topaz.calls.length).toBe(afterShotUpscale);
  expect(await frameCount(join(root, film.output_path))).toBe("1080,1920,72");

  // Different explicit upscaler (rtx-vsr) does NOT reuse the Proteus child.
  const graphs: string[][] = [];
  const rtxFilm = await videoUpscale.run(
    hooks({ mode: "film", target: "1080p", upscaler: "rtx-vsr", explicit_upscaler: true }, graphs) as never,
  );
  expect(kinds(graphs)).toEqual(["rtx", "rtx", "rtx"]);
  expect(await frameCount(join(root, rtxFilm.output_path))).toBe("1080,1920,72");

  // If the shot-level upscale sidecar has a mismatched source_sha256, it is NOT reused.
  const childSidecarPath = join(root, "scenes", "01-intro", "shots", "01-a", "takes", "take-02.json");
  const childSidecar = JSON.parse(await readFile(childSidecarPath, "utf8"));
  expect(childSidecar.settings.source_sha256).toMatch(/^[0-9a-f]{64}$/);
  await writeFile(
    childSidecarPath,
    JSON.stringify({ ...childSidecar, settings: { ...childSidecar.settings, source_sha256: "0".repeat(64) } }),
  );
  await videoUpscale.run(hooks({ mode: "film", target: "1080p", explicit_upscaler: true }) as never);
  expect(topaz.calls.length).toBeGreaterThan(afterShotUpscale);
}, 180_000);
