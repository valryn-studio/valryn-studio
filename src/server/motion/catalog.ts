import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { sheetColumns } from '../project-fs/media-helpers';
import { notFound } from '../errors';

/*
  The motion catalog: Valryn's own items (motion/valryn/, written by hand in
  the same registry format) and the HyperFrames catalog as the install vendors
  it (motion/catalog/, written by `npm run motion:catalog`, which replaces that
  folder, never fetched by the app). Search is plain text over each item's
  name, title, description and tags, in English as the registries write them,
  ranked by how many of the words an item matches; the registries' jobs,
  family and profile filter it. Items that would need the network are left out.
*/

export const CATALOG_DIR = path.resolve(process.cwd(), 'motion', 'catalog');
export const VALRYN_MOTION_DIR = path.resolve(process.cwd(), 'motion', 'valryn');
const DIRS: Record<string, string> = { 'hyperframes:block': 'blocks', 'hyperframes:component': 'components', 'hyperframes:example': 'examples' };
/** Each registry, Valryn's first, and the prefix its posters are served under at /api/motion/catalog/. */
const SOURCES = [
  { source: 'valryn', dir: VALRYN_MOTION_DIR, prefix: 'valryn/' },
  { source: 'hyperframes', dir: CATALOG_DIR, prefix: '' },
] as const;

/** A catalog file (poster, preview, strip) from its served path, or null when the path leaves the catalog folders. */
export function catalogFile(served: string): string | null {
  const valryn = served.startsWith('valryn/');
  const base = valryn ? VALRYN_MOTION_DIR : CATALOG_DIR;
  const file = path.resolve(base, valryn ? served.slice('valryn/'.length) : served);
  return file.startsWith(base + path.sep) ? file : null;
}

export interface CatalogVariable { id: string; type: string; label?: string; description?: string; default?: unknown; role?: string }
export interface CatalogItem {
  name: string;
  type: 'block' | 'component' | 'example';
  title: string;
  description: string;
  tags: string[];
  /** What the item does for a viewer, as the registry names it (orient, reveal, emphasize, bridge...). */
  jobs: string[];
  family: string | null;
  /** Its feel, as the registry names it (calm, burst, holdable...). */
  profile: string | null;
  width: number | null;
  height: number | null;
  duration_s: number | null;
  variables: CatalogVariable[];
  files: Array<{ path: string; target: string; type: string }>;
  /** Whose item it is: Valryn's own, or the vendored HyperFrames catalog's. */
  source: 'valryn' | 'hyperframes';
  /** The item's folder, absolute. */
  dir: string;
  /** Its poster, preview loop and three-frame strip (npm run motion:previews), as paths under /api/motion/catalog/ (see catalogFile), or null. */
  poster: string | null;
  preview: string | null;
  strip: string | null;
  offline: boolean;
  /** Whether add_motion_item wires it into a new composition: a block, or a component that is a composition of its own. */
  mountable: boolean;
  /** For an item that shows a photo (photo-move): the placeholder path in its primary file that add_motion_item's `photo` replaces. */
  photo_slot: string | null;
  /** For a talking-head template (an example): the placeholder its pages name for the footage, which add_motion_item's `video` replaces. */
  video_slot: string | null;
}

let loaded: CatalogItem[] | null = null;

/** Every catalog item, Valryn's first; read once per process. A name Valryn uses hides the vendored item of that name. */
export function catalog(): CatalogItem[] {
  if (loaded) return loaded;
  const items: CatalogItem[] = [];
  for (const { source, dir, prefix } of SOURCES) {
    let registry: { items: Array<{ name: string; type: string }> };
    try { registry = JSON.parse(readFileSync(path.join(dir, 'registry.json'), 'utf8')); }
    catch { continue; }
    for (const entry of registry.items) {
      if (items.some((item) => item.name === entry.name)) continue;
      const folder = `${DIRS[entry.type]}/${entry.name}`;
      let item: any;
      try { item = JSON.parse(readFileSync(path.join(dir, folder, 'registry-item.json'), 'utf8')); }
      catch { continue; }
      const served = (file: unknown) => (typeof file === 'string' ? `${prefix}${folder}/${file}` : null);
      items.push({
        name: item.name, type: entry.type.replace('hyperframes:', '') as CatalogItem['type'],
        title: item.title ?? item.name, description: item.description ?? '', tags: item.tags ?? [],
        jobs: Array.isArray(item.jobs) ? item.jobs : [], family: typeof item.family === 'string' ? item.family : null, profile: typeof item.profile === 'string' ? item.profile : null,
        width: item.dimensions?.width ?? null, height: item.dimensions?.height ?? null,
        duration_s: typeof item.duration === 'number' ? item.duration : null,
        variables: Array.isArray(item.variables) ? item.variables : [],
        files: (item.files ?? []).map((file: any) => ({ path: file.path, target: file.target ?? file.path, type: file.type })),
        source, dir: path.join(dir, folder),
        poster: served(item.valryn?.poster), preview: served(item.valryn?.preview), strip: served(item.valryn?.strip), offline: item.valryn?.offline !== false,
        mountable: false, photo_slot: typeof item.valryn?.photo_slot === 'string' ? item.valryn.photo_slot : null,
        video_slot: typeof item.valryn?.video_slot === 'string' ? item.valryn.video_slot : null,
      });
      const added = items[items.length - 1];
      // A block is wired as it is; a component only when an element in its file (not a comment) is a composition of its own (HyperFrames' mount contract).
      const primary = primaryFile(added);
      added.mountable = added.type === 'block' || (added.type === 'component' && primary !== null && declaresComposition(path.join(added.dir, primary.path)));
    }
  }
  loaded = items;
  return items;
}

/** Whether an element in this HTML file, outside its comments, carries data-composition-id. */
function declaresComposition(file: string): boolean {
  let html: string;
  try { html = readFileSync(file, 'utf8'); } catch { return false; }
  return /<[a-z][^>]*\sdata-composition-id=/i.test(html.replace(/<!--[\s\S]*?-->/g, ''));
}

/** One item by name. */
export function catalogItem(name: string): CatalogItem | null {
  return catalog().find((item) => item.name === name) ?? null;
}

/** The file of an item a host composition mounts: its snippet, else its composition, else its first file. */
export function primaryFile(item: CatalogItem): CatalogItem['files'][number] | null {
  return item.files.find((file) => file.type === 'hyperframes:snippet') ?? item.files.find((file) => file.type === 'hyperframes:composition') ?? item.files[0] ?? null;
}

export interface CatalogFilter { query?: string; tag?: string; type?: CatalogItem['type']; job?: string; family?: string; profile?: string; mountable?: boolean }
export type CatalogMatch = CatalogItem & { matched: string[] };

/** A query word and its singular, so "titles" finds "title". */
function wordForms(word: string): string[] {
  return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? [word, word.slice(0, -1)] : [word];
}

/**
 * Offline items passing every filter and matching at least one word of the
 * query in any field: those matching the most words first, then by where the
 * words hit (name, title, tags, description). `matched` lists the query words
 * each item matched. Without a query, every item passing the filters.
 */
export function searchCatalog(options: CatalogFilter & { limit?: number }): CatalogMatch[] {
  const words = [...new Set((options.query ?? '').toLowerCase().split(/\s+/).filter(Boolean))];
  const same = (value: string | null, wanted: string) => value?.toLowerCase() === wanted.toLowerCase();
  const scored: Array<{ item: CatalogMatch; score: number }> = [];
  for (const item of catalog()) {
    if (!item.offline) continue;
    if (options.type && item.type !== options.type) continue;
    if (options.tag && !item.tags.some((tag) => same(tag, options.tag!))) continue;
    if (options.job && !item.jobs.some((job) => same(job, options.job!))) continue;
    if (options.family && !same(item.family, options.family)) continue;
    if (options.profile && !same(item.profile, options.profile)) continue;
    if (options.mountable !== undefined && item.mountable !== options.mountable) continue;
    const fields = { name: item.name.toLowerCase(), title: item.title.toLowerCase(), tags: item.tags.join(' ').toLowerCase(), description: item.description.toLowerCase() };
    let score = 0;
    const matched: string[] = [];
    for (const word of words) {
      const hit = Math.max(...wordForms(word).map((form) => (fields.name.includes(form) ? 4 : 0) + (fields.title.includes(form) ? 3 : 0) + (fields.tags.includes(form) ? 2 : 0) + (fields.description.includes(form) ? 1 : 0)));
      if (!hit) continue;
      matched.push(word);
      score += hit;
    }
    if (words.length && !matched.length) continue;
    scored.push({ item: { ...item, matched }, score });
  }
  return scored
    .sort((a, b) => b.item.matched.length - a.item.matched.length || b.score - a.score || a.item.name.localeCompare(b.item.name))
    .slice(0, options.limit ?? Infinity).map((entry) => entry.item);
}

/** How many of these items carry each job, family and profile, most first: the values those filters take. */
export function catalogFacets(items: CatalogItem[]) {
  const count = (values: Array<string | null>) => {
    const counts = new Map<string, number>();
    for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
  };
  return { jobs: count(items.flatMap((item) => item.jobs)), families: count(items.map((item) => item.family)), profiles: count(items.map((item) => item.profile)) };
}

/** A cell on a catalog sheet: one item's strip (npm run motion:previews), three 240x135 frames side by side. */
const CELL_WIDTH = 724;
const CELL_HEIGHT = 135;
const CELL_GAP = 6;

/**
 * The named items as one JPEG grid, left to right, top to bottom in the order
 * given; `cells` names the item in each cell, since the image carries no
 * labels. A cell is the item's strip, three moments of its preview (early,
 * middle, late), or, for an item with only a poster, that poster centred
 * (`frames: 1`). Items with neither take no cell and are listed in `without_poster`.
 */
export async function catalogSheet(names: string[]): Promise<{ data: Buffer | null; width: number; height: number; columns: number; cells: Array<{ name: string; title: string; frames: 1 | 3 }>; without_poster: string[] }> {
  const items = names.map((name) => catalogItem(name));
  const missing = names.filter((_name, index) => !items[index]?.offline);
  if (missing.length) throw notFound(`Not in the offline catalog: ${missing.join(', ')}. Search it with search_motion_catalog.`);
  const found = items as CatalogItem[];
  const shown = found.filter((item) => item.strip || item.poster);
  const without_poster = found.filter((item) => !item.strip && !item.poster).map((item) => item.name);
  if (!shown.length) return { data: null, width: 0, height: 0, columns: 0, cells: [], without_poster };
  const columns = sheetColumns(shown.length, CELL_WIDTH / CELL_HEIGHT);
  const rows = Math.ceil(shown.length / columns);
  const composites = await Promise.all(shown.map(async (item, index) => ({
    input: await sharp(await readFile(catalogFile((item.strip ?? item.poster)!)!)).resize(CELL_WIDTH, CELL_HEIGHT, { fit: 'contain', background: { r: 0, g: 0, b: 0 } }).toBuffer(),
    left: (index % columns) * (CELL_WIDTH + CELL_GAP),
    top: Math.floor(index / columns) * (CELL_HEIGHT + CELL_GAP),
  })));
  const width = columns * CELL_WIDTH + CELL_GAP * (columns - 1);
  const height = rows * CELL_HEIGHT + CELL_GAP * (rows - 1);
  const data = await sharp({ create: { width, height, channels: 3, background: { r: 40, g: 40, b: 40 } } }).composite(composites).jpeg({ quality: 85 }).toBuffer();
  return { data, width, height, columns, cells: shown.map((item) => ({ name: item.name, title: item.title, frames: item.strip ? 3 as const : 1 as const })), without_poster };
}

/** How a block, or a component that is a composition of its own, is wired into a host composition, as `hyperframes add` prints it. */
export function wiringSnippet(item: CatalogItem, target: string, values?: Record<string, unknown>): string {
  if (!item.mountable) return `<!-- ${item.type}: paste from ${target} into your composition -->`;
  const size = item.width && item.height ? ` data-width="${item.width}" data-height="${item.height}"` : '';
  const vars = values && Object.keys(values).length ? ` data-variable-values='${JSON.stringify(values).replace(/'/g, '&#39;')}'` : '';
  return `<div id="${item.name}-block" data-composition-id="${item.name}" data-composition-src="${target}" data-start="0" data-duration="${item.duration_s ?? 5}" data-track-index="0"${size}${vars}></div>`;
}
