import type Database from "better-sqlite3";
import { getBackend } from "../db/accessors/backends";
import { logWarn } from "../logs";
import type { WorkerContext } from "./job-context";
import type { QueueJob } from "./job-types";
import { laneOf } from "./lanes";

/*
  ComfyUI keeps the models of its last renders loaded, so a repeat starts
  sooner, and gives that memory back only when another render needs it. On the
  machine someone works on that is most of its RAM and video memory. So when
  the Local lane has had no work for LOCAL_RELEASE_GRACE_MS, the ComfyUI it
  used is asked to unload its models and drop its caches; between queued jobs
  they stay loaded. The wait is for the film agent: it reviews what landed and
  queues the next batch, often on the same model, within a minute, and a
  reload costs 20 s to a minute or more (measured on Local, November 2026).

  One thing it cannot free: AuK's nodes keep their engine until ComfyUI exits,
  so AuK runs as a process of its own instead (`media/auk.ts`).
*/

/** How long the Local lane waits with no work before its ComfyUI is asked to free its memory. */
export const LOCAL_RELEASE_GRACE_MS = 2 * 60_000;

/** The local ComfyUI connection a job renders on, or null when it renders anywhere else. */
export function localConnectionOf(job: QueueJob): string | null {
  try {
    const routing = JSON.parse(job.params_json)?.routing;
    return routing?.connection_id && laneOf(job.type, routing.provider) === "local" ? routing.connection_id : null;
  } catch {
    return null;
  }
}

/** Ask each ComfyUI the Local lane used to free its memory, once the lane is idle. Never fails or holds up work. */
export async function releaseLocalMemory(worker: WorkerContext, connections: Set<string>, db: Database.Database): Promise<void> {
  for (const id of connections) {
    // Once per run of work: a ComfyUI that cannot be reached holds nothing to free.
    connections.delete(id);
    const backend = getBackend(id, db);
    if (backend?.kind !== "local") continue;
    try {
      await worker.getClient(backend, db).freeMemory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") {
        logWarn("comfy", `${backend.name} was not asked to free its memory`, (error as Error).message);
      }
    }
  }
}
