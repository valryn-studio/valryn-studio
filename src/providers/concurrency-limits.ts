/*
  How many jobs each remote lane may run at once: its default and the most the
  setting allows. A lane's worker is built with its maximum of slots, and the
  setting can only lower it. Kept apart from concurrency.ts so the Settings
  panel can read the bounds without the database.

  RunningHub sells plans with 5, 10 or 20 concurrent tasks; it runs 3 by
  default and allows 20. FAL and Modal run 2 by default and allow 8.
*/

export const CONCURRENT_LANES = ["fal", "modal", "runninghub"] as const;
export type ConcurrentLane = (typeof CONCURRENT_LANES)[number];

/*
  This machine's own tools that run several at once, a fixed number each.
  Motion renders are mostly Chrome starting and ending, so three side by side
  rendered nine of a film's overlays in 81 s against 201 s one at a time (five
  took 68 s for 4 GB more memory). Transcripts are whisper.cpp on the CPU it
  shares: two at once, the threads split between them, cleared six lines in
  37 s against 46 s. A face check uses every core onnxruntime is given: one
  at a time. Exports and Local stay one at a time.
*/
export const MACHINE_LANE_SLOTS = { transcribe: 2, motion: 3, faces: 1 } as const;
export type MachineLane = keyof typeof MACHINE_LANE_SLOTS;

export const CONCURRENCY_DEFAULTS: Record<ConcurrentLane, number> = { fal: 2, modal: 2, runninghub: 3 };
export const CONCURRENCY_MAX: Record<ConcurrentLane, number> = { fal: 8, modal: 8, runninghub: 20 };
