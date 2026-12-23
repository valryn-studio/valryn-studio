import { existsSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { pruneCacheDir, touchCacheEntry } from "../src/server/media/cache-prune";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
function entry(dir: string, name: string, ageMs: number, now: number, bytes = 100): string {
  const file = path.join(dir, name);
  writeFileSync(file, Buffer.alloc(bytes));
  const when = new Date(now - ageMs);
  utimesSync(file, when, when);
  return file;
}
const options = {
  isEntry: (name: string) => /^e\d+\.jpg$/.test(name),
  isTemporary: (name: string) => /^e\d+\.tmp\.jpg$/.test(name),
};

test("removes entries unused for 30 days and stale temporaries, and leaves other files alone", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "valryn-cache-"));
  dirs.push(dir);
  const now = Date.now();
  const old = entry(dir, "e1.jpg", 31 * DAY, now);
  const fresh = entry(dir, "e2.jpg", 2 * DAY, now);
  const deadTemp = entry(dir, "e3.tmp.jpg", 2 * 60 * 60 * 1000, now);
  const liveTemp = entry(dir, "e4.tmp.jpg", 60 * 1000, now);
  const foreign = entry(dir, "notes.txt", 400 * DAY, now);
  expect(await pruneCacheDir(dir, { ...options, now, maxBytes: 1e9 })).toBe(2);
  expect([old, fresh, deadTemp, liveTemp, foreign].map((file) => existsSync(file))).toEqual([false, true, false, true, true]);
});

test("past the cap removes least recently used first but keeps anything used this hour", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "valryn-cache-"));
  dirs.push(dir);
  const now = Date.now();
  const oldest = entry(dir, "e1.jpg", 3 * DAY, now);
  const older = entry(dir, "e2.jpg", 1 * DAY, now);
  const current = entry(dir, "e3.jpg", 60 * 1000, now);
  await pruneCacheDir(dir, { ...options, now, maxBytes: 200 });
  expect([oldest, older, current].map((file) => existsSync(file))).toEqual([false, true, true]);
  await pruneCacheDir(dir, { ...options, now, maxBytes: 0 });
  expect([older, current].map((file) => existsSync(file))).toEqual([false, true]);
});

test("a missing folder is nothing to prune", async () => {
  expect(await pruneCacheDir(path.join(os.tmpdir(), "valryn-no-such-cache"), { ...options, maxBytes: 0 })).toBe(0);
});

test("a touched entry counts as used without changing its mtime", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "valryn-cache-"));
  dirs.push(dir);
  const now = Date.now();
  const file = entry(dir, "e1.jpg", 40 * DAY, now);
  const { statSync } = await import("node:fs");
  const mtime = statSync(file).mtimeMs;
  await touchCacheEntry(file);
  expect(statSync(file).mtimeMs).toBe(mtime);
  expect(await pruneCacheDir(dir, { ...options, now: Date.now(), maxBytes: 1e9 })).toBe(0);
  expect(existsSync(file)).toBe(true);
});
