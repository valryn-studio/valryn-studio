import { copyFile, cp, mkdir } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/*
  What a composition may load from the install, at /_valryn/ in every render:
  GSAP and its plugins (the install's own `gsap` package, every plugin free
  since 3.13), the vendored fonts (motion/fonts/, npm run motion:fonts) with
  their stylesheet at /_valryn/fonts/fonts.css, and the vendored libraries and
  map data (motion/lib/, npm run motion:libs), and Valryn's own helpers
  (MOTION_KIT: surface.js maps flat content onto a surface in a photo, in
  perspective). Nothing else is served.
*/

const GSAP_DIST = path.resolve(process.cwd(), 'node_modules', 'gsap', 'dist');
export const MOTION_FONTS_DIR = path.resolve(process.cwd(), 'motion', 'fonts');
export const MOTION_LIB_DIR = path.resolve(process.cwd(), 'motion', 'lib');
/** Valryn's own composition helpers, served at /_valryn/<file>. */
export const MOTION_KIT = [path.resolve(process.cwd(), 'motion', 'valryn', 'surface.js')];

/**
 * Libraries and map data served at /_valryn/lib/<name>/<file> (motion/lib/,
 * npm run motion:libs), pinned. `cdn` matches the jsDelivr URLs catalog items
 * name for a file, which vendoring rewrites to the served path.
 */
export const LIBRARIES: Array<{ name: string; version: string; use: string; license: string; files: string[]; cdn: Array<[RegExp, string]> }> = [
  { name: 'd3', version: '7.9.2', use: 'drawing with data: scales, shapes, map projections (d3.geoMercator...)', license: 'LICENSE', files: ['dist/d3.min.js'],
    cdn: [[/https:\/\/cdn\.jsdelivr\.net\/npm\/d3@7[\d.]*\/dist\/d3\.min\.js/g, 'dist/d3.min.js']] },
  { name: 'topojson-client', version: '3.1.0', use: 'turns the atlases below into shapes d3 draws (topojson.feature)', license: 'LICENSE', files: ['dist/topojson-client.min.js'],
    cdn: [[/https:\/\/cdn\.jsdelivr\.net\/npm\/topojson-client@3[\d.]*\/dist\/topojson-client\.min\.js/g, 'dist/topojson-client.min.js']] },
  { name: 'world-atlas', version: '2.0.2', use: 'every country, Natural Earth (public domain): countries-110m (world), countries-50m (a region)', license: 'LICENSE', files: ['countries-110m.json', 'countries-50m.json'],
    cdn: [[/https:\/\/cdn\.jsdelivr\.net\/npm\/world-atlas@2[\d.]*\/countries-110m\.json/g, 'countries-110m.json']] },
  { name: 'us-atlas', version: '3.0.1', use: 'US states and nation outline, US Census (public domain)', license: 'LICENSE', files: ['states-10m.json', 'nation-10m.json'],
    cdn: [[/https:\/\/cdn\.jsdelivr\.net\/npm\/us-atlas@3[\d.]*\/states-10m\.json/g, 'states-10m.json']] },
  { name: 'es-atlas', version: '0.6.0', use: "Spain's regions and provinces, IGN (CC BY 4.0: credit \"© Instituto Geográfico Nacional\")", license: 'LICENSE', files: ['es/autonomous_regions.json', 'es/provinces.json'],
    cdn: [[/https:\/\/cdn\.jsdelivr\.net\/npm\/es-atlas@0\.6\.0\/es\/autonomous_regions\.json/g, 'es/autonomous_regions.json']] },
];

/**
 * A file's text without the checksum of any script or stylesheet it loads from
 * /_valryn/: it is of the CDN's file, and the browser refuses Valryn's copy
 * when that is another version.
 */
export function dropLocalIntegrity(text: string): string {
  return text.replace(/<(?:script|link)\b[^>]*["']\/_valryn\/[^>]*>/gi, (tag) => tag.replace(/\s+(?:integrity|crossorigin)=(?:"[^"]*"|'[^']*')/gi, ''));
}

/** A file's text with every catalog CDN reference to a served library pointed at /_valryn/lib/. */
export function relinkLibraries(text: string): string {
  for (const library of LIBRARIES) for (const [pattern, file] of library.cdn) text = text.replace(pattern, `/_valryn/lib/${library.name}/${file}`);
  return dropLocalIntegrity(text);
}

/** The GSAP scripts a composition may load, by file name (gsap.min.js, SplitText.min.js...). */
export function gsapScripts(): string[] {
  try { return readdirSync(GSAP_DIST).filter((name) => name.endsWith('.min.js')).sort(); }
  catch { return []; }
}

/** Copy the runtime into `<root>/_valryn/`, where a composition's /_valryn/ paths resolve when it renders. */
export async function stageRuntime(root: string): Promise<void> {
  const target = path.join(root, '_valryn');
  await mkdir(target, { recursive: true });
  for (const name of gsapScripts()) await copyFile(path.join(GSAP_DIST, name), path.join(target, name));
  for (const file of MOTION_KIT) await copyFile(file, path.join(target, path.basename(file)));
  for (const [from, to] of [[MOTION_FONTS_DIR, 'fonts'], [MOTION_LIB_DIR, 'lib']]) {
    await cp(from, path.join(target, to), { recursive: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
}

export interface MotionFont { family: string; use: string; weights: number[]; styles: string[]; license: string }

/** The font families fonts.css declares (motion/fonts/fonts.json), or none before npm run motion:fonts. */
export function motionFonts(): MotionFont[] {
  try { return JSON.parse(readFileSync(path.join(MOTION_FONTS_DIR, 'fonts.json'), 'utf8')).families; }
  catch { return []; }
}
