import type Database from "better-sqlite3";
import { getSetting, setSetting } from "../db/accessors/settings";
import type { QueueLane } from "./lanes";
import {
  CONCURRENCY_DEFAULTS,
  CONCURRENCY_MAX,
  CONCURRENT_LANES,
  MACHINE_LANE_SLOTS,
  type ConcurrentLane,
  type MachineLane,
} from "../../providers/concurrency-limits";

/*
  How many jobs a remote lane runs at once. FAL runs requests side by side up
  to the account's concurrency limit, and Modal starts one GPU container per
  job up to the deployed app's `max_containers` (modal/modal_app.py, set at
  deploy time). RunningHub runs as many tasks as the plan has slots; a submit
  past that is refused there and waits here. Transcripts and motion renders
  run a fixed few at once (MACHINE_LANE_SLOTS); Local and exports stay serial:
  one GPU runs one ComfyUI. Defaults and bounds live in src/providers/concurrency-limits.ts.
*/

export { CONCURRENCY_DEFAULTS, CONCURRENCY_MAX, CONCURRENT_LANES, type ConcurrentLane };

const KEY = "queue_concurrency";

export type ConcurrencySetting = Record<ConcurrentLane, number>;

const valid = (lane: ConcurrentLane, value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= CONCURRENCY_MAX[lane];

export function getConcurrency(db: Database.Database): ConcurrencySetting {
  let stored: Partial<ConcurrencySetting> = {};
  try {
    stored = JSON.parse(getSetting(KEY, db) ?? "{}");
  } catch {}
  return Object.fromEntries(
    CONCURRENT_LANES.map((lane) => [lane, valid(lane, stored[lane]) ? stored[lane] : CONCURRENCY_DEFAULTS[lane]]),
  ) as ConcurrencySetting;
}

export function setConcurrency(db: Database.Database, input: Partial<ConcurrencySetting>): ConcurrencySetting {
  const next = { ...getConcurrency(db), ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) };
  setSetting(KEY, JSON.stringify(next), db);
  return next;
}

/** Jobs a lane may run at once. */
export function laneConcurrency(db: Database.Database, lane: QueueLane): number {
  return isConcurrentLane(lane) ? getConcurrency(db)[lane] : isMachineLane(lane) ? MACHINE_LANE_SLOTS[lane] : 1;
}

/** Slots a lane's worker is built with. */
export function laneSlots(lane: QueueLane): number {
  return isConcurrentLane(lane) ? CONCURRENCY_MAX[lane] : isMachineLane(lane) ? MACHINE_LANE_SLOTS[lane] : 1;
}

function isMachineLane(lane: QueueLane): lane is MachineLane {
  return lane in MACHINE_LANE_SLOTS;
}

function isConcurrentLane(lane: QueueLane): lane is ConcurrentLane {
  return (CONCURRENT_LANES as readonly string[]).includes(lane);
}
