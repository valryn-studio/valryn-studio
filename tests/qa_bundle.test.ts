import { afterEach, beforeEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import sharp from 'sharp';
import { buildQaBundle, gridOffsets, sourceTime } from '../src/server/project-fs/qa';

/*
  qa_bundle against real FFmpeg output: it resolves the part of each take the
  cut plays, says when the export is behind the cut and how each cue ends,
  names only paths that exist, and writes nothing outside .valryn/qa/.
*/
const run = promisify(execFile);
let root: string;
const ids = { a: crypto.randomUUID(), b: crypto.randomUUID(), scene: crypto.randomUUID(), music: crypto.randomUUID(), voice: crypto.randomUUID() };
const shot = (folder: string) => join(root, 'scenes', '01-intro', 'shots', folder);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'valryn-qa-'));
  for (const folder of ['01-a', '02-b']) await mkdir(join(shot(folder), 'takes'), { recursive: true });
  await mkdir(join(root, 'cut', 'audio'), { recursive: true });
  await mkdir(join(root, 'exports'), { recursive: true });
  await writeFile(join(root, 'valryn.json'), JSON.stringify({ format: 1, id: crypto.randomUUID(), name: 'QA Film',
    aspect_ratio: '16:9', video_quality: '768p', image_quality: '1080p', style_preset: 'cinematic' }));
  await writeFile(join(root, 'script.md'), '# QA Film\n');
  await writeFile(join(root, 'scenes', '01-intro', 'scene.json'), JSON.stringify({ id: ids.scene, name: 'Intro' }));
  await writeFile(join(shot('01-a'), 'shot.json'), JSON.stringify({ id: ids.a, duration_s: 2, description: 'Dawn', action: 'Red turns blue.' }));
  await writeFile(join(shot('02-b'), 'shot.json'), JSON.stringify({ id: ids.b, duration_s: 2, description: 'Dusk' }));
  // Shot A's take is red for its first second and blue for its second, so a frame says where in the take it was taken.
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=1', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=1',
    '-filter_complex', '[0][1]concat=n=2:v=1:a=0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(shot('01-a'), 'takes', 'take-01.mp4')]);
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=24', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(shot('02-b'), 'takes', 'take-01.mp4')]);
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220', '-t', '10', join(root, 'cut', 'audio', 'music-01.wav')]);
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=660', '-t', '0.8', join(root, 'cut', 'audio', 'speech-01.wav')]);
  // Shot A plays from 1 s, so the film is 1 s of A and 2 s of B.
  await writeFile(join(root, 'cut.json'), JSON.stringify({
    edit: [{ shot: ids.a, in_s: 1 }, { shot: ids.b }],
    cues: [
      { id: ids.music, kind: 'music', path: 'cut/audio/music-01.wav', start_s: 0 },
      { id: ids.voice, kind: 'narration', path: 'cut/audio/speech-01.wav', start_s: 1 },
    ],
  }));
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=24', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(root, 'exports', 'qa-film.mp4')]);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Every file outside .valryn/, with its size and modification time. */
async function projectFiles(folder = root): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const full = join(folder, entry.name);
    if (entry.name === '.valryn') continue;
    if (entry.isDirectory()) out.push(...await projectFiles(full));
    else { const info = await stat(full); out.push(`${relative(root, full)} ${info.size} ${info.mtimeMs}`); }
  }
  return out.sort();
}

async function meanColour(file: string) {
  const { channels } = await sharp(file).stats();
  return { r: channels[0].mean, b: channels[2].mean };
}

// Each bundle runs ffmpeg over every item; under a full parallel run that outlasts the default 5 s.
test('a bundle grids the part of each take the cut plays, names only paths that exist, and writes only under .valryn/qa', async () => {
  const before = await projectFiles();
  const bundle = await buildQaBundle(root);
  expect(await projectFiles()).toEqual(before);
  expect(bundle.bundle_path).toMatch(/^\.valryn\/qa\/[\d-]+$/);
  expect(bundle.missing_paths).toEqual([]);
  expect(bundle.items.map((item) => [item.path, item.film_start_s, item.film_end_s])).toEqual([
    ['scenes/01-intro/shots/01-a/takes/take-01.mp4', 0, 1], ['scenes/01-intro/shots/02-b/takes/take-01.mp4', 1, 3],
  ]);
  const [a] = bundle.items as Array<Record<string, any>>;
  expect(a).toMatchObject({ in_s: 1, plays_current_take: true, shot: { action: 'Red turns blue.' } });
  // The take's first second is red and is trimmed off: the in frame and the grid show blue.
  const inFrame = await meanColour(join(root, a.in_frame_path));
  expect(inFrame.b).toBeGreaterThan(inFrame.r);
  const grid = await meanColour(join(root, a.grid_path));
  expect(grid.b).toBeGreaterThan(grid.r);
  expect(a.grid.every((cell: { take_s: number }) => cell.take_s >= 1)).toBe(true);
  expect((await stat(join(root, a.export_clip_path))).size).toBeGreaterThan(0);
  expect(bundle.references).toMatchObject({ script_path: 'script.md' });
  const index = await readFile(join(root, bundle.index_path), 'utf8');
  expect(index).toContain('Red turns blue.');
}, 30_000);

test('the export is stale when the cut changed after it, and fresh otherwise', async () => {
  const old = new Date(Date.now() - 60_000);
  await utimes(join(root, 'exports', 'qa-film.mp4'), old, old);
  const stale = await buildQaBundle(root, { clips: false });
  expect(stale.flags.stale_export).toBe(true);
  expect((stale.export as { newer_than_export: string[] }).newer_than_export).toContain('cut.json');

  const now = new Date();
  await utimes(join(root, 'exports', 'qa-film.mp4'), now, now);
  const fresh = await buildQaBundle(root, { clips: false });
  expect(fresh.flags.stale_export).toBe(false);
}, 30_000);

test('a cue that runs out ends on its own, one stopped by the film fades, and one stopped with no fade is cut off', async () => {
  const faded = await buildQaBundle(root, { clips: false });
  expect(faded.cues.map((cue) => [cue.kind, cue.ends, cue.stopped_by, cue.cut_off])).toEqual([['music', 'faded', 'film_end', false], ['narration', 'own', null, false]]);

  const cut = JSON.parse(await readFile(join(root, 'cut.json'), 'utf8'));
  cut.cues[0].fade_out_s = 0;
  await writeFile(join(root, 'cut.json'), JSON.stringify(cut));
  const abrupt = await buildQaBundle(root, { clips: false });
  expect(abrupt.cues[0]).toMatchObject({ ends: 'cut', cut_off: true });
  expect(abrupt.flags.cut_off_cues).toEqual([ids.music]);
}, 30_000);

test('a scope of shots bundles only their items', async () => {
  const bundle = await buildQaBundle(root, { shots: ['02-b'], clips: false });
  expect(bundle.items.map((item) => item.item_id)).toHaveLength(1);
  expect((bundle.items[0] as { shot_path: string }).shot_path).toBe('scenes/01-intro/shots/02-b');
}, 30_000);

test('grid offsets follow fps_grid up to ten frames, and map into the take through in_s, speed and freeze_s', () => {
  expect(gridOffsets(2, 2.5)).toHaveLength(5);
  expect(gridOffsets(60, 2.5)).toHaveLength(10);
  const item = { duration_s: 3, source_s: 10, edit: { in_s: 2, speed: 2, freeze_s: 1 } } as never;
  expect(sourceTime(item, 0)).toBe(2);
  expect(sourceTime(item, 1)).toBe(4);
  // In the freeze the take holds its last moving frame.
  expect(sourceTime(item, 2.5)).toBeCloseTo(sourceTime(item, 2), 1);
});

test('an item whose take yields no frame is flagged with its path, and the bundle is still written', async () => {
  // Shot B's take keeps its header and loses the rest: probed at its full length, it has no frame where the cut asks.
  const take = join(shot('02-b'), 'takes', 'take-01.mp4');
  const bytes = await readFile(take);
  await writeFile(take, bytes.subarray(0, Math.floor(bytes.length / 4)));
  const bundle = await buildQaBundle(root, { clips: false });
  const [, b] = bundle.items as Array<Record<string, any>>;
  expect(b.grid_path).toBeUndefined();
  expect(b.frame_errors).toEqual([expect.objectContaining({ path: 'scenes/01-intro/shots/02-b/takes/take-01.mp4' })]);
  expect(bundle.flags.frame_errors).toEqual([expect.objectContaining({ item_id: b.item_id })]);
  expect((bundle.items[0] as Record<string, any>).grid_path).toBeDefined();
  expect(await readFile(join(root, bundle.manifest_path), 'utf8')).toContain('frame_errors');
  expect(await readFile(join(root, bundle.index_path), 'utf8')).toContain('Frames missing');
}, 30_000);
