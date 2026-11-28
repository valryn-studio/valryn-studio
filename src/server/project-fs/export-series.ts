import { stat } from 'node:fs/promises';
import { resolveProjectPath } from './paths';
import type { ProjectMedia, ScannedProject } from './scan';

/*
  One film's exports. A render of the whole film and a render of one scene
  are different films; each render's delivery copies (`<export>-<preset>.mp4`,
  sidecar `delivery.source`) and the .srt written beside it travel with it.
  Only files Valryn rendered (sidecar role `export`) take part: an imported
  file, an extracted soundtrack and a Tracks zip are never superseded.
*/

const sourceOf = (media: ProjectMedia) => (media.sidecar as { delivery?: { source?: unknown } } | null)?.delivery?.source;
const sceneOf = (media: ProjectMedia) => media.sidecar?.settings?.scene_id;
const madeAt = (media: ProjectMedia) => Date.parse(media.sidecar?.created_at ?? '') || media.modifiedMs;

/**
 * Exports a newer render of the same film replaces: in each film (the whole
 * film, or one scene), every render but the newest. A delivery copy goes with
 * its render and is never listed here; one whose render is gone stands in for it.
 */
export function supersededExports(scan: ScannedProject): ProjectMedia[] {
  const paths = new Set(scan.exports.map((media) => media.path));
  const films = new Map<string, ProjectMedia[]>();
  for (const media of scan.exports) {
    if (media.kind !== 'video' || media.sidecar?.role !== 'export') continue;
    const source = sourceOf(media);
    if (typeof source === 'string' && paths.has(source)) continue;
    const key = typeof sceneOf(media) === 'string' ? `scene:${sceneOf(media)}` : 'film';
    films.set(key, [...films.get(key) ?? [], media]);
  }
  return [...films.values()].flatMap((renders) => renders.sort((a, b) => madeAt(b) - madeAt(a)).slice(1));
}

/**
 * What goes to the Trash with an export: its delivery copies and the .srt
 * files written beside it (film.srt, or film.en.srt per language of a film with
 * tracks), except any the cut shows.
 */
export async function exportCompanions(root: string, scan: ScannedProject, exported: ProjectMedia, cutSubtitles: string[]): Promise<string[]> {
  const copies = scan.exports.filter((media) => sourceOf(media) === exported.path).map((media) => media.path);
  const stem = exported.path.replace(/\.[^./]+$/, '');
  const tracks = (exported.sidecar?.settings as { tracks?: Array<{ language?: string }> } | undefined)?.tracks ?? [];
  const beside: string[] = [];
  for (const srt of [`${stem}.srt`, ...tracks.flatMap((track) => track.language ? [`${stem}.${track.language}.srt`] : [])]) {
    if (!cutSubtitles.includes(srt) && await resolveProjectPath(root, srt).then(stat).then((info) => info.isFile(), () => false)) beside.push(srt);
  }
  return [...copies, ...beside];
}
