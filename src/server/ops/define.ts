import type Database from "better-sqlite3";
import { z } from "zod";
import { opError } from "../errors";
import { registeredRoot } from "./lib/projects";
import { listProjectRoots } from "../project-fs/registry";
import { scanProject, type ScannedProject } from "../project-fs/scan";

/*
  One definition per action, for every caller.

  The app and the film agent call the same op over the same HTTP API
  (`/api/ops`, `./http.ts`): one input schema, one `run`, one set of refusals.
  Nothing depends on who is calling. Where a guard needs consent (rendering
  again, spending an unknown amount) the caller states it in the input; in the
  app a click is that consent, and the app says so in its request.
*/

/**
 * read: changes nothing. write: changes project files, or Valryn's own state
 * (settings, a project's registration) without queueing. job: queues free work
 * through `intake.ts`. paid: queues work that can cost money, so it takes the
 * spend guard, and the project's budget applies at intake.
 */
export type OpKind = "read" | "write" | "job" | "paid";

export interface OpProject {
  /** The project folder's real path. */
  root: string;
  /** The `id` in its valryn.json. */
  id: string;
}

export interface StudioContext {
  db: Database.Database;
  /** Aborted when the caller goes away, for an op that waits. */
  signal?: AbortSignal;
}

export interface OpContext extends StudioContext {
  project: OpProject;
  /** For a read op: the folder as it was read to find the project, so the op need not read it again. A write reads its own, after its change. */
  scan?: ScannedProject;
}

interface OpBase<Shape extends z.ZodRawShape> {
  name: string;
  /** What the op does, for the API index; the parity test checks the guide names it. */
  description: string;
  kind: OpKind;
  input: Shape;
  /** Fields this op does not take that another op does, by the op that takes them: a refusal of one names it. */
  elsewhere?: Record<string, string>;
}

export interface ProjectOp<Shape extends z.ZodRawShape = z.ZodRawShape, Result = unknown> extends OpBase<Shape> {
  scope: "project";
  /** Reachable for a registered project whose folder is missing or moved, by id: only forgetting it. */
  folderOptional?: boolean;
  run: (input: z.infer<z.ZodObject<Shape>>, ctx: OpContext) => Promise<Result>;
}

export interface StudioOp<Shape extends z.ZodRawShape = z.ZodRawShape, Result = unknown> extends OpBase<Shape> {
  scope: "studio";
  run: (input: z.infer<z.ZodObject<Shape>>, ctx: StudioContext) => Promise<Result>;
}

export type Op = ProjectOp | StudioOp;

function checkPaid(op: OpBase<z.ZodRawShape>) {
  // A paid op takes the spend guard, so every caller can bound what one call costs.
  if (op.kind === "paid" && !("max_usd" in op.input && "allow_unknown_cost" in op.input))
    throw new Error(`Op ${op.name} is paid and must take spendInput.`);
}

export function defineOp<Shape extends z.ZodRawShape, Result>(op: Omit<ProjectOp<Shape, Result>, "scope">): ProjectOp<Shape, Result> {
  checkPaid(op);
  return { ...op, scope: "project" };
}

export function defineStudioOp<Shape extends z.ZodRawShape, Result>(op: Omit<StudioOp<Shape, Result>, "scope">): StudioOp<Shape, Result> {
  checkPaid(op);
  return { ...op, scope: "studio" };
}

/**
 * The spend guard a paid op takes. `max_usd` refuses an estimate above it, and
 * an estimate that is unknown before the run needs `allow_unknown_cost`. The
 * app sends `allow_unknown_cost` with a click, which is the user's consent.
 * The project's budget applies to every call, at intake.
 */
export const spendInput = {
  max_usd: z.number().nonnegative().optional().describe("Refuse the call if its estimate exceeds this."),
  allow_unknown_cost: z.boolean().optional().describe("Required when the estimate is unavailable before the run."),
};

export function checkSpend(estimate: number | null, input: { max_usd?: number; allow_unknown_cost?: boolean }) {
  if (estimate === null && !input.allow_unknown_cost)
    throw opError(400, "The cost is unknown before it runs. Nothing was queued. Ask the user, then pass allow_unknown_cost: true.");
  if (estimate !== null && input.max_usd !== undefined && estimate > input.max_usd + 1e-9) {
    throw opError(400, `Estimated cost $${estimate.toFixed(4)} exceeds max_usd $${input.max_usd.toFixed(4)}. Nothing was queued.`);
  }
}

export { opError } from "../errors";

/**
 * The project an op acts on, by id or registered folder path. It must be
 * registered, its folder must not have moved, and its valryn.json must read;
 * with `folderOptional`, a registered id is enough. `scan` is the folder as it
 * was read to check that, or null when it was not.
 */
export async function resolveProject(
  key: string,
  db: Database.Database,
  options: { folderOptional?: boolean } = {},
): Promise<{ project: OpProject; scan: ScannedProject | null }> {
  const registered = options.folderOptional ? listProjectRoots(db).find((entry) => entry.project_id === key) : null;
  if (registered) return { project: { root: registered.absolute_path, id: registered.project_id }, scan: null };
  const root = await registeredRoot(key, db).catch((error: Error) => {
    throw opError(404, error.message);
  });
  const scan = await scanProject(root);
  if (!scan.project) throw opError(400, "valryn.json is missing or invalid. Run validate_project.");
  return { project: { root, id: scan.project.id }, scan };
}
