/*
  Maintainer script: stand-in media for catalog items whose own samples were
  not vendored, so they render and can be previewed.

  - Carousels name album art and artist photos the registry serves from its
    own CDN (`url` files under carousel-images/, which vendoring leaves out).
    Each becomes one of Valryn's filler stills, and an item with nothing else
    missing is marked offline: true.
  - Talking-head templates (examples) mount the user's footage at a
    __VIDEO_SRC__ placeholder. It is recorded as the item's `valryn.video_slot`,
    which add_motion_item's `video` fills with a project video; previews use
    the filler clip.

  The fillers live in motion/valryn/fillers/ (vendoring replaces
  motion/catalog/): frames and a clip taken from the HyperFrames catalog's
  own showcase videos (the registry's preview videos), fetched once with
  --fetch, the only network this script uses. Without --fetch it installs
  the fillers already there into the vendored catalog, offline.

  Run after npm run motion:catalog, before npm run motion:previews:
  npm run motion:fillers [-- --fetch]
*/
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { ffmpegPath } from "../src/server/media/ffmpeg";
import { probeVideoAsync } from "../src/server/media/probe";
import { CATALOG_DIR, VALRYN_MOTION_DIR } from "../src/server/motion/catalog";

const run = promisify(execFile);
const FILLERS = path.join(VALRYN_MOTION_DIR, "fillers");
const DIRS: Record<string, string> = {
  "hyperframes:block": "blocks",
  "hyperframes:component": "components",
  "hyperframes:example": "examples",
};
/** The showcase video the talking-head filler is cut from: a creator talking to camera. */
const TALKING_HEAD = "camcorder-hud";
const STILLS = 24;
const STILL_SIZE = 512;
const VIDEO_SLOT = "__VIDEO_SRC__";

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

async function registryItems(): Promise<Array<{ name: string; dir: string; meta: any }>> {
  const registry = JSON.parse(await readFile(path.join(CATALOG_DIR, "registry.json"), "utf8"));
  const items = [];
  for (const entry of registry.items as Array<{ name: string; type: string }>) {
    const dir = path.join(CATALOG_DIR, DIRS[entry.type], entry.name);
    try {
      items.push({ name: entry.name, dir, meta: JSON.parse(await readFile(path.join(dir, "registry-item.json"), "utf8")) });
    } catch {
      /* Not vendored. */
    }
  }
  return items;
}

async function download(url: string, file: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
}

/** Fetch the showcase videos and cut the fillers from them. */
async function fetchFillers() {
  const items = await registryItems();
  const work = await mkdtemp(path.join(os.tmpdir(), "valryn-fillers-"));
  try {
    await rm(FILLERS, { recursive: true, force: true });
    await mkdir(path.join(FILLERS, "stills"), { recursive: true });
    const sources: string[] = [];
    // The talking-head clip, looped to 8 s, at 1280 px.
    const head = items.find((item) => item.name === TALKING_HEAD)!;
    await download(head.meta.preview.video, path.join(work, "head.mp4"));
    // A silent sound track: the templates play the footage's sound through an <audio> on the same slot.
    await run(ffmpegPath(), [
      "-v",
      "error",
      "-y",
      "-stream_loop",
      "1",
      "-i",
      path.join(work, "head.mp4"),
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=stereo",
      "-t",
      "8",
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c:a",
      "aac",
      "-b:a",
      "32k",
      "-vf",
      "scale=1280:-2,format=yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      "slow",
      "-crf",
      "26",
      "-movflags",
      "+faststart",
      path.join(FILLERS, "talking-head.mp4"),
    ]);
    sources.push(`- talking-head.mp4: ${head.meta.preview.video}`);
    // Square stills from the middle of varied showcase videos: every so many, transitions and captions aside.
    const showcases = items.filter(
      (item) => typeof item.meta.preview?.video === "string" && !/^(transitions-|caption-)/.test(item.name) && item.name !== TALKING_HEAD,
    );
    const step = Math.max(1, Math.floor(showcases.length / STILLS));
    let made = 0;
    for (let index = 0; index < showcases.length && made < STILLS; index += step) {
      const item = showcases[index];
      const video = path.join(work, `${item.name}.mp4`);
      try {
        await download(item.meta.preview.video, video);
      } catch {
        continue;
      }
      const length = (await probeVideoAsync(video)).duration_s || 2;
      const frame = path.join(work, `${item.name}.png`);
      await run(ffmpegPath(), ["-v", "error", "-y", "-ss", String(length * 0.6), "-i", video, "-frames:v", "1", "-update", "1", frame]);
      made++;
      await sharp(frame)
        .resize(STILL_SIZE, STILL_SIZE, { fit: "cover" })
        .jpeg({ quality: 82 })
        .toFile(path.join(FILLERS, "stills", `still-${String(made).padStart(2, "0")}.jpg`));
      sources.push(`- stills/still-${String(made).padStart(2, "0")}.jpg: ${item.meta.preview.video}`);
    }
    await writeFile(
      path.join(FILLERS, "SOURCES.md"),
      `# Filler sources\n\nCut by npm run motion:fillers -- --fetch from the HyperFrames catalog's showcase videos (motion/catalog/LICENSE).\n\n${sources.join("\n")}\n`,
    );
    console.log(`Fetched ${made} stills and the talking-head clip into ${path.relative(process.cwd(), FILLERS)}.`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Put the fillers into the vendored catalog: missing stills, and video slots recorded. */
async function installFillers() {
  const stills = (await readdir(path.join(FILLERS, "stills"))).filter((name) => name.endsWith(".jpg")).sort();
  if (!stills.length) throw new Error("No filler stills: run npm run motion:fillers -- --fetch first.");
  const freed: string[] = [];
  const slotted: string[] = [];
  for (const item of await registryItems()) {
    let changed = false;
    let next = 0;
    for (const file of item.meta.files ?? []) {
      const target = path.join(item.dir, file.path);
      // Only the carousels' album art and artist photos: other missing files (textures, sample media) are downloaded by vendoring.
      if ((await exists(target)) || !/(^|\/)carousel-images\/.+\.(jpe?g|png|webp)$/i.test(file.path)) continue;
      await mkdir(path.dirname(target), { recursive: true });
      // A still keeps its format by its name; the fillers are JPEG, which browsers read whatever the extension says.
      await copyFile(path.join(FILLERS, "stills", stills[next++ % stills.length]), target);
      changed = true;
    }
    const missing = [];
    for (const file of item.meta.files ?? []) if (!(await exists(path.join(item.dir, file.path)))) missing.push(file.path);
    if (changed && !missing.length && !(item.meta.valryn?.remote ?? []).length && item.meta.valryn?.offline === false) {
      item.meta.valryn.offline = true;
      freed.push(item.name);
    }
    let slot = false;
    for (const file of item.meta.files ?? []) {
      if (/\.html?$/i.test(file.path) && (await readFile(path.join(item.dir, file.path), "utf8").catch(() => "")).includes(VIDEO_SLOT))
        slot = true;
    }
    if (slot && item.meta.valryn?.video_slot !== VIDEO_SLOT) {
      item.meta.valryn = { ...item.meta.valryn, video_slot: VIDEO_SLOT };
      changed = true;
      slotted.push(item.name);
    }
    if (changed) await writeFile(path.join(item.dir, "registry-item.json"), `${JSON.stringify(item.meta, null, 2)}\n`);
  }
  console.log(`${freed.length} items now render offline with filler stills${freed.length ? `: ${freed.join(", ")}` : ""}.`);
  console.log(`${slotted.length} items take a video${slotted.length ? `: ${slotted.join(", ")}` : ""}.`);
}

async function main() {
  if (process.argv.includes("--fetch")) await fetchFillers();
  await installFillers();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
