import { afterEach, beforeEach, expect, test } from "vitest";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedProbe } from "../src/server/media/probe-cache";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "valryn-probe-cache-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The app starting again: what it held in memory is gone, the cache on disk is not. */
const restart = () => {
  globalThis.__valrynProbes = undefined;
};

test("a probe outlives a restart, and a changed file is probed again", async () => {
  const file = join(dir, "take.mp4");
  await writeFile(file, "first version");
  let probes = 0;
  const probe = async () => {
    probes++;
    return { duration_s: 4.2 };
  };

  expect(await cachedProbe("test", file, probe)).toEqual({ duration_s: 4.2 });
  restart();
  expect(await cachedProbe("test", file, probe)).toEqual({ duration_s: 4.2 });
  expect(probes).toBe(1);

  await appendFile(file, ", rewritten");
  await cachedProbe("test", file, probe);
  expect(probes).toBe(2);
});

test("an answer the caller refuses to keep is probed again", async () => {
  const file = join(dir, "half-written.mp4");
  await writeFile(file, "partial");
  let probes = 0;
  const probe = async () => {
    probes++;
    return { duration_s: null };
  };
  const keep = (value: { duration_s: number | null }) => value.duration_s !== null;
  await cachedProbe("test", file, probe, keep);
  restart();
  await cachedProbe("test", file, probe, keep);
  expect(probes).toBe(2);
});

test("reads of one new file at the same time share one probe", async () => {
  const file = join(dir, "landing.mp4");
  await writeFile(file, "new take");
  let probes = 0;
  const probe = async () => {
    probes++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { duration_s: 5 };
  };
  const answers = await Promise.all([1, 2, 3].map(() => cachedProbe("test", file, probe)));
  expect(answers).toEqual([{ duration_s: 5 }, { duration_s: 5 }, { duration_s: 5 }]);
  expect(probes).toBe(1);
});
