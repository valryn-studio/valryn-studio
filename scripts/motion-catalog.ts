/*
  Maintainer script: vendor the HyperFrames catalog into motion/catalog/.

  The app never fetches the registry. This script does, once, and its result
  is committed: registry.json, each item's registry-item.json and files, each
  item's poster image, and the registry's licence. Network is allowed here
  and nowhere else.

  Rewrites, so a vendored item renders offline:
  - GSAP from jsDelivr becomes /_valryn/gsap.min.js, which the motion renderer
    serves from the install's own `gsap` package (same version).
  - Google Fonts stylesheets are dropped; a host composition links Valryn's
    own fonts (motion/fonts/), which include the families the items name most.
  - d3, topojson-client and the atlases become /_valryn/lib/ (motion/lib/,
    relinkLibraries in src/server/motion/runtime.ts).
  - Whatever else an item loads from a CDN (three.js and its modules, Draco's
    decoder, clipper) and the registry's own `url` files are downloaded
    (scripts/motion-localize.ts).
  An item that still names another remote URL after that is kept but marked
  `valryn.offline: false`, and search leaves it out. Vendoring replaces
  motion/catalog/, previews included: run npm run motion:fillers, then
  npm run motion:previews, after it.

  Run: npm run motion:catalog
  Or, offline, re-apply the rewrites to the items already vendored (after
  adding a library): npm run motion:catalog -- --relink
  Or download what the vendored items still load from CDNs:
  npm run motion:catalog -- --localize
*/
import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { ffmpegPath } from "../src/server/media/ffmpeg";
import { relinkLibraries } from "../src/server/motion/runtime";
import { localize, REMOTE_REFERENCE } from "./motion-localize";

const run = promisify(execFile);

const BASE = "https://raw.githubusercontent.com/heygen-com/hyperframes/main/registry";
const LICENSE_URL = "https://raw.githubusercontent.com/heygen-com/hyperframes/main/LICENSE";
const OUT = path.resolve(process.cwd(), "motion", "catalog");
const DIRS: Record<string, string> = {
  "hyperframes:block": "blocks",
  "hyperframes:component": "components",
  "hyperframes:example": "examples",
};
/** Larger files (sample videos, big images) are not vendored; an item that needs one is marked offline: false. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const GSAP_CDN = /https:\/\/cdn\.jsdelivr\.net\/npm\/gsap@[\d.]+\/dist\/gsap\.min\.js/g;
const GOOGLE_FONTS = /<link[^>]+fonts\.(googleapis|gstatic)\.com[^>]*>\s*/g;
const IMPORT_FONTS = /@import\s+url\(["']?https:\/\/fonts\.googleapis\.com[^)]*\)\s*;?/g;
const REMOTE = REMOTE_REFERENCE;

async function fetchBytes(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_FILE_BYTES) throw Object.assign(new Error(`${url}: ${length} bytes`), { tooLarge: true });
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_FILE_BYTES) throw Object.assign(new Error(`${url}: ${bytes.length} bytes`), { tooLarge: true });
  return bytes;
}

const TEXT = /\.(html?|css|js|mjs|json|svg|txt|md)$/i;

/** The offline rewrites of one vendored text file. */
function rewrite(text: string): string {
  return relinkLibraries(text.replace(GSAP_CDN, "/_valryn/gsap.min.js").replace(GOOGLE_FONTS, "").replace(IMPORT_FONTS, ""));
}

/** Re-apply the rewrites to every vendored item that needs the network, and mark those that no longer do offline. */
async function relink() {
  const registry = JSON.parse(await readFile(path.join(OUT, "registry.json"), "utf8"));
  const freed: string[] = [];
  for (const entry of registry.items as Array<{ name: string; type: string }>) {
    const folder = path.join(OUT, DIRS[entry.type], entry.name);
    const metaFile = path.join(folder, "registry-item.json");
    const item = JSON.parse(await readFile(metaFile, "utf8"));
    if (item.valryn?.offline !== false) continue;
    const remote = new Set<string>();
    let complete = true;
    for (const file of item.files ?? []) {
      const absolute = path.join(folder, file.path);
      const text = await readFile(absolute, "utf8").catch(() => null);
      if (text === null) {
        complete = false;
        continue;
      }
      if (!TEXT.test(file.path)) continue;
      const rewritten = rewrite(text);
      if (rewritten !== text) await writeFile(absolute, rewritten);
      for (const match of rewritten.match(REMOTE) ?? []) remote.add(match);
    }
    if (!complete || remote.size) continue;
    item.valryn = { ...item.valryn, offline: true, remote: [] };
    await writeFile(
      metaFile,
      `${JSON.stringify(item, null, 2)}
`,
    );
    freed.push(entry.name);
  }
  console.log(`${freed.length} items now render offline${freed.length ? `: ${freed.join(", ")}` : "."}`);
}

async function main() {
  if (process.argv.includes("--relink")) return relink();
  if (process.argv.includes("--localize")) return localize(OUT, DIRS);
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const registry = JSON.parse((await fetchBytes(`${BASE}/registry.json`)).toString("utf8"));
  await writeFile(path.join(OUT, "LICENSE"), await fetchBytes(LICENSE_URL));
  const report = { items: 0, offline: 0, skipped: [] as string[] };
  const index: unknown[] = [];
  for (const entry of registry.items as Array<{ name: string; type: string }>) {
    const dir = DIRS[entry.type];
    if (!dir || !/^[a-z0-9][a-z0-9-]*$/.test(entry.name)) {
      report.skipped.push(entry.name);
      continue;
    }
    let item: any;
    try {
      item = JSON.parse((await fetchBytes(`${BASE}/${dir}/${entry.name}/registry-item.json`)).toString("utf8"));
    } catch (error) {
      report.skipped.push(`${entry.name} (${(error as Error).message})`);
      continue;
    }
    const folder = path.join(OUT, dir, entry.name);
    await mkdir(folder, { recursive: true });
    let offline = true;
    const remote = new Set<string>();
    for (const file of item.files ?? []) {
      if (typeof file.path !== "string" || file.path.split(/[\\/]/).includes("..") || file.url) {
        offline = false;
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = await fetchBytes(`${BASE}/${dir}/${entry.name}/${file.path}`);
      } catch (error) {
        offline = false;
        remote.add(`missing ${file.path}: ${(error as Error).message}`);
        continue;
      }
      if (TEXT.test(file.path)) {
        let text = rewrite(bytes.toString("utf8"));
        for (const match of text.match(REMOTE) ?? []) remote.add(match);
        bytes = Buffer.from(text, "utf8");
      }
      await mkdir(path.dirname(path.join(folder, file.path)), { recursive: true });
      await writeFile(path.join(folder, file.path), bytes);
    }
    if (remote.size) offline = false;
    let poster: string | null = null;
    if (typeof item.preview?.poster === "string") {
      // Kept small: the bin shows it as a thumbnail, 360 px wide.
      try {
        const extension = path.extname(new URL(item.preview.poster).pathname) || ".png";
        const original = path.join(folder, `poster-original${extension}`);
        await writeFile(original, await fetchBytes(item.preview.poster));
        await run(ffmpegPath(), ["-v", "error", "-y", "-i", original, "-vf", "scale=360:-2", "-q:v", "5", path.join(folder, "poster.jpg")]);
        await rm(original, { force: true });
        poster = "poster.jpg";
      } catch {
        /* No poster: the bin shows the title alone. */
      }
    }
    item.valryn = { offline, poster, remote: [...remote].slice(0, 20) };
    await writeFile(path.join(folder, "registry-item.json"), `${JSON.stringify(item, null, 2)}\n`);
    index.push({ name: item.name, type: item.type });
    report.items++;
    if (!offline) report.offline++;
    process.stdout.write(`${offline ? "." : "x"}`);
  }
  await writeFile(
    path.join(OUT, "registry.json"),
    `${JSON.stringify(
      {
        name: registry.name,
        homepage: registry.homepage,
        source: BASE,
        revision: registry.catalogArtifact?.revision ?? null,
        vendored_at: new Date().toISOString(),
        items: index,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`\n${report.items} items vendored, ${report.offline} marked offline: false, ${report.skipped.length} skipped.`);
  if (report.skipped.length) console.log(report.skipped.join("\n"));
  await localize(OUT, DIRS);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
