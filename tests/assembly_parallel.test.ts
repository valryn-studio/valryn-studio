import { expect, test } from "vitest";
import { inParallel } from "../src/server/media/in-parallel";

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("an assembly encodes items several at a time, never more than its limit, and keeps their order", async () => {
  let running = 0;
  let most = 0;
  const results = await inParallel([30, 5, 20, 1, 10, 2], 3, async (ms) => {
    running++;
    most = Math.max(most, running);
    await tick(ms);
    running--;
    return ms * 10;
  });
  expect(results).toEqual([300, 50, 200, 10, 100, 20]);
  expect(most).toBe(3);
});

test("a failed encode starts nothing more and fails only after the encodes already running have ended", async () => {
  const started: number[] = [];
  const ended: number[] = [];
  const failure = inParallel([0, 1, 2, 3, 4, 5], 2, async (item) => {
    started.push(item);
    if (item === 0) {
      await tick(5);
      throw new Error("encode 0 failed");
    }
    await tick(30);
    ended.push(item);
    return item;
  });
  await expect(failure).rejects.toThrow("encode 0 failed");
  // Item 1 ran beside the failure and had ended before it was reported; nothing started after the failure.
  expect(started).toEqual([0, 1]);
  expect(ended).toEqual([1]);
});
