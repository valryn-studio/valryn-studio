import { afterEach, expect, test } from 'vitest';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeProjectWatcher, subscribeProjectChanges, watchProject,
  type ProjectChange,
} from '../src/server/project-fs/watch';

const roots: string[] = [];
const ids: string[] = [];
afterEach(async () => {
  ids.splice(0).forEach(closeProjectWatcher);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test.skipIf(process.platform !== 'win32')('one watcher survives duplicate open and coalesces changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'valryn-project-watch-'));
  roots.push(root);
  const id = crypto.randomUUID();
  ids.push(id);
  await mkdir(join(root, 'scenes', '01-first'), { recursive: true });
  await writeFile(join(root, 'valryn.json'), JSON.stringify({
    format: 1, id, name: 'Test', aspect_ratio: '16:9', video_quality: '768p',
    image_quality: '1080p', style_preset: 'cinematic',
  }));
  const events: ProjectChange[] = [];
  watchProject(id, root);
  watchProject(id, root);
  const unsubscribe = subscribeProjectChanges(id, (event) => events.push(event));
  await Promise.all(Array.from({ length: 200 }, (_, index) =>
    writeFile(join(root, 'scenes', '01-first', `note-${index}.txt`), 'x')));
  await new Promise((resolve) => setTimeout(resolve, 650));
  expect(events).toHaveLength(1);
  await rename(join(root, 'scenes', '01-first'), join(root, 'scenes', '02-second'));
  await new Promise((resolve) => setTimeout(resolve, 650));
  expect(events).toHaveLength(2);
  expect(events[1].paths.some((changed) => changed.includes('02-second'))).toBe(true);
  await writeFile(join(root, 'script.md'), 'A new scene.');
  await new Promise((resolve) => setTimeout(resolve, 650));
  expect(events).toHaveLength(3);
  expect(events[2].paths).toContain('script.md');
  unsubscribe();
});
