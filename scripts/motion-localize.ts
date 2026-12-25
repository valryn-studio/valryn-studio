/*
  Maintainer step of npm run motion:catalog: make vendored items that load
  libraries from a CDN render offline, by downloading what they load.

  For each item still marked offline: false:
  - Web addresses inside comments (licences, sources) lose their scheme, so
    they are text, not references.
  - Every file the item loads from jsDelivr, cdnjs, unpkg or gstatic is
    downloaded to motion/lib/cdn/<host>/<path>, which renders serve at
    /_valryn/lib/cdn/<host>/<path>, and the item's references point there.
    ES modules are followed: a file's relative imports, and bare ones through
    the item's import map. Draco's decoder, which three.js's loader fetches
    by name at run time, is fetched with its folder.
  - Files the registry serves from its own CDN (`url` files: textures, sample
    media) are downloaded, except the carousels' album art and artist photos,
    which `npm run motion:fillers` replaces; so is media or data an item names
    on any other host, into its assets/remote/.
  - A bundled copy of the GSAP Valryn serves loads /_valryn/gsap.min.js
    instead; a Google Fonts stylesheet built at run time loads Valryn's fonts;
    documentation links inside library messages lose their scheme.
  An item that then names no remote reference and has every file is marked
  offline: true. Network is allowed here, as in the rest of the script.

  Run alone on the items already vendored: npm run motion:catalog -- --localize
*/
import { readFileSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { dropLocalIntegrity, MOTION_LIB_DIR } from "../src/server/motion/runtime";

const CDN_HOSTS = ["cdn.jsdelivr.net", "cdnjs.cloudflare.com", "unpkg.com", "www.gstatic.com"];
const CDN_URL = new RegExp(`https://(?:${CDN_HOSTS.map((host) => host.replace(/\./g, "\\.")).join("|")})/[^\\s"'<>)\`]*`, "g");
/** A remote reference, as Valryn's composition check finds one; a `//` after a backslash is a regex literal, not a link. */
export const REMOTE_REFERENCE = /(?<!\\)(?:https?:)?\/\/(?!www\.w3\.org\/)[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/[^\s"'<>)`]*)?/gi;
const TEXT = /\.(html?|css|js|mjs|json|svg)$/i;
const MAX_BYTES = 60 * 1024 * 1024;
/** What Draco's decoder folder holds; three.js's DRACOLoader picks one by the browser's WebAssembly support. */
const DRACO_FILES = ["draco_decoder.js", "draco_decoder.wasm", "draco_wasm_wrapper.js"];
/** `url` files left to the fillers: real artists' photos and album art. */
const LEFT_TO_FILLERS = /(^|\/)carousel-images\//;

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );
/** jsDelivr's bundled modules end in /+esm, with no extension: kept as a .js file, since a browser runs only a module served as JavaScript. */
const served = (address: string) => address.replace(/\/\+esm\b/g, "+esm.js");
const localPath = (url: URL) =>
  path.join(MOTION_LIB_DIR, "cdn", url.host, ...served(decodeURIComponent(url.pathname)).split("/").filter(Boolean));
/** The address a specifier inside a downloaded module names: one already pointed at Valryn's copy, back to where it came from. */
const original = (specifier: string) =>
  specifier.startsWith("/_valryn/lib/cdn/")
    ? `https://${specifier.slice("/_valryn/lib/cdn/".length).replace(/\+esm\.js$/, "/+esm")}`
    : specifier;

async function fetchTo(url: string, file: string): Promise<boolean> {
  if (await exists(file)) return true;
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) }).catch(() => null);
  if (!res?.ok) return false;
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_BYTES) return false;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return true;
}

/** Strip the scheme from web addresses inside HTML, block and line comments. */
export function defangComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|(^|[\s;{}(),])\/\/[^\n]*/gm, (comment) => comment.replace(/https?:\/\//gi, ""));
}

/** The import specifiers a module names: static imports and exports, and dynamic imports of a string. A commented-out line names none. */
function importsOf(code: string): string[] {
  const found: string[] = [];
  for (const match of code
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .matchAll(/(?:import|export)\s*(?:[\w*{}\s,$]+\bfrom\s*)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g))
    found.push(match[1] ?? match[2]);
  return found;
}

/** A bare specifier through an import map: an exact key, else the longest key ending in "/" that prefixes it. */
function mapped(specifier: string, imports: Record<string, string>): string | null {
  if (imports[specifier]) return imports[specifier];
  const prefix = Object.keys(imports)
    .filter((key) => key.endsWith("/") && specifier.startsWith(key))
    .sort((a, b) => b.length - a.length)[0];
  return prefix ? imports[prefix] + specifier.slice(prefix.length) : null;
}

/** The GSAP version the install serves at /_valryn/gsap.min.js. */
const GSAP_VERSION: string = JSON.parse(readFileSync(path.resolve(process.cwd(), "node_modules", "gsap", "package.json"), "utf8")).version;
/** Hosts of documentation, source code and licences: an address on one, in a library's message, is text, never a file to load. */
const DOC_LINK =
  /https?:\/\/(?=(?:www\.)?(?:github\.com|gsap\.com|greensock\.com|threejs\.org|developer\.mozilla\.org|openfontlicense\.org)\b)/gi;
/** Remote files an item loads that are media or data, downloaded into the item. */
const REMOTE_ASSET =
  /(?<!\\)https?:\/\/[a-z0-9.-]+\/[^\s"'<>)`]+?\.(?:mp4|webm|mov|m4a|mp3|wav|png|jpe?g|webp|gif|svg|woff2?|ttf|otf|json)(?=[\s"'<>)`?#]|$)/gi;

type ItemFile = { path: string; target?: string; type?: string; url?: string };

/**
 * Download what one item loads, and point the item at it. Returns whether
 * every file was found, how many were downloaded, the URLs that failed, and
 * the item's files (a bundled GSAP of the served version drops out; a
 * downloaded asset joins).
 */
async function localizeItem(
  folder: string,
  files: ItemFile[],
): Promise<{ complete: boolean; fetched: number; failed: string[]; files: ItemFile[] }> {
  let complete = true;
  let fetched = 0;
  const failed: string[] = [];
  // A bundled copy of the GSAP Valryn serves: loaded from /_valryn/ instead, and dropped.
  const bundledGsap = files.filter((entry) => new RegExp(`(^|/)gsap-${GSAP_VERSION.replace(/\./g, "\\.")}\\.min\\.js$`).test(entry.path));
  for (const entry of bundledGsap) await rm(path.join(folder, entry.path), { force: true });
  files = files.filter((entry) => !bundledGsap.includes(entry));
  const texts: Array<{ file: string; target: string; text: string }> = [];
  for (const entry of files) {
    const file = path.join(folder, entry.path);
    if (!(await exists(file))) {
      if (entry.url && !LEFT_TO_FILLERS.test(entry.path) && (await fetchTo(entry.url, file))) fetched++;
      else {
        complete = false;
        failed.push(entry.url ?? entry.path);
      }
    }
    if (!TEXT.test(entry.path) || !(await exists(file))) continue;
    let text = defangComments(await readFile(file, "utf8"))
      .replace(DOC_LINK, "")
      // A Google Fonts stylesheet built at run time loads Valryn's fonts instead, which name the same families.
      .replace(/https:\/\/fonts\.googleapis\.com\/css2?\?family=/g, "/_valryn/fonts/fonts.css?family=");
    for (const gsap of bundledGsap)
      text = text.replace(
        new RegExp(`(["'])[^"']*${path.posix.basename(gsap.path).replace(/\./g, "\\.")}\\1`, "g"),
        "$1/_valryn/gsap.min.js$1",
      );
    texts.push({ file, target: entry.target ?? entry.path, text });
  }
  const imports: Record<string, string> = {};
  for (const { text } of texts) {
    for (const block of text.matchAll(/<script\s+type=["']importmap["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        Object.assign(imports, JSON.parse(block[1]).imports ?? {});
      } catch {
        /* Not JSON: left as it is. */
      }
    }
  }
  // Every CDN file the item names, every module it imports by a bare name, and whatever those import in turn.
  const queue: string[] = [];
  for (const { text } of texts) {
    for (const url of text.match(CDN_URL) ?? []) queue.push(url.replace(/[`.,;]+$/, ""));
    for (const block of text.matchAll(/<script\b[^>]*type=["']module["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      for (const specifier of importsOf(block[1])) {
        const target = mapped(specifier, imports);
        if (target) queue.push(target);
      }
    }
  }
  const seen = new Set<string>();
  while (queue.length) {
    const url = queue.shift()!;
    // An import map may point at the item's own files (./assets/...): those are vendored with it.
    if (seen.has(url) || !/^https:\/\//.test(url) || !CDN_HOSTS.includes(new URL(url).host)) continue;
    seen.add(url);
    if (url.endsWith("/")) {
      // A folder: Draco's decoder, fetched by name at run time, or an import-map prefix whose modules are queued by name.
      if (/\/draco\//.test(url)) for (const name of DRACO_FILES) queue.push(url + name);
      continue;
    }
    const file = localPath(new URL(url));
    const had = await exists(file);
    if (!(await fetchTo(url, file))) {
      complete = false;
      failed.push(url);
      continue;
    }
    if (!had) fetched++;
    if (!/(\.m?js|\/\+esm)$/.test(url)) continue;
    const code = await readFile(file, "utf8");
    // A bundled module imports the others by their path on the CDN, which here is Valryn's copy.
    const local = code.replace(
      /(["'])(\/npm\/[^"']+\/\+esm)\1/g,
      (_, quote, found) => `${quote}/_valryn/lib/cdn/${new URL(url).host}${served(found)}${quote}`,
    );
    if (local !== code) await writeFile(file, local);
    for (const named of importsOf(local)) {
      const specifier = original(named);
      if (specifier !== named) {
        queue.push(specifier);
        continue;
      }
      const target = specifier.startsWith(".") || specifier.startsWith("/") ? new URL(specifier, url).href : mapped(specifier, imports);
      if (target) queue.push(target);
    }
  }
  for (const entry of texts) {
    let local = dropLocalIntegrity(entry.text.replace(CDN_URL, (url) => served(`/_valryn/lib/cdn/${url.slice("https://".length)}`)));
    // Media and data from anywhere else are the item's own: downloaded into assets/remote/, referenced from where this file lands.
    for (const url of new Set(local.match(REMOTE_ASSET) ?? [])) {
      const name = path.posix.basename(new URL(url).pathname).replace(/[^a-zA-Z0-9._-]/g, "_");
      const relative = `assets/remote/${name}`;
      if (!(await fetchTo(url, path.join(folder, ...relative.split("/"))))) {
        complete = false;
        failed.push(url);
        continue;
      }
      if (!files.some((file) => file.path === relative)) {
        files.push({ path: relative, target: relative, type: "hyperframes:asset" });
        fetched++;
      }
      local = local.split(url).join(path.posix.relative(path.posix.dirname(entry.target), relative));
    }
    if (local !== (await readFile(entry.file, "utf8"))) await writeFile(entry.file, local);
  }
  return { complete, fetched, failed, files };
}

/** Localize every vendored item that needs the network; mark those that no longer do offline. */
export async function localize(catalogDir: string, dirs: Record<string, string>): Promise<void> {
  const registry = JSON.parse(await readFile(path.join(catalogDir, "registry.json"), "utf8"));
  const freed: string[] = [];
  const still: string[] = [];
  let fetched = 0;
  for (const entry of registry.items as Array<{ name: string; type: string }>) {
    const folder = path.join(catalogDir, dirs[entry.type], entry.name);
    const metaFile = path.join(folder, "registry-item.json");
    const item = JSON.parse(await readFile(metaFile, "utf8"));
    if (item.valryn?.offline !== false) continue;
    const result = await localizeItem(folder, item.files ?? []);
    fetched += result.fetched;
    item.files = result.files;
    const remote = new Set<string>();
    for (const file of item.files ?? []) {
      if (!TEXT.test(file.path)) continue;
      for (const match of (await readFile(path.join(folder, file.path), "utf8").catch(() => "")).match(REMOTE_REFERENCE) ?? [])
        remote.add(match);
    }
    item.valryn = { ...item.valryn, remote: [...remote].slice(0, 20) };
    if (result.complete && !remote.size) {
      item.valryn.offline = true;
      freed.push(entry.name);
    } else still.push(`${entry.name} (${[...remote, ...result.failed.map((url) => `failed ${url}`)].slice(0, 3).join(", ")})`);
    await writeFile(metaFile, `${JSON.stringify(item, null, 2)}\n`);
  }
  console.log(
    `${fetched} files downloaded into motion/lib/cdn/. ${freed.length} items now render offline${freed.length ? `: ${freed.join(", ")}` : ""}.`,
  );
  if (still.length) console.log(`Still needing the network:\n${still.join("\n")}`);
}
