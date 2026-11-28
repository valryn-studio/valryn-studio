import os from 'node:os';
import type Database from 'better-sqlite3';
import { getSetting, setSetting } from '../db/accessors/settings';

/*
  How many headless Chrome workers capture a motion graphic's frames at once
  (HyperFrames' `workers`). Each takes a share of the frames and about 300 MB
  of memory, so more renders faster on a machine with cores to spare. The
  default is half this computer's logical processors, which leaves the rest to
  the app, ComfyUI and the desktop; the user can set any number from one to
  all of them.
*/

const KEY = 'motion_render_workers';

/** This computer's logical processors, the most workers the setting allows. */
export function motionWorkersMax(): number {
  return Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
}

/** Half the logical processors, at least one. */
export function motionWorkersDefault(): number {
  return Math.max(1, Math.floor(motionWorkersMax() / 2));
}

export interface MotionWorkersSetting { workers: number; default: number; max: number; set: boolean }

/** The workers a render uses: the stored number, held to this computer's processors, else the default. */
export function getMotionWorkers(db: Database.Database): MotionWorkersSetting {
  const stored = Number(getSetting(KEY, db));
  const max = motionWorkersMax();
  const set = Number.isInteger(stored) && stored >= 1;
  return { workers: set ? Math.min(stored, max) : motionWorkersDefault(), default: motionWorkersDefault(), max, set };
}

/** Store a number of workers, or forget it (null) to use the default. */
export function setMotionWorkers(db: Database.Database, workers: number | null): MotionWorkersSetting {
  setSetting(KEY, workers === null ? '' : String(Math.min(Math.max(1, Math.trunc(workers)), motionWorkersMax())), db);
  return getMotionWorkers(db);
}

/** Frames each worker gets at least: below this, starting another Chrome costs more than it saves. */
const MIN_FRAMES_PER_WORKER = 48;

/**
 * The workers one render uses: the setting, but no more than one per
 * MIN_FRAMES_PER_WORKER frames. Measured on a Ryzen 7 7800X3D, 30 s at 24 fps:
 * a shader-heavy block took 67 s on one worker and 39 s on eight, a camera
 * move 37 s and 19 s, while a light map took 14 s either way.
 */
export function renderWorkers(setting: number, frames: number): number {
  return Math.max(1, Math.min(setting, Math.floor(frames / MIN_FRAMES_PER_WORKER)));
}
