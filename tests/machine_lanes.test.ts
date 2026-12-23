import { expect, test } from "vitest";
import { withRenderWorkers } from "../src/server/motion/workers";
import { whisperThreads } from "../src/server/media/whisper";
import { laneSlots } from "../src/server/queue/concurrency";

/*
  Transcripts and motion renders run a few at once on this machine (the
  transcript lane's queue is proven in transcribe.test.ts). Renders side by
  side share the motion workers setting's Chrome budget, and transcripts
  side by side share the processors.
*/

test("motion renders running at once share the Chrome workers budget, each with at least one", async () => {
  expect(laneSlots("motion")).toBeGreaterThan(1);
  const given: number[] = [];
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const render = (frames: number, sharers: number) =>
    withRenderWorkers(
      8,
      frames,
      async (workers) => {
        given.push(workers);
        await held;
      },
      sharers,
    );
  // Three queued together: each 30 s graphic asks for 8 but takes its fair share of 8 among three, so none is left on one.
  const running = [render(720, 3), render(720, 3), render(720, 3)];
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(given).toEqual([2, 2, 2]);
  finish();
  await Promise.all(running);
  // Once they end, the budget is whole again for a render alone.
  await withRenderWorkers(8, 30 * 24, async (workers) => {
    given.push(workers);
  });
  expect(given.at(-1)).toBe(8);
});

test("a render never takes more than the others leave, and always at least one", async () => {
  const given: number[] = [];
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  // A 10 s graphic alone asks for 5 of 8, a 6 s one started after it gets the 3 left, and a third still renders with one.
  const running = [240, 144, 240].map((frames) =>
    withRenderWorkers(8, frames, async (workers) => {
      given.push(workers);
      await held;
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(given).toEqual([5, 3, 1]);
  finish();
  await Promise.all(running);
});

test("transcripts running at once split the processors, less two, between them", () => {
  expect(laneSlots("transcribe")).toBe(2);
  expect(whisperThreads(16)).toBe(7);
  expect(whisperThreads(4)).toBe(2);
  expect(whisperThreads(64)).toBe(8);
});
