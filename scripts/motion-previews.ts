/*
  Maintainer script: a preview of every motion catalog item, for the editor's
  Motion bin and the agent's preview_motion_catalog.

  For each offline item in motion/catalog/ and motion/valryn/ it writes, beside
  the item:
  - preview.mp4: a small silent loop (320 px wide, at most 8 s) the bin plays
    on hover;
  - poster.jpg: one frame from the middle of the move, 360 px wide;
  - strip.jpg: three moments (early, middle, late) side by side, so a contact
    sheet shows what moves.
  The source is the registry's own preview video when it names one (the only
  network this script uses, like `npm run motion:catalog`), else a draft render
  of the item on this machine through scripts/motion-render.mjs, network
  fenced off. An item that is not a mountable composition (a CSS or script
  snippet) gets none. Items that already have all three are skipped unless
  --force.

  Run: npm run motion:previews [-- --force] [-- --only name,name]
*/
import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { ffmpegPath } from "../src/server/media/ffmpeg";
import { probeVideoAsync } from "../src/server/media/probe";
import { catalog, VALRYN_MOTION_DIR, type CatalogItem } from "../src/server/motion/catalog";
import { addMotionItem } from "../src/server/motion/composition";
import { stageRuntime } from "../src/server/motion/runtime";
import { motionWorkersDefault, renderWorkers } from "../src/server/motion/workers";
import { renderToolEnv } from "../src/server/queue/media/motion";

const run = promisify(execFile);
const RENDER_SCRIPT = path.resolve(process.cwd(), "scripts", "motion-render.mjs");
/** The longest stretch of an item rendered or kept for its preview. */
const MAX_PREVIEW_S = 8;
const MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024;
/** Where on the preview the strip's three frames and the poster are taken. */
const STRIP_POINTS = [0.2, 0.5, 0.85];
const STRIP_FRAME = { width: 240, height: 135 };

const args = process.argv.slice(2);
const force = args.includes("--force");
const only = args.includes("--only") ? new Set(args[args.indexOf("--only") + 1].split(",")) : null;

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

async function download(url: string, file: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) throw new Error(`${url}: ${bytes.length} bytes`);
  await writeFile(file, bytes);
}

/** A draft render of the item mounted in a host composition, the way add_motion_item wires a block. Null when it is not a mountable composition. */
async function renderItem(item: CatalogItem, work: string): Promise<string | null> {
  const root = path.join(work, "project");
  const folder = path.join(root, "cut", "motion", "preview");
  // An example brings its own index.html and is rendered as it is; any other item must mount.
  if (item.type !== "example" && !item.mountable) return null;
  await mkdir(path.join(root, "unassigned", "videos"), { recursive: true });
  // A talking-head template frames the filler clip (npm run motion:fillers) where the user's footage goes.
  let video: string | undefined;
  if (item.video_slot) {
    await copyFile(path.join(VALRYN_MOTION_DIR, "fillers", "talking-head.mp4"), path.join(root, "unassigned", "videos", "filler.mp4"));
    video = "unassigned/videos/filler.mp4";
  }
  await addMotionItem(root, {
    composition: "cut/motion/preview",
    item: item.name,
    frame: { width: item.width ?? 1920, height: item.height ?? 1080 },
    video,
  });
  const index = path.join(folder, "index.html");
  let html = await readFile(index, "utf8");
  // The render's root is the composition folder: the clip is put inside it, as the app's render stages a project file.
  if (video) {
    await copyFile(path.join(root, video), path.join(folder, "filler.mp4"));
    html = html.split(path.posix.relative("cut/motion/preview", video)).join("filler.mp4");
  }
  // Long examples are previewed by their opening seconds.
  const declared = Number(/data-duration="([\d.]+)"/.exec(html)?.[1] ?? 5);
  const duration = Math.min(MAX_PREVIEW_S, declared > 0 ? declared : 5);
  html = html.split(`data-duration="${declared}"`).join(`data-duration="${duration}"`);
  // An overlay is transparent and an MP4 is not: preview it on dark grey, where white cards and light text both show.
  html = html.replace("</style>", "      html, body { background: #3a3a3a; }\n    </style>");
  await writeFile(index, html);
  await stageRuntime(folder);
  const output = path.join(work, "render.mp4");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        RENDER_SCRIPT,
        JSON.stringify({
          root: folder,
          entry: "index.html",
          output,
          fps: 24,
          quality: "draft",
          format: "mp4",
          variables: {},
          workers: renderWorkers(motionWorkersDefault(), Math.ceil(duration * 24)),
        }),
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...renderToolEnv(), HYPERFRAMES_DEBUG: "", PRODUCER_DISABLE_HEALTH_WORKER: "1" },
      },
    );
    const timer = setTimeout(() => child.kill(), 180_000);
    let last = "";
    child.stdout.on("data", (chunk) => {
      last = String(chunk).trim().split("\n").pop() ?? last;
    });
    // Read, so a renderer that logs much never blocks on a full pipe.
    child.stderr.resume();
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`render failed: ${last.slice(0, 300) || `exit ${code}`}`));
    });
  });
  return output;
}

/** preview.mp4, poster.jpg and strip.jpg from a source video. */
async function derive(item: CatalogItem, source: string, work: string) {
  const length = Math.min(MAX_PREVIEW_S, (await probeVideoAsync(source)).duration_s || MAX_PREVIEW_S);
  await run(ffmpegPath(), [
    "-v",
    "error",
    "-y",
    "-i",
    source,
    "-t",
    String(length),
    "-an",
    "-vf",
    "scale=320:-2,fps=24,format=yuv420p",
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "32",
    "-movflags",
    "+faststart",
    path.join(item.dir, "preview.mp4"),
  ]);
  const frames: Buffer[] = [];
  for (const [index, point] of STRIP_POINTS.entries()) {
    const file = path.join(work, `frame-${index}.png`);
    await run(ffmpegPath(), ["-v", "error", "-y", "-ss", String(length * point), "-i", source, "-frames:v", "1", "-update", "1", file]);
    frames.push(await readFile(file));
  }
  await sharp(frames[1]).resize(360).jpeg({ quality: 80 }).toFile(path.join(item.dir, "poster.jpg"));
  const cells = await Promise.all(
    frames.map((frame) =>
      sharp(frame)
        .resize(STRIP_FRAME.width, STRIP_FRAME.height, { fit: "contain", background: { r: 0, g: 0, b: 0 } })
        .toBuffer(),
    ),
  );
  await sharp({ create: { width: STRIP_FRAME.width * 3 + 4, height: STRIP_FRAME.height, channels: 3, background: { r: 0, g: 0, b: 0 } } })
    .composite(cells.map((input, index) => ({ input, left: index * (STRIP_FRAME.width + 2), top: 0 })))
    .jpeg({ quality: 80 })
    .toFile(path.join(item.dir, "strip.jpg"));
}

async function main() {
  const report = { made: 0, kept: 0, none: [] as string[], failed: [] as string[] };
  for (const item of catalog().filter((entry) => entry.offline && (!only || only.has(entry.name)))) {
    const done = await Promise.all(["preview.mp4", "poster.jpg", "strip.jpg"].map((name) => exists(path.join(item.dir, name))));
    if (!force && done.every(Boolean)) {
      report.kept++;
      continue;
    }
    const work = await mkdtemp(path.join(os.tmpdir(), "valryn-preview-"));
    try {
      const metaFile = path.join(item.dir, "registry-item.json");
      const meta = JSON.parse(await readFile(metaFile, "utf8"));
      let source: string | null = null;
      if (typeof meta.preview?.video === "string") {
        source = path.join(work, "upstream.mp4");
        await download(meta.preview.video, source).catch(() => {
          source = null;
        });
      }
      source ??= await renderItem(item, work);
      if (!source) {
        report.none.push(item.name);
        process.stdout.write("-");
        continue;
      }
      await derive(item, source, work);
      meta.valryn = { ...meta.valryn, poster: "poster.jpg", preview: "preview.mp4", strip: "strip.jpg" };
      await writeFile(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
      report.made++;
      process.stdout.write(".");
    } catch (error) {
      report.failed.push(`${item.name}: ${(error as Error).message}`);
      process.stdout.write("x");
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  console.log(
    `\n${report.made} made, ${report.kept} already had previews, ${report.none.length} not mountable, ${report.failed.length} failed.`,
  );
  if (report.none.length) console.log(`Not mountable: ${report.none.join(", ")}`);
  if (report.failed.length) console.log(report.failed.join("\n"));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
