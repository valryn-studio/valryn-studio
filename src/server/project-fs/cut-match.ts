import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gradeLut } from '../media/grade';
import { findLook, LOOKS } from '../media/looks';
import { fitGrade, frameStats, sampleFrame, sceneTarget } from '../media/match';
import { resolveCut, type Timeline, type TimelineItem } from './cut';
import { setMatchedGrades } from './cut-edit';
import type { CutGrade } from './format';
import { resolveNewProjectPath, resolveProjectPath } from './paths';
import { ffmpegPath } from "../media/ffmpeg";

/*
  The cut's colour helpers: Match clips (each scene's clips brought to look
  shot together, media/match.ts) and the look tiles the Inspector chooses
  from (one small frame through each built-in look).
*/

const run = promisify(execFile);

type Picture = TimelineItem & { path: string };
const isPicture = (item: TimelineItem): item is Picture => item.kind !== 'title' && !!item.path;
/** A picture item's own grade, if it has one. */
const gradeOf = (item: Picture) => ('grade' in item.edit ? item.edit.grade : undefined);
/** Where in its source an item's middle plays; null for a still. */
const middleOf = (item: Picture) => (item.kind === 'shot' ? (('in_s' in item.edit ? item.edit.in_s : undefined) ?? 0) + item.duration_s / 2 : null);

export interface MatchResult {
  matched: Array<{ item_id: string; label: string; scene_id: string | null; grade: CutGrade | null }>;
  skipped: Array<{ item_id: string; label: string; reason: string }>;
  /** How many items were skipped for each reason, so a long skipped list is not missed. */
  skipped_by_reason?: Record<string, number>;
}

function summarize(result: MatchResult): MatchResult {
  if (!result.skipped.length) return result;
  const counts: Record<string, number> = {};
  for (const entry of result.skipped) counts[entry.reason] = (counts[entry.reason] ?? 0) + 1;
  return { ...result, skipped_by_reason: counts };
}

/**
 * Match every scene's clips (or only `sceneIds`): a clip whose own grade was
 * set by hand or by the agent is left alone and listed; a clip graded by an
 * earlier match is matched again; a clip that would need a slider's whole
 * range (a close-up, a different subject) is left as shot and listed. A
 * scene with one clip has nothing to match.
 */
export async function matchClips(root: string, projectId: string, sceneIds?: string[], base?: string): Promise<MatchResult & { base: string }> {
  const timeline = await resolveCut(root);
  const result: MatchResult = { matched: [], skipped: [] };
  const scenes = new Map<string, Picture[]>();
  for (const item of timeline.items.filter(isPicture)) {
    if (sceneIds?.length && !sceneIds.includes(item.scene_id ?? '')) continue;
    const own = gradeOf(item);
    if (own && !own.match) { result.skipped.push({ item_id: item.item_id, label: item.label, reason: 'has its own grade' }); continue; }
    const key = item.scene_id ?? '';
    scenes.set(key, [...(scenes.get(key) ?? []), item]);
  }
  const grades: Array<{ item_id: string; grade: CutGrade | null }> = [];
  for (const [scene, items] of scenes) {
    if (items.length < 2) {
      for (const item of items) result.skipped.push({ item_id: item.item_id, label: item.label, reason: 'only clip in its scene' });
      continue;
    }
    const frames: Array<{ item: Picture; pixels: Awaited<ReturnType<typeof sampleFrame>> }> = [];
    for (const item of items) {
      try { frames.push({ item, pixels: await sampleFrame(await resolveProjectPath(root, item.path), middleOf(item)) }); }
      catch { result.skipped.push({ item_id: item.item_id, label: item.label, reason: 'no frame could be read' }); }
    }
    const target = sceneTarget(frames.map((frame) => frameStats(frame.pixels)));
    for (const { item, pixels } of frames) {
      const { grade: fitted, limited } = fitGrade(pixels, target);
      if (limited) {
        result.skipped.push({ item_id: item.item_id, label: item.label, reason: 'too different from its scene to match safely' });
        // A grade an earlier match wrote is cleared, so the clip shows as shot.
        if (gradeOf(item)?.match) grades.push({ item_id: item.item_id, grade: null });
        continue;
      }
      const grade: CutGrade | null = Object.keys(fitted).length ? { ...fitted, match: true, matched_on: item.path } as CutGrade : null;
      grades.push({ item_id: item.item_id, grade });
      result.matched.push({ item_id: item.item_id, label: item.label, scene_id: scene || null, grade });
    }
  }
  if (!grades.length) return { ...summarize(result), base: base ?? '' };
  const written = await setMatchedGrades(root, projectId, grades, base);
  return { ...summarize(result), base: written.base };
}

/**
 * One small frame of `itemId` (else the first picture) as it is and through
 * each built-in look, as JPEGs in .valryn/previews/ (disposable), kept by what
 * went into them so choosing again is instant.
 */
export async function previewLooks(root: string, itemId?: string, timeline?: Timeline) {
  const cut = timeline ?? await resolveCut(root);
  const pictures = cut.items.filter(isPicture);
  const item = (itemId && pictures.find((entry) => entry.item_id === itemId)) || pictures[0];
  if (!item) throw Object.assign(new Error('Nothing to preview yet: no shot has a take.'), { status: 400 });
  const source = await resolveProjectPath(root, item.path);
  const info = await stat(source);
  const at = middleOf(item);
  const key = createHash('sha256').update(JSON.stringify([item.path, info.size, info.mtimeMs, at, LOOKS])).digest('hex').slice(0, 16);
  const relative = `.valryn/previews/looks-${key}`;
  const dir = await resolveNewProjectPath(root, relative);
  const tiles = [{ look: null as string | null, label: 'None' }, ...LOOKS.map((look) => ({ look: look.id as string | null, label: look.label }))];
  const done = await Promise.all(tiles.map((tile) => stat(path.join(dir, `${tile.look ?? 'none'}.jpg`)).then(() => true, () => false)));
  if (done.some((ready) => !ready)) {
    await mkdir(dir, { recursive: true });
    const frame = path.join(dir, 'none.jpg');
    await run(ffmpegPath(), ['-v', 'error', '-y', ...(at === null ? [] : ['-ss', String(at)]), '-i', source, '-frames:v', '1',
      '-vf', 'scale=-2:160', '-q:v', '4', frame], { timeout: 60_000 });
    for (const tile of tiles) {
      if (!tile.look || !findLook(tile.look)) continue;
      const lut = await gradeLut([{ look: tile.look }], async (file) => readFile(await resolveProjectPath(root, file), 'utf8'));
      // FFmpeg reads the LUT from its own folder by plain name, so its path needs no filter escaping.
      await run(ffmpegPath(), ['-v', 'error', '-y', '-i', frame, '-vf', `lut3d=file=${path.basename(lut!.file)}:interp=tetrahedral`, '-q:v', '4',
        path.join(dir, `${tile.look}.jpg`)], { cwd: path.dirname(lut!.file), timeout: 60_000 });
    }
  }
  return { item_id: item.item_id, label: item.label, tiles: tiles.map((tile) => ({ ...tile, path: `${relative}/${tile.look ?? 'none'}.jpg` })) };
}
