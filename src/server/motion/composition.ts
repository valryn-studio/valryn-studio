import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveNewProjectPath, resolveProjectPath } from '../project-fs/paths';
import { hashFileAsync } from '../media/file-hash';
import { MEDIA_EXTENSIONS } from '../project-fs/format';
import { currentTake, scanProject } from '../project-fs/scan';
import { catalog, catalogItem, primaryFile, wiringSnippet, type CatalogItem } from './catalog';
import { motionFonts } from './runtime';

/*
  A motion graphic's composition: a folder with an index.html (and
  compositions/, assets/) that the film agent writes or fills from the
  catalog, in `cut/motion/<name>/` (titles and overlays across the film) or a
  shot's `motion/<name>/` (a whole-shot graphic). Valryn renders it in a
  sandbox (queue/media/motion.ts); before that it checks every file:
  - no remote reference: anything http(s):// or protocol-relative (other than
    an SVG namespace) is refused, because rendering never touches the network;
  - every relative reference stays inside the project.
  Files the composition reads from elsewhere in the project are listed so the
  renderer can stage them at their own paths. `takes/current` in a shot's
  folder names the shot's current take, whichever that is when it renders.
*/

const COMPOSITION = /^(cut\/motion\/[a-z0-9][a-z0-9-]*|scenes\/[^/]+\/shots\/[^/]+\/motion\/[a-z0-9][a-z0-9-]*)$/;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

/** A composition folder path, checked against where compositions may live. */
export function compositionPath(relative: string): string {
  const clean = relative.replace(/\/+$/, '');
  if (!COMPOSITION.test(clean)) throw fail(400, `${relative} is not a composition folder: use cut/motion/<name>/ or scenes/<scene>/shots/<shot>/motion/<name>/ (lowercase name, digits and dashes).`);
  return clean;
}

/** The shot a composition belongs to, as its folder: scenes/<scene>/shots/<shot>, or null for one in cut/motion/. */
export function compositionShot(composition: string): string | null {
  return /^(scenes\/[^/]+\/shots\/[^/]+)\/motion\//.exec(composition)?.[1] ?? null;
}

const TEXT = /\.(html?|css|js|mjs|json|svg)$/i;
// A `//` after a backslash is the end of an escaped regex literal (`/https?:\/\//i`), not a link.
const REMOTE = /(?<!\\)(?:https?:)?\/\/(?!www\.w3\.org\/)[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/[^\s"'<>)`]*)?/gi;
const REFERENCES = [
  /\b(?:src|href|data-composition-src|poster)\s*=\s*["']([^"']+)["']/gi,
  /url\(\s*["']?([^"')]+)["']?\s*\)/gi,
  /@import\s+["']([^"']+)["']/gi,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gi,
  /\bfrom\s+["']([^"']+)["']/gi,
];

export interface CompositionFile { path: string; sha256: string }
export interface CompositionScan {
  /** Every file in the composition folder, project-relative, with its hash. */
  files: CompositionFile[];
  /** Project files outside the folder that the composition reads, with their hashes. */
  external: CompositionFile[];
  /** Each place a file of the folder names a project file outside it, as written, and the file it leads to. */
  references: Array<{ file: string; raw: string; path: string }>;
  problems: Array<{ file: string; line: number; message: string }>;
}

async function walk(root: string, folder: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, folder), { withFileTypes: true }).catch(() => [])) {
    if (entry.name.startsWith('.')) continue;
    const relative = `${folder}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await walk(root, relative));
    else if (entry.isFile()) out.push(relative);
  }
  return out.sort();
}

/**
 * What a composition is made of, for variety from film to film: the catalog
 * items in it (by the files add_motion_item copied) and the Valryn fonts its
 * HTML and CSS name (a copied item's own fonts included).
 */
export async function compositionUsage(root: string, folder: string): Promise<{ catalog_items: string[]; fonts: string[] }> {
  const names = await walk(root, folder);
  const files = new Set(names);
  const catalog_items = catalog().filter((item) => {
    const primary = primaryFile(item);
    if (primary === null || !files.has(`${folder}/${primary.target}`)) return false;
    // Every composition has an index.html: an item that is one is known by the rest of its files.
    return primary.target !== 'index.html' || (item.files.length > 1 && item.files.every((file) => files.has(`${folder}/${file.target}`)));
  }).map((item) => item.name);
  const declared: string[] = [];
  for (const name of names.filter((file) => /\.(html?|css)$/i.test(file))) {
    const text = await readFile(path.join(root, name), 'utf8').catch(() => '');
    for (const match of text.matchAll(/font(?:-family)?\s*:([^;{}<]*)/gi)) declared.push(match[1].toLowerCase());
  }
  const fonts = motionFonts().map((font) => font.family).filter((family) => declared.some((value) => value.includes(family.toLowerCase())));
  return { catalog_items, fonts };
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** A file's SHA-256 read as a stream; a file that cannot be read is an error, as a whole read's would be. */
async function streamedSha(file: string): Promise<string> {
  const digest = await hashFileAsync(file);
  if (!digest) throw new Error(`${file} could not be read.`);
  return digest;
}

/** Check a composition's files and hash everything it reads. Nothing is fetched or run. */
export async function scanComposition(root: string, composition: string): Promise<CompositionScan> {
  const folder = compositionPath(composition);
  const absolute = await resolveProjectPath(root, folder).catch(() => { throw fail(404, `${folder} is not a folder in this project.`); });
  if (!(await stat(absolute)).isDirectory()) throw fail(400, `${folder} is not a folder.`);
  const names = await walk(root, folder);
  if (!names.includes(`${folder}/index.html`)) throw fail(400, `${folder} has no index.html.`);
  const files: CompositionFile[] = [];
  const external = new Map<string, CompositionFile>();
  const references: CompositionScan['references'] = [];
  const takes = new Map<string, string | null>();
  const problems: CompositionScan['problems'] = [];
  for (const name of names) {
    // Only text is read whole, to scan it; media is hashed as a stream, so a video the composition holds costs no memory.
    if (!TEXT.test(name)) {
      files.push({ path: name, sha256: await streamedSha(path.join(root, name)) });
      continue;
    }
    const bytes = await readFile(path.join(root, name));
    files.push({ path: name, sha256: sha(bytes) });
    const text = bytes.toString('utf8');
    const lineOf = (index: number) => text.slice(0, index).split('\n').length;
    for (const match of text.matchAll(REMOTE)) {
      // A comment's prose and `//` comments are not references, but a URL anywhere could be fetched: refused all the same.
      problems.push({ file: name, line: lineOf(match.index ?? 0), message: `Remote reference ${match[0].slice(0, 80)}: compositions render without network. Vendor the file into the composition or use the install's runtime (/_valryn/gsap.min.js).` });
    }
    for (const pattern of REFERENCES) {
      for (const match of text.matchAll(pattern)) {
        const reference = match[1].trim();
        if (!reference || /^(data:|blob:|#|about:|javascript:|\/_valryn\/)/i.test(reference) || /^(?:https?:)?\/\//i.test(reference) || reference.includes('${')) continue;
        if (reference.startsWith('/')) { problems.push({ file: name, line: lineOf(match.index ?? 0), message: `${reference} is an absolute path; reference files relative to this file.` }); continue; }
        let target = path.posix.normalize(path.posix.join(path.posix.dirname(name), reference.split(/[?#]/)[0]));
        if (target.startsWith('..')) { problems.push({ file: name, line: lineOf(match.index ?? 0), message: `${reference} leaves the project folder. ${rootFrom(name)}` }); continue; }
        if (target.startsWith(`${folder}/`)) continue;
        const named = CURRENT_TAKE.exec(target);
        if (named) {
          if (!takes.has(named[1])) takes.set(named[1], await cardTake(root, named[1]));
          const take = takes.get(named[1]);
          if (!take) { problems.push({ file: name, line: lineOf(match.index ?? 0), message: `${reference} is the current take of ${named[1]}, which has none to play.` }); continue; }
          target = take;
        }
        references.push({ file: name, raw: match[1], path: target });
        try {
          external.set(target, { path: target, sha256: await streamedSha(await resolveProjectPath(root, target)) });
        } catch {
          problems.push({ file: name, line: lineOf(match.index ?? 0), message: `${reference} is not a file in this project: it leads to ${target}. ${rootFrom(name)}` });
        }
      }
    }
  }
  return { files, external: [...external.values()], references, problems };
}

/** `takes/current` (with any extension) in a shot's folder: its current take. */
const CURRENT_TAKE = /^(scenes\/[^/]+\/shots\/[^/]+)\/takes\/current(?:\.[a-z0-9]+)?$/i;

/** The take a card plays as a shot's current one: never a motion render of that shot's own, which would play itself. */
async function cardTake(root: string, shotPath: string): Promise<string | null> {
  const shot = (await scanProject(root)).scenes.flatMap((scene) => scene.shots).find((entry) => entry.path === shotPath);
  if (!shot) return null;
  return currentTake({ ...shot, media: shot.media.filter((item) => (item.sidecar as { model?: string } | null)?.model !== 'hyperframes') })?.path ?? null;
}

/** A composition file's text with each reference to a project file pointed at where the render stages it. */
export function stagedText(text: string, file: string, scan: CompositionScan, staged: (projectPath: string) => string): string {
  const from = path.posix.dirname(staged(file)) || '.';
  let out = text;
  for (const { raw, path: target } of new Map(scan.references.filter((entry) => entry.file === file).map((entry) => [entry.raw, entry])).values()) {
    const moved = path.posix.relative(from, staged(target)) + (/[?#].*$/.exec(raw)?.[0] ?? '');
    const pattern = new RegExp(`(["'(]\\s*)${raw.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s*["')])`, 'g');
    out = out.replace(pattern, (_match, before: string) => before + moved);
  }
  return out;
}

/** Whether a render was made from other files than the composition reads now (a newer take, say). Null when it did not record them. */
export function renderIsStale(render: Pick<CompositionRender, 'references'>, scan: CompositionScan): boolean | null {
  if (!render.references.length) return null;
  const key = (file: CompositionFile) => `${file.path} ${file.sha256}`;
  const made = new Set(render.references.map(key));
  const now = [...scan.files, ...scan.external].map(key);
  return now.length !== made.size || now.some((entry) => !made.has(entry));
}

/** How a file in a composition reaches project media, for a refusal: the project root as a run of `../`. */
function rootFrom(file: string): string {
  const up = '../'.repeat(path.posix.dirname(file).split('/').length);
  return `From ${file} the project root is ${up}, so a project file such as unassigned/videos/home.mp4 is ${up}unassigned/videos/home.mp4.`;
}

/** One hash of everything a render reads and how it renders: an unchanged composition renders to the same file. */
export function compositionHash(scan: CompositionScan, settings: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([scan.files, scan.external, settings])).digest('hex');
}

/** A host index.html for a new composition: the frame size and length, with a block wired into it when one is given. */
function hostIndex(name: string, width: number, height: number, duration: number, wired: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${width}, height=${height}" />
    <title>${name}</title>
    <script src="/_valryn/gsap.min.js"></script>
    <link rel="stylesheet" href="/_valryn/fonts/fonts.css" />
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { margin: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: transparent; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${duration}" data-width="${width}" data-height="${height}">
      ${wired}
    </div>
    <script>
      window.__timelines = window.__timelines || {};
      window.__timelines["main"] = gsap.timeline({ paused: true });
    </script>
  </body>
</html>
`;
}

/**
 * A block drawn at another size than the frame, wired in a box that scales it
 * to fit the frame whole and centres it. HyperFrames lays a sub-composition out
 * at its own data-width/data-height and never scales it, so a 1920x1080 block
 * in a 1344x768 frame would otherwise show only its top-left corner.
 */
export function fittedBlock(snippet: string, block: { width: number | null; height: number | null }, frame: { width: number; height: number }): string {
  if (!block.width || !block.height || (block.width === frame.width && block.height === frame.height)) return snippet;
  const scale = Math.min(frame.width / block.width, frame.height / block.height);
  const round = (value: number) => Math.round(value * 10_000) / 10_000;
  const left = round((frame.width - block.width * scale) / 2);
  const top = round((frame.height - block.height * scale) / 2);
  return `<div class="block-fit" style="position: absolute; left: ${left}px; top: ${top}px; width: ${block.width}px; height: ${block.height}px; transform: scale(${round(scale)}); transform-origin: 0 0">
        ${snippet}
      </div>`;
}

/**
 * Copy a catalog item's files into a composition, as `hyperframes add` does,
 * offline from the vendored snapshot. Never overwrites a file: any target that
 * exists refuses the whole copy. A new composition gets an index.html at the
 * project's frame size with the item wired in when it is mountable; otherwise
 * the snippet to wire is returned. An item that brings its own index.html (an
 * example) becomes a new composition as it is. `photo` and `video` point an
 * item's photo slot (photo-move) or video slot (a talking-head template) at a
 * project file.
 */
export async function addMotionItem(root: string, options: { composition: string; item: string; frame: { width: number; height: number }; variables?: Record<string, unknown>; photo?: string; video?: string }) {
  const folder = compositionPath(options.composition);
  const item: CatalogItem | null = catalogItem(options.item);
  if (!item) throw fail(404, `${options.item} is not in the catalog. Search it with search_motion_catalog.`);
  if (!item.offline) throw fail(400, `${options.item} needs files from the network, so it cannot render in Valryn.`);
  const fills: Array<{ slot: string; file: string }> = [];
  for (const [kind, file, slot] of [['image', options.photo, item.photo_slot], ['video', options.video, item.video_slot]] as const) {
    if (file === undefined) continue;
    if (!slot) throw fail(400, `${item.name} shows no ${kind === 'image' ? 'photo' : 'video'}; leave ${kind === 'image' ? 'photo' : 'video'} out.`);
    if (MEDIA_EXTENSIONS[path.extname(file).toLowerCase()] !== kind) throw fail(400, `${file} is not ${kind === 'image' ? 'an image' : 'a video'}.`);
    if (!(await stat(await resolveProjectPath(root, file).catch(() => '')).catch(() => null))?.isFile()) throw fail(400, `${file} is not a file in this project.`);
    fills.push({ slot, file });
  }
  const absolute = await resolveNewProjectPath(root, folder);
  const isNew = !(await stat(path.join(absolute, 'index.html')).catch(() => null));
  const targets = item.files.map((file) => ({ from: path.join(item.dir, file.path), to: `${folder}/${file.target}` }));
  const bringsIndex = targets.some((target) => target.to === `${folder}/index.html`);
  if (bringsIndex && !isNew) throw fail(400, `${item.name} brings its own index.html; add it to a new composition of its own.`);
  for (const target of targets) {
    if (await stat(await resolveNewProjectPath(root, target.to)).catch(() => null)) throw fail(409, `${target.to} already exists; nothing was copied.`);
  }
  for (const target of targets) {
    const destination = await resolveNewProjectPath(root, target.to);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(target.from, destination, constants.COPYFILE_EXCL);
  }
  const primary = primaryFile(item);
  // An item drawn at no size of its own (photo-move) fills the frame: its copied root takes the project's frame size.
  if (!item.width && primary?.type === 'hyperframes:composition') {
    const file = await resolveNewProjectPath(root, `${folder}/${primary.target}`);
    const html = await readFile(file, 'utf8');
    const sized = html.replace(/(<[^>]*\bdata-composition-id="[^"]*")(?![^>]*\bdata-width=)/, `$1 data-width="${options.frame.width}" data-height="${options.frame.height}"`);
    if (sized !== html) await writeFile(file, sized);
  }
  // Each slot, in every copied page that names it, becomes the project file relative to that page.
  for (const target of targets.filter((entry) => /\.html?$/i.test(entry.to))) {
    if (!fills.length) break;
    const file = await resolveNewProjectPath(root, target.to);
    const html = await readFile(file, 'utf8');
    const filled = fills.reduce((text, fill) => text.split(fill.slot).join(path.posix.relative(path.posix.dirname(target.to), fill.file)), html);
    if (filled !== html) await writeFile(file, filled);
  }
  const snippet = wiringSnippet(item, primary?.target ?? '', options.variables);
  let wired = false;
  if (bringsIndex) wired = true;
  else if (isNew) {
    const duration = item.duration_s ?? 5;
    await writeFile(path.join(absolute, 'index.html'), hostIndex(path.posix.basename(folder), options.frame.width, options.frame.height, duration, item.mountable ? fittedBlock(snippet, item, options.frame) : `<!-- ${snippet} -->`), { flag: 'wx' });
    wired = item.mountable;
  }
  return { composition: folder, copied: targets.map((target) => target.to), index_created: isNew, wired, snippet, variables: item.variables };
}

/** A project's composition folders: cut/motion/<name> and each shot's motion/<name>. */
export async function compositionFolders(root: string): Promise<string[]> {
  const scan = await scanProject(root);
  const children = async (folder: string) => (await readdir(await resolveNewProjectPath(root, folder), { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory()).map((entry) => `${folder}/${entry.name}`);
  return [...await children('cut/motion'), ...(await Promise.all(scan.scenes.flatMap((scene) => scene.shots).map((shot) => children(`${shot.path}/motion`)))).flat()];
}

export interface CompositionRender { path: string; composition: string; target: string | null; created_at: string | null; modifiedMs: number; references: CompositionFile[] }

/** Every render landed from a composition, in cut/overlays/ and shots' takes/, found by its HyperFrames sidecar. */
export async function compositionRenders(root: string): Promise<CompositionRender[]> {
  const renders: CompositionRender[] = [];
  const collect = async (folder: string) => {
    const dir = await resolveNewProjectPath(root, folder);
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const sidecar = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
        if (sidecar.model !== 'hyperframes') continue;
        const media = names.find((file) => file.startsWith(name.replace(/\.json$/, '.')) && !file.endsWith('.json'));
        if (media) renders.push({ path: `${folder}/${media}`, composition: sidecar.settings?.source ?? sidecar.parent, target: sidecar.settings?.target ?? null,
          created_at: sidecar.created_at ?? null, references: Array.isArray(sidecar.references) ? sidecar.references.filter((entry: CompositionFile) => entry?.path && entry.sha256) : [], modifiedMs: (await stat(path.join(dir, media))).mtimeMs });
      } catch { /* Not a sidecar. */ }
    }
  };
  await collect('cut/overlays');
  for (const shot of (await scanProject(root)).scenes.flatMap((scene) => scene.shots)) await collect(`${shot.path}/takes`);
  return renders;
}
