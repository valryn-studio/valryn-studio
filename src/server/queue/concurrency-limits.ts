/*
  How many jobs each remote lane may run at once: its default and the most the
  setting allows. A lane's worker is built with its maximum of slots, and the
  setting can only lower it. Kept apart from concurrency.ts so the Settings
  panel can read the bounds without the database.

  RunningHub sells plans with 5, 10 or 20 concurrent tasks; 5 is the default
  and 20 the most. FAL and Modal stay at 8.
*/

export const CONCURRENT_LANES = ['fal', 'modal', 'runninghub'] as const;
export type ConcurrentLane = typeof CONCURRENT_LANES[number];

export const CONCURRENCY_DEFAULTS: Record<ConcurrentLane, number> = { fal: 2, modal: 2, runninghub: 5 };
export const CONCURRENCY_MAX: Record<ConcurrentLane, number> = { fal: 8, modal: 8, runninghub: 20 };
